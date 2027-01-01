//! Display ordering for assistant text, thinking and provider-hosted searches.
//! Offsets are UTF-16 code units into the unchanged content/thinking strings;
//! these parts are never provider replay or a source of model context.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

use crate::transcripts::MessageRecord;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AssistantMessagePart {
    Text {
        start: usize,
        end: usize,
    },
    Thinking {
        start: usize,
        end: usize,
    },
    HostedSearch {
        #[serde(rename = "roundId")]
        round_id: String,
    },
}

pub(crate) fn is_block(block: &Value) -> bool {
    block.get("type").and_then(Value::as_str) == Some("assistantParts")
}

/// Additive JSONL block, deliberately separate from provider replay metadata.
pub(crate) fn canonical_block(role: &str, parts: Option<&[AssistantMessagePart]>) -> Option<Value> {
    if role != "assistant" {
        return None;
    }
    Some(json!({ "type": "assistantParts", "parts": parts? }))
}

/// Legacy rows and malformed optional blocks use the ordinary display fallback.
pub(crate) fn metadata_from_blocks(
    role: &str,
    blocks: &[Value],
) -> Option<Vec<AssistantMessagePart>> {
    if role != "assistant" {
        return None;
    }
    let parts = blocks.iter().find(|block| is_block(block))?.get("parts")?;
    serde_json::from_value(parts.clone()).ok()
}

/// Recover legacy order only for display, before opaque replay is removed.
/// Explicit metadata always wins, including an invalid block's fallback.
pub(crate) fn recover_for_display(record: &mut MessageRecord) {
    if record.role != "assistant" {
        return;
    }
    let Some(blocks) = record.blocks.as_array_mut() else {
        return;
    };
    if blocks.iter().any(is_block) {
        return;
    }
    if let Some(parts) = legacy_parts(blocks) {
        blocks.push(json!({ "type": "assistantParts", "parts": parts }));
    }
}

fn legacy_parts(blocks: &[Value]) -> Option<Vec<AssistantMessagePart>> {
    let replay = blocks
        .iter()
        .find(|block| super::provider_replay::is_block(block))?
        .get("replay")?;
    if replay.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    for field in ["api", "providerId", "model"] {
        if replay.get(field)?.as_str()?.is_empty() {
            return None;
        }
    }
    let source = replay.get("content")?.as_array()?;
    // Canonical transcript strings use concatenation; replay thinking uses the
    // runtime's blank-line separator between nonempty reasoning blocks.
    let flattened = |kind: &str| {
        blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some(kind))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect::<String>()
    };
    let text = flattened("text");
    let thinking = flattened("thinking");
    let mut text_rest = text.as_str();
    let mut thinking_rest = thinking.as_str();
    let mut round_ids = HashSet::new();
    if let Some(search) = blocks
        .iter()
        .find(|block| block.get("type").and_then(Value::as_str) == Some("hostedSearch"))
    {
        for round in search.get("rounds")?.as_array()? {
            let id = round.get("id")?.as_str()?;
            if id.is_empty() || !round_ids.insert(id) {
                return None;
            }
        }
    }
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    let mut text_offset = 0;
    let mut thinking_offset = 0;
    let mut has_thinking = false;
    for (index, block) in source.iter().enumerate() {
        match block.get("type")?.as_str()? {
            "text" => {
                let value = block.get("text")?.as_str()?;
                text_rest = text_rest.strip_prefix(value)?;
                let end = text_offset + value.encode_utf16().count();
                parts.push(AssistantMessagePart::Text {
                    start: text_offset,
                    end,
                });
                text_offset = end;
            }
            "thinking" => {
                let value = block.get("thinking")?.as_str()?;
                if !value.is_empty() && has_thinking {
                    thinking_rest = thinking_rest.strip_prefix("\n\n")?;
                    thinking_offset += 2;
                }
                thinking_rest = thinking_rest.strip_prefix(value)?;
                let end = thinking_offset + value.encode_utf16().count();
                parts.push(AssistantMessagePart::Thinking {
                    start: thinking_offset,
                    end,
                });
                thinking_offset = end;
                has_thinking |= !value.is_empty();
            }
            "hostedSearch" => {
                let block_id = block
                    .get("blockId")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty());
                let id = block_id
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("anon-{index}"));
                // Use only IDs already normalized by the runtime. Do not guess
                // which open call owns an unmatched/anonymous result.
                if !round_ids.contains(id.as_str()) {
                    return None;
                }
                match block.get("phase")?.as_str()? {
                    "server_tool_use" | "web_search_call" => {}
                    "web_search_tool_result" if seen.contains(&id) || block_id.is_none() => {}
                    _ => return None,
                }
                if seen.insert(id.clone()) {
                    parts.push(AssistantMessagePart::HostedSearch { round_id: id });
                }
            }
            "toolCall" => {}
            _ => return None,
        }
        if parts.len() > 16_384 {
            return None;
        }
    }
    (text_rest.is_empty()
        && thinking_rest.is_empty()
        && seen.len() == round_ids.len()
        && !parts.is_empty())
    .then_some(parts)
}
