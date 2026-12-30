use anyhow::{anyhow, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, ts_to_ms, Database};
use crate::notifications::{self, Notification};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::transcripts::{self, CompactionRecord, MessageRecord, RevisionRecord};

pub mod compaction_progress;
mod provider_replay;
pub(crate) mod rounds;
mod task_preview;
mod task_snapshot;
pub(crate) mod titles;

pub const MODES: [&str; 3] = ["plan", "goal", "agent"];

/// Maximum number of Unicode scalar values accepted for a user-defined title.
pub const MAX_SESSION_TITLE_CHARS: usize = 80;

/// Compatibility normalization for v7 callers and imported records. The
/// persisted operating profile is now always `plan`, `goal` or `agent`.
pub fn normalize_mode(mode: Option<&str>) -> String {
    match mode {
        Some("plan") | Some("chat") => "plan".into(),
        Some("goal") => "goal".into(),
        Some("agent") => "agent".into(),
        _ => "agent".into(),
    }
}

pub fn is_valid_mode(mode: &str) -> bool {
    MODES.contains(&mode)
}

/// Plan and Goal negotiate a contract before executing (D198), so they share one
/// tool allowlist and one hard deny. Agent is the only executing mode.
pub fn is_contract_mode(mode: &str) -> bool {
    matches!(mode, "plan" | "goal")
}

/// Values accepted by the persisted per-session thinking selector.  Keep this
/// list in the host boundary so old clients cannot write arbitrary provider
/// options into the session row. `omit` is a client choice to send no thinking
/// override; it is not a catalog/binding capability (ADR 0295).
pub const THINKING_LEVELS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "omit",
];

pub fn is_valid_thinking_level(level: &str) -> bool {
    THINKING_LEVELS.contains(&level)
}

fn default_thinking_level() -> String {
    "off".to_string()
}

/// Per-session permission mode (D115). `inherit` defers to the global
/// default in settings; the rest override it for this session only.
pub const PERMISSION_MODES: [&str; 4] = ["inherit", "ask", "accept-edits", "auto"];

pub fn is_valid_permission_mode(mode: &str) -> bool {
    PERMISSION_MODES.contains(&mode)
}

fn default_permission_mode() -> String {
    "inherit".to_string()
}

fn validate_permission_mode(mode: &str) -> Result<()> {
    if is_valid_permission_mode(mode) {
        Ok(())
    } else {
        Err(anyhow!(
            "permissionMode must be one of {}",
            PERMISSION_MODES.join(", ")
        ))
    }
}

fn validate_thinking_level(level: &str) -> Result<()> {
    if is_valid_thinking_level(level) {
        Ok(())
    } else {
        Err(anyhow!(
            "thinkingLevel must be one of {}",
            THINKING_LEVELS.join(", ")
        ))
    }
}

/// Wire format is unchanged from v1: RFC3339 timestamps, `projectPath`
/// resolved from the projects table, flat tool fields on messages. Storage is
/// schema v7 (D119): transcript content lives in per-session JSONL files and
/// SQLite keeps session metadata plus per-message index rows (`seq`, `text`
/// for FTS, promoted filter columns).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    /// Number of messages in the current canonical transcript. This is the
    /// current value of the session's last_seq allocator after rewrites.
    #[serde(default)]
    pub message_count: i64,
    pub project_path: Option<String>,
    pub model_id: Option<String>,
    pub provider_id: Option<String>,
    pub mode: String,
    #[serde(default = "default_thinking_level")]
    pub thinking_level: String,
    #[serde(default = "default_permission_mode")]
    pub permission_mode: String,
    #[serde(default)]
    pub fast_mode: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub personal_assistant: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_ask_parent: Option<Value>,
    pub updated_at: String,
    pub created_at: String,
}

pub use crate::transcripts::MessageUsage;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAttachment {
    pub kind: String,
    pub name: String,
    #[serde(rename = "ref")]
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMessage {
    pub id: String,
    /// Persisted turn that owns this row. Strict history pages assign it from
    /// SQLite turn ownership or the bounding user request; legacy reads leave
    /// it unset so their wire shape is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub role: String,
    pub content: String,
    /// Read-only display projection marker; never persisted in transcript metadata.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub display_truncated: bool,
    /// Host-authenticated agent-to-agent origin, never a human authorization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_message: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,
    /// Accepted input to an existing turn, preserved by Stop after renderer reload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering: Option<bool>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<MessageUsage>,
    /// Elapsed model streaming time for the response throughput statistic.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_duration_ms: Option<i64>,
    /// Partial output estimate used when a user stops before final usage arrives.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_output_tokens: Option<i64>,
    /// Structured AppError for an assistant turn that failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
    /// Stable regenerate-family key shared across rewritten user prompts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_root_id: Option<String>,
    /// For user messages that own regenerate history: total revision count.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision_count: Option<i64>,
    /// 1-based active revision index for the branch rooted at this user turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_args: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    /// Set on rows a subagent produced: the `Task` tool call that spawned it
    /// (ADR 0062). The transcript nests these under that call, and the agent
    /// runtime excludes them from the parent's model context.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    /// Subagent definition name that produced the row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    /// Provider-hosted web search activity for this assistant turn. Persisted
    /// as an additive `hostedSearch` transcript block; no SQL migration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hosted_search: Option<Value>,
    /// Opaque provider replay metadata for this assistant turn, preserved
    /// verbatim as an additive `providerReplay` transcript block; no SQL
    /// migration. The runtime owns provider identity and block validation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_replay: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetail {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub messages: Vec<UiMessage>,
    /// Owning Task for a nested messageAround target, outside the page cursors.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub navigation_parent: Option<UiMessage>,
    /// Zero-based offset of the first returned message when the caller asked
    /// for a window. Omitted for the full-history form.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_start: Option<i64>,
    /// Exclusive physical end of a bounded read, including deduplicated lines.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_end: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more_after: Option<bool>,
    /// True when older messages exist outside the returned window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_more_before: Option<bool>,
    /// The checkpoint that governs the next model request, i.e. the last of
    /// `compactions`. Kept as its own field because that is what the runtime
    /// restores on load.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionRecord>,
    /// The whole checkpoint chain, oldest first, so the transcript can show one
    /// row per compaction.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub compactions: Vec<CompactionRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction_progress: Option<compaction_progress::CompactionProgress>,
    /// Bounded user-request anchors for a strict history page, oldest first.
    /// They carry the request and completeness flags without moving
    /// `messageStart`/`messageEnd`, which stay physical page cursors.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub history_turns: Vec<HistoryTurn>,
}

/// One logical turn represented inside a strict history page.
///
/// `partial_before`/`partial_after` report whether the returned page covers the
/// whole turn or only a slice of it. Optional metrics cover the whole turn,
/// independently of the returned message window.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTurn {
    pub turn_id: String,
    /// Bounded display copy of the user request that opened the turn, even when
    /// it sits outside the page's physical message window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<UiMessage>,
    pub partial_before: bool,
    pub partial_after: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_actions: Option<Vec<transcripts::ToolAction>>,
}

#[derive(Debug, Clone, Default)]
pub struct SessionReadOptions {
    /// Center a bounded UI read on this stable message ID.
    pub message_around: Option<String>,
    /// Exclusive message sequence before which the window ends. When omitted,
    /// the window is taken from the end of the canonical transcript.
    pub message_before: Option<i64>,
    pub message_limit: Option<i64>,
    /// UI-only pagination by whole user/assistant conversations.
    pub conversation_limit: Option<i64>,
    /// Opt-in UI source-byte/physical-record budgets for conversation pages.
    /// At least one complete conversation is returned even when over budget.
    pub history_byte_budget: Option<u64>,
    pub history_record_budget: Option<u64>,
    /// Maximum characters per UI text/value field. This is a presentation cap;
    /// the full transcript remains available to the sidecar's uncapped read.
    pub content_limit: Option<usize>,
    /// Independent display cap for tool rows only; falls back to content_limit.
    pub tool_content_limit: Option<usize>,
    pub folded_tool_details: bool,
    /// Opt-in strictly bounded UI page: never extends to a whole turn, enforces
    /// one serialized response budget across messages and `history_turns`, and
    /// assigns persisted turn ownership to every returned row.
    pub strict_history: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub session_id: String,
    pub session_title: String,
    pub message_id: String,
    pub role: String,
    pub snippet: String,
    pub created_at: String,
}

// ---- UiMessage ⇄ transcript record mapping -----------------------------------

/// UiMessage → persisted transcript record, plus the extracted plain text for
/// the search index row (None for tool rows, matching the FTS triggers).
pub(crate) fn ui_to_record(message: &UiMessage) -> (MessageRecord, Option<String>) {
    let mut meta_obj = serde_json::Map::new();
    if let Some(origin) = &message.session_message {
        meta_obj.insert("sessionMessage".into(), origin.clone());
    }
    if let Some(steering) = message.steering {
        meta_obj.insert("steering".into(), json!(steering));
    }
    if let Some(status) = &message.status {
        meta_obj.insert("status".into(), json!(status));
    }
    if let Some(model_id) = &message.model_id {
        meta_obj.insert("modelId".into(), json!(model_id));
    }
    if let Some(provider_id) = &message.provider_id {
        meta_obj.insert("providerId".into(), json!(provider_id));
    }
    if let Some(usage) = &message.usage {
        meta_obj.insert(
            "usage".into(),
            json!({
                "inputTokens": usage.input_tokens,
                "outputTokens": usage.output_tokens,
                "cacheReadTokens": usage.cache_read_tokens,
                "cacheWriteTokens": usage.cache_write_tokens,
                "reasoningTokens": usage.reasoning_tokens,
                "totalTokens": usage.total_tokens,
            }),
        );
    }
    if let Some(duration) = message.response_duration_ms {
        meta_obj.insert("responseDurationMs".into(), json!(duration));
    }
    if let Some(tokens) = message.response_output_tokens {
        meta_obj.insert("responseOutputTokens".into(), json!(tokens));
    }
    if let Some(error) = &message.error {
        meta_obj.insert("error".into(), error.clone());
    }
    if let Some(root_id) = &message.revision_root_id {
        meta_obj.insert("revisionRootId".into(), json!(root_id));
    }
    if let Some(count) = message.revision_count {
        meta_obj.insert("revisionCount".into(), json!(count));
    }
    if let Some(active) = message.active_revision {
        meta_obj.insert("activeRevision".into(), json!(active));
    }
    if let Some(parent) = &message.parent_tool_call_id {
        meta_obj.insert("parentToolCallId".into(), json!(parent));
    }
    if let Some(agent) = &message.agent_name {
        meta_obj.insert("agentName".into(), json!(agent));
    }
    let meta = if meta_obj.is_empty() {
        None
    } else {
        Some(Value::Object(meta_obj))
    };

    let mut blocks = Vec::with_capacity(2 + message.attachments.as_ref().map_or(0, Vec::len));
    if let Some(thinking) = &message.thinking {
        blocks.push(json!({ "type": "thinking", "text": thinking }));
    }
    if let Some(hosted_search) = &message.hosted_search {
        let mut block = serde_json::Map::new();
        block.insert("type".into(), json!("hostedSearch"));
        if let Value::Object(fields) = hosted_search {
            for (key, value) in fields {
                if key != "type" {
                    block.insert(key.clone(), value.clone());
                }
            }
        }
        blocks.push(Value::Object(block));
    }
    if let Some(block) =
        provider_replay::canonical_block(&message.role, message.provider_replay.as_ref())
    {
        blocks.push(block);
    }
    let text = if message.role == "tool" {
        let mut block = serde_json::Map::new();
        block.insert("type".into(), json!("tool_call"));
        if let Some(v) = &message.tool_call_id {
            block.insert("callId".into(), json!(v));
        }
        if let Some(v) = &message.tool_name {
            block.insert("name".into(), json!(v));
        }
        if let Some(v) = &message.tool_args {
            block.insert("args".into(), v.clone());
        }
        if let Some(v) = &message.tool_result {
            block.insert("result".into(), v.clone());
        }
        if let Some(v) = &message.tool_completed_at {
            block.insert("completedAt".into(), json!(v));
        }
        if let Some(v) = message.tool_duration_ms {
            block.insert("durationMs".into(), json!(v));
        }
        if let Some(v) = &message.tool_status {
            block.insert("status".into(), json!(v));
        }
        if message.is_error.unwrap_or(false) {
            block.insert("isError".into(), json!(true));
        }
        if !message.content.is_empty() {
            block.insert("text".into(), json!(message.content));
        }
        blocks.push(Value::Object(block));
        None
    } else {
        blocks.push(json!({ "type": "text", "text": message.content }));
        if let Some(attachments) = &message.attachments {
            for attachment in attachments {
                let mut block = serde_json::Map::new();
                block.insert("type".into(), json!("attachment"));
                block.insert("kind".into(), json!(attachment.kind));
                block.insert("name".into(), json!(attachment.name));
                block.insert("ref".into(), json!(attachment.reference));
                if let Some(mime_type) = &attachment.mime_type {
                    block.insert("mimeType".into(), json!(mime_type));
                }
                if let Some(size) = attachment.size {
                    block.insert("size".into(), json!(size));
                }
                blocks.push(Value::Object(block));
            }
        }
        Some(message.content.clone())
    };

    (
        MessageRecord {
            id: message.id.clone(),
            role: message.role.clone(),
            tool_name: message.tool_name.clone(),
            is_error: message.is_error.unwrap_or(false),
            blocks: Value::Array(blocks),
            meta,
            created_at: message.created_at.clone(),
        },
        text,
    )
}

pub(crate) fn record_to_ui(record: MessageRecord) -> UiMessage {
    let blocks = match record.blocks {
        Value::Array(items) => items,
        _ => Vec::new(),
    };
    let meta = record.meta.unwrap_or(Value::Null);
    let session_message = meta.get("sessionMessage").cloned();
    let steering = meta.get("steering").and_then(Value::as_bool);
    let status = meta
        .get("status")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let model_id = meta
        .get("modelId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let provider_id = meta
        .get("providerId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let usage = MessageUsage::from_meta(&meta);
    let error = meta.get("error").cloned();
    let response_duration_ms = meta.get("responseDurationMs").and_then(|v| v.as_i64());
    let response_output_tokens = meta.get("responseOutputTokens").and_then(|v| v.as_i64());
    let revision_root_id = meta
        .get("revisionRootId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let revision_count = meta.get("revisionCount").and_then(|v| v.as_i64());
    let active_revision = meta.get("activeRevision").and_then(|v| v.as_i64());
    let parent_tool_call_id = meta
        .get("parentToolCallId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let agent_name = meta
        .get("agentName")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let thinking = blocks
        .iter()
        .filter_map(|b| {
            (b.get("type").and_then(|t| t.as_str()) == Some("thinking"))
                .then(|| b.get("text").and_then(|v| v.as_str()))
                .flatten()
        })
        .collect::<Vec<_>>();
    let thinking = (!thinking.is_empty()).then(|| thinking.concat());
    let hosted_search = blocks
        .iter()
        .find(|b| b.get("type").and_then(|t| t.as_str()) == Some("hostedSearch"))
        .map(|b| {
            let mut fields = b.clone();
            if let Value::Object(map) = &mut fields {
                map.remove("type");
            }
            fields
        });
    let provider_replay = provider_replay::metadata_from_blocks(&blocks);
    let is_error = record.is_error.then_some(true);
    let attachments = blocks
        .iter()
        .filter_map(|block| {
            if block.get("type").and_then(|t| t.as_str()) != Some("attachment") {
                return None;
            }
            Some(MessageAttachment {
                kind: block.get("kind").and_then(|v| v.as_str())?.to_string(),
                name: block.get("name").and_then(|v| v.as_str())?.to_string(),
                reference: block.get("ref").and_then(|v| v.as_str())?.to_string(),
                mime_type: block
                    .get("mimeType")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                size: block.get("size").and_then(|v| v.as_i64()),
            })
        })
        .collect::<Vec<_>>();
    let attachments = (!attachments.is_empty()).then_some(attachments);

    if record.role == "tool" {
        let block = blocks
            .iter()
            .find(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_call"))
            .cloned()
            .unwrap_or(Value::Null);
        let text = block
            .get("text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_default();
        UiMessage {
            display_truncated: false,
            id: record.id,
            turn_id: None,
            role: record.role,
            content: text,
            session_message,
            attachments: None,
            steering,
            created_at: record.created_at,
            thinking,
            status,
            model_id,
            provider_id,
            usage,
            response_duration_ms,
            response_output_tokens,
            error,
            revision_root_id,
            revision_count,
            active_revision,
            tool_name: record.tool_name,
            tool_call_id: block
                .get("callId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            tool_status: block
                .get("status")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            tool_args: block.get("args").cloned(),
            tool_result: block.get("result").cloned(),
            tool_completed_at: block
                .get("completedAt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            tool_duration_ms: block.get("durationMs").and_then(|v| v.as_i64()),
            is_error,
            parent_tool_call_id,
            agent_name,
            hosted_search: hosted_search.clone(),
            provider_replay,
        }
    } else {
        let content = blocks
            .iter()
            .filter_map(|b| match b.get("type").and_then(|t| t.as_str()) {
                Some("text") => b.get("text").and_then(|v| v.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("");
        UiMessage {
            display_truncated: false,
            id: record.id,
            turn_id: None,
            role: record.role,
            content,
            session_message,
            attachments,
            steering,
            created_at: record.created_at,
            thinking,
            status,
            model_id,
            provider_id,
            usage,
            response_duration_ms,
            response_output_tokens,
            error,
            revision_root_id,
            revision_count,
            active_revision,
            tool_name: None,
            tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error,
            parent_tool_call_id,
            agent_name,
            hosted_search,
            provider_replay,
        }
    }
}

const DISPLAY_TRUNCATION_MARKER: &str =
    "\n\n[truncated for display; the full content remains in the transcript]";

fn truncate_display_text(text: String, limit: usize) -> (String, bool) {
    if text.chars().count() <= limit {
        return (text, false);
    }
    let marker_len = DISPLAY_TRUNCATION_MARKER.chars().count();
    if limit <= marker_len {
        return (
            DISPLAY_TRUNCATION_MARKER.chars().take(limit).collect(),
            true,
        );
    }
    let head = limit - marker_len;
    (
        format!(
            "{}{}",
            text.chars().take(head).collect::<String>(),
            DISPLAY_TRUNCATION_MARKER
        ),
        true,
    )
}

/// Byte cost of one character inside a JSON string literal, quotes aside.
/// Shared by the structural preview budget and the strict page byte budget so
/// escapes and multi-byte characters are counted the same way.
fn json_char_cost(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\n' | '\r' | '\t' | '\u{0008}' | '\u{000c}' => 2,
        '\u{0000}'..='\u{001f}' => 6,
        _ => ch.len_utf8(),
    }
}

fn preview_value(value: Value, limit: usize) -> (Value, bool) {
    // One shared structural budget, including keys, scalar values and JSON
    // punctuation. Markers are allowed small overhead; this is not a wire cap.
    // Never serialize a whole value merely to discover that it is too large.
    const MAX_DEPTH: usize = 32;

    fn spend(budget: &mut usize, cost: usize) -> bool {
        if cost > *budget {
            *budget = 0;
            false
        } else {
            *budget -= cost;
            true
        }
    }

    // Count JSON-escaped UTF-8 bytes only until the remaining budget is spent.
    // The returned character count lets the existing text marker keep a prefix.
    fn string_prefix(text: &str, budget: &mut usize) -> (usize, bool) {
        if !spend(budget, 2) {
            return (0, false);
        }
        let mut chars = 0;
        for ch in text.chars() {
            if !spend(budget, json_char_cost(ch)) {
                return (chars, false);
            }
            chars += 1;
        }
        (chars, true)
    }

    fn walk(value: Value, budget: &mut usize, depth: usize, truncated: &mut bool) -> Value {
        if *budget == 0 || depth >= MAX_DEPTH {
            *budget = 0;
            *truncated = true;
            return Value::String("[truncated for display]".into());
        }
        match value {
            Value::String(text) => {
                let (chars, fits) = string_prefix(&text, budget);
                if fits {
                    Value::String(text)
                } else {
                    *truncated = true;
                    Value::String(truncate_display_text(text, chars).0)
                }
            }
            Value::Array(items) => {
                let mut output = Vec::with_capacity(items.len().min(32));
                let fits = spend(budget, 2);
                *truncated |= !fits;
                for item in items {
                    if *budget == 0 || output.len() >= 256 || !spend(budget, 1) {
                        *budget = 0;
                        *truncated = true;
                        output.push(Value::String("[truncated for display]".into()));
                        break;
                    }
                    output.push(walk(item, budget, depth + 1, truncated));
                }
                Value::Array(output)
            }
            Value::Object(object) => {
                let mut output = serde_json::Map::new();
                let fits = spend(budget, 2);
                *truncated |= !fits;
                for (key, item) in object {
                    if *budget == 0
                        || output.len() >= 256
                        || !spend(budget, 2)
                        || !string_prefix(&key, budget).1
                    {
                        *budget = 0;
                        *truncated = true;
                        output.insert("_truncated".into(), Value::Bool(true));
                        break;
                    }
                    output.insert(key, walk(item, budget, depth + 1, truncated));
                }
                Value::Object(output)
            }
            scalar => {
                let cost = match &scalar {
                    Value::Null => 4,
                    Value::Bool(true) => 4,
                    Value::Bool(false) => 5,
                    // A single serde_json number is bounded, unlike a subtree.
                    Value::Number(number) => number.to_string().len(),
                    _ => unreachable!(),
                };
                if spend(budget, cost) {
                    scalar
                } else {
                    *truncated = true;
                    Value::String("[truncated for display]".into())
                }
            }
        }
    }

    let mut budget = limit.max(1);
    let mut truncated = false;
    let preview = walk(value, &mut budget, 0, &mut truncated);
    (preview, truncated)
}

fn cap_record_block_value(value: &mut Value, budget: &mut usize) -> bool {
    let Value::String(text) = value else {
        return false;
    };
    let (clipped, truncated) = truncate_display_text(std::mem::take(text), *budget);
    *budget = budget.saturating_sub(clipped.chars().count());
    *text = clipped;
    truncated
}

/// Reserve space for file-change accounting and delegation lifecycle before
/// clipping display-only text. Status must not depend on expanding a report.
/// Compact metadata has a fixed whitelist; hunks, content and arbitrary tool
/// payloads still use the ordinary structural preview budget.
fn preview_tool_result(value: Value, limit: usize) -> (Value, bool) {
    fn fields(value: &Value, keys: &[&str]) -> serde_json::Map<String, Value> {
        keys.iter()
            .filter_map(|key| {
                let value = value.get(*key)?;
                match value {
                    Value::String(text) if text.len() <= 1024 => {
                        Some(((*key).into(), value.clone()))
                    }
                    Value::Bool(_) | Value::Number(_) | Value::Null => {
                        Some(((*key).into(), value.clone()))
                    }
                    _ => None,
                }
            })
            .collect()
    }
    fn change(value: &Value) -> Value {
        let mut out = fields(value, &["path", "root"]);
        if let Some(stats) = value.get("changeStats").filter(|v| v.is_object()) {
            out.insert(
                "changeStats".into(),
                Value::Object(fields(
                    stats,
                    &["version", "additions", "deletions", "complete", "binary"],
                )),
            );
        }
        Value::Object(out)
    }
    fn delegation(value: &Value) -> Value {
        let mut out = fields(
            value,
            &[
                "delegationId",
                "agent",
                "modelId",
                "thinkingLevel",
                "status",
                "reportKind",
                "startedAt",
                "completedAt",
                "turns",
                "toolCalls",
                "lastToolName",
                "resumedFrom",
                "modelChangedFrom",
            ],
        );
        if let Some(error) = value.get("error").filter(|v| v.is_object()) {
            out.insert(
                "error".into(),
                Value::Object(fields(error, &["code", "message"])),
            );
        }
        Value::Object(out)
    }
    let Some(details) = value.get("details").filter(|v| v.is_object()) else {
        return preview_value(value, limit);
    };
    let has_delegation = details.get("delegationId").is_some_and(Value::is_string)
        || ["delegations", "stopped"]
            .iter()
            .any(|key| details.get(*key).is_some_and(Value::is_array));
    if !has_delegation
        && details.get("changeStats").is_none()
        && details.get("review").is_none()
        && details.get("fileChanges").is_none()
    {
        return preview_value(value, limit);
    }
    let mut retained = change(details).as_object().unwrap().clone();
    if has_delegation {
        retained.extend(delegation(details).as_object().unwrap().clone());
        for key in ["delegations", "stopped"] {
            if let Some(entries) = details.get(key).and_then(Value::as_array) {
                if entries.len() > 128 {
                    return preview_value(value, limit);
                }
                retained.insert(
                    key.into(),
                    Value::Array(entries.iter().map(delegation).collect()),
                );
            }
        }
    }
    if let Some(review) = details.get("review").filter(|v| v.is_object()) {
        // Preserve review identity, rollback and binary state for exactly the
        // same accounting as the live result. displayTruncated on the message
        // triggers a full detail read; do not reinterpret review.truncated.
        retained.insert(
            "review".into(),
            Value::Object(fields(
                review,
                &[
                    "version",
                    "snapshotId",
                    "messageId",
                    "path",
                    "operation",
                    "status",
                    "state",
                    "additions",
                    "deletions",
                    "binary",
                    "truncated",
                    "reversible",
                ],
            )),
        );
    }
    if let Some(files) = details.get("fileChanges").and_then(Value::as_array) {
        if files.len() > 128 {
            return preview_value(value, limit);
        }
        retained.insert(
            "fileChanges".into(),
            Value::Array(files.iter().map(change).collect()),
        );
    }
    let mut protected = serde_json::Map::new();
    protected.insert("details".into(), Value::Object(retained));
    if let Some(is_error) = value.get("isError").and_then(Value::as_bool) {
        protected.insert("isError".into(), Value::Bool(is_error));
    }
    // Only the bounded projection is serialized, never the full tool result.
    let reserved = serde_json::to_vec(&protected).map_or(usize::MAX, |bytes| bytes.len());
    if reserved >= limit {
        return preview_value(value, limit);
    }
    // Protect complete anchors before clipping an oversized Task report.
    let mut reserved = reserved;
    if details.get("delegationId").is_some_and(Value::is_string) {
        let marks = task_preview::compactions(details, limit - reserved);
        if !marks.is_empty() {
            protected.get_mut("details").unwrap()["delegateCompactions"] = Value::Array(marks);
            reserved = serde_json::to_vec(&protected).map_or(limit, |bytes| bytes.len());
        }
    }
    let (mut preview, truncated) = preview_value(value, limit.saturating_sub(reserved));
    if !truncated {
        return (preview, false);
    }
    if let Some(object) = preview.as_object_mut() {
        for (key, value) in protected {
            if key == "details" {
                if let Some(existing) = object.get_mut(&key).and_then(Value::as_object_mut) {
                    // Partial checkpoints can overwrite a complete preview mark
                    // with clipped text. Only the detail request owns the summary.
                    if value.get("delegateCompactions").is_some() {
                        existing.remove("delegateContext");
                    }
                    existing.extend(value.as_object().unwrap().clone());
                    continue;
                }
            }
            object.insert(key, value);
        }
    }
    (preview, true)
}

fn cap_record_blocks_for_display(record: &mut MessageRecord, limit: usize) -> bool {
    let Some(blocks) = record.blocks.as_array_mut() else {
        return false;
    };
    let mut truncated = false;
    let mut text_budget = limit.max(1);
    let mut thinking_budget = limit.max(1);
    for block in blocks {
        let Some(object) = block.as_object_mut() else {
            continue;
        };
        match object.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(text) = object.get_mut("text") {
                    truncated |= cap_record_block_value(text, &mut text_budget);
                }
            }
            Some("thinking") => {
                if let Some(text) = object.get_mut("text") {
                    truncated |= cap_record_block_value(text, &mut thinking_budget);
                }
            }
            Some("tool_call") => {
                for key in ["args", "result"] {
                    if let Some(value) = object.get_mut(key) {
                        let (preview, changed) = if key == "result" {
                            preview_tool_result(std::mem::take(value), limit)
                        } else {
                            preview_value(std::mem::take(value), limit)
                        };
                        *value = preview;
                        truncated |= changed;
                    }
                }
                if let Some(text) = object.get_mut("text") {
                    truncated |= cap_record_block_value(text, &mut text_budget);
                }
            }
            _ => {}
        }
    }
    truncated
}

fn record_to_ui_for_display(mut record: MessageRecord, limit: usize) -> UiMessage {
    // Bounded display projections omit provider replay: it is runtime-only
    // opaque data that can carry raw provider signatures.
    if let Some(blocks) = record.blocks.as_array_mut() {
        blocks.retain(|block| !provider_replay::is_block(block));
    }
    // Cap canonical blocks before concatenating text or cloning tool payloads.
    let truncated = cap_record_blocks_for_display(&mut record, limit);
    let mut message = record_to_ui(record);
    message.display_truncated = truncated;
    let (content, changed) = truncate_display_text(message.content, limit);
    message.content = content;
    message.display_truncated |= changed;
    if let Some(thinking) = message.thinking.take() {
        let (thinking, changed) = truncate_display_text(thinking, limit);
        message.thinking = Some(thinking);
        message.display_truncated |= changed;
    }
    // Tool arguments/results were already capped in the canonical block pass.
    if let Some(error) = message.error.take() {
        let (preview, changed) = preview_value(error, limit);
        message.error = Some(preview);
        message.display_truncated |= changed;
    }
    message
}

// A collapsed command/read/search row uses its arguments, timing and result
// counters. Its output is often stored three times (text, content, details).
// Keep other tools on their normal preview: e.g. images and change cards can
// appear outside the disclosure.
fn defer_folded_output(record: &mut MessageRecord) -> bool {
    if !matches!(
        record.tool_name.as_deref(),
        Some("Bash" | "Read" | "ReadContext" | "Grep")
    ) {
        return false;
    }
    let Some(block) = record
        .blocks
        .as_array_mut()
        .and_then(|blocks| {
            blocks
                .iter_mut()
                .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_call"))
        })
        .and_then(Value::as_object_mut)
    else {
        return false;
    };
    let Some(result) = block.get_mut("result").and_then(Value::as_object_mut) else {
        return false;
    };
    if !result.get("details").is_some_and(Value::is_object)
        || result.get("content").is_some_and(|content| {
            !content.as_array().is_some_and(|items| {
                items
                    .iter()
                    .all(|item| item.get("type").and_then(Value::as_str) == Some("text"))
            })
        })
    {
        return false;
    }
    let mut omitted = result.remove("content").is_some();
    if let Some(details) = result.get_mut("details").and_then(Value::as_object_mut) {
        for key in ["stdout", "stderr", "content"] {
            omitted |= details.remove(key).is_some();
        }
        // The collapsed count badge checks array presence and the count field.
        for key in ["matches", "files", "counts"] {
            if let Some(items) = details.get_mut(key).and_then(Value::as_array_mut) {
                omitted |= !items.is_empty();
                items.clear();
            }
        }
    }
    omitted |= block.remove("text").is_some();
    omitted
}

fn record_to_ui_with_options(mut record: MessageRecord, options: &SessionReadOptions) -> UiMessage {
    let limit = if record.role == "tool" {
        options.tool_content_limit.or(options.content_limit)
    } else {
        options.content_limit
    };
    let Some(limit) = limit else {
        return record_to_ui(record);
    };
    // Search focus text stays lossless. Do not mark it clipped just because
    // the ordinary content cap would have shortened this restored text.
    let focused = options.message_around.as_deref() == Some(record.id.as_str())
        && matches!(record.role.as_str(), "user" | "assistant");
    if focused {
        let mut record = record;
        let content = record_index_text(&record);
        if let Some(blocks) = record.blocks.as_array_mut() {
            for block in blocks {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    block["text"] = Value::String(String::new());
                }
            }
        }
        let mut message = record_to_ui_for_display(record, limit);
        if let Some(content) = content {
            message.content = content;
        }
        message
    } else {
        let deferred = options.folded_tool_details
            && record.role == "tool"
            && defer_folded_output(&mut record);
        let mut message = record_to_ui_for_display(record, limit);
        message.display_truncated |= deferred;
        message
    }
}

pub(crate) fn dedupe_records(records: Vec<MessageRecord>) -> Vec<MessageRecord> {
    let mut ordered: Vec<MessageRecord> = Vec::with_capacity(records.len());
    let mut by_id: std::collections::HashMap<String, usize> =
        std::collections::HashMap::with_capacity(records.len());
    for record in records {
        match by_id.get(&record.id) {
            Some(&pos) => ordered[pos] = record,
            None => {
                by_id.insert(record.id.clone(), ordered.len());
                ordered.push(record);
            }
        }
    }
    ordered
}

pub(crate) fn record_index_text(record: &MessageRecord) -> Option<String> {
    if record.role == "tool" {
        return None;
    }
    let text = record
        .blocks
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|block| {
            (block.get("type").and_then(Value::as_str) == Some("text"))
                .then(|| block.get("text").and_then(Value::as_str))
                .flatten()
        })
        .collect::<String>();
    (!text.is_empty()).then_some(text)
}

fn collect_tool_call_ids(records: &[MessageRecord]) -> std::collections::HashMap<String, String> {
    let mut ids = std::collections::HashMap::new();
    for record in records {
        let Some(blocks) = record.blocks.as_array() else {
            continue;
        };
        for block in blocks {
            let Some(object) = block.as_object() else {
                continue;
            };
            for key in ["callId", "toolCallId"] {
                if let Some(id) = object.get(key).and_then(Value::as_str) {
                    ids.entry(id.to_string())
                        .or_insert_with(|| Uuid::new_v4().to_string());
                }
            }
        }
    }
    ids
}

fn clone_records_for_fork(
    records: Vec<MessageRecord>,
) -> (
    Vec<MessageRecord>,
    std::collections::HashMap<String, String>,
    std::collections::HashMap<String, String>,
) {
    let records = dedupe_records(records);
    let tool_call_ids = collect_tool_call_ids(&records);
    let message_ids = records
        .iter()
        .map(|record| (record.id.clone(), Uuid::new_v4().to_string()))
        .collect::<std::collections::HashMap<_, _>>();
    let cloned = records
        .into_iter()
        .map(|mut record| {
            record.id = message_ids
                .get(&record.id)
                .cloned()
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            if let Some(meta) = record.meta.as_mut().and_then(Value::as_object_mut) {
                meta.remove("revisionRootId");
                meta.remove("revisionCount");
                meta.remove("activeRevision");
                if meta.is_empty() {
                    record.meta = None;
                }
            }
            if let Some(blocks) = record.blocks.as_array_mut() {
                for block in blocks {
                    let Some(object) = block.as_object_mut() else {
                        continue;
                    };
                    for key in ["callId", "toolCallId"] {
                        let Some(old_id) = object.get(key).and_then(Value::as_str) else {
                            continue;
                        };
                        if let Some(new_id) = tool_call_ids.get(old_id) {
                            object.insert(key.to_string(), json!(new_id));
                        }
                    }
                    // Review snapshots are owned by the source session's
                    // workspace. Keep the copied diff evidence visible, but
                    // prevent a fork from offering a rollback against a
                    // snapshot it does not own.
                    if object.get("type").and_then(Value::as_str) == Some("tool_call") {
                        if let Some(review) = object
                            .get_mut("result")
                            .and_then(Value::as_object_mut)
                            .and_then(|result| result.get_mut("details"))
                            .and_then(Value::as_object_mut)
                            .and_then(|details| details.get_mut("review"))
                            .and_then(Value::as_object_mut)
                        {
                            review.insert("reversible".into(), Value::Bool(false));
                        }
                    }
                }
            }
            record
        })
        .collect();
    (cloned, message_ids, tool_call_ids)
}

fn remap_value_strings(
    value: &mut Value,
    replacements: &std::collections::HashMap<String, String>,
) {
    match value {
        Value::String(text) => {
            if let Some(replacement) = replacements.get(text) {
                *text = replacement.clone();
            }
        }
        Value::Array(items) => {
            for item in items {
                remap_value_strings(item, replacements);
            }
        }
        Value::Object(object) => {
            for item in object.values_mut() {
                remap_value_strings(item, replacements);
            }
        }
        _ => {}
    }
}

fn clone_compaction_for_fork(
    mut compaction: CompactionRecord,
    message_ids: &std::collections::HashMap<String, String>,
    tool_call_ids: &std::collections::HashMap<String, String>,
) -> Option<CompactionRecord> {
    compaction.first_kept_message_id = compaction
        .first_kept_message_id
        .as_ref()
        .and_then(|id| message_ids.get(id).cloned());
    compaction.through_message_id = message_ids.get(&compaction.through_message_id)?.clone();
    compaction.id = Uuid::new_v4().to_string();
    if let Some(details) = compaction.details.as_mut().and_then(Value::as_object_mut) {
        if let Some(anchor) = details
            .get("presentation")
            .and_then(|p| p.get("throughMessageId"))
            .and_then(Value::as_str)
            .and_then(|id| message_ids.get(id))
            .cloned()
        {
            details.insert(
                "presentation".into(),
                serde_json::json!({"id": compaction.id, "throughMessageId": anchor}),
            );
        } else {
            details.remove("presentation");
        }
    }
    if let Some(tail) = compaction.retained_tail.as_mut() {
        remap_value_strings(tail, tool_call_ids);
    }
    Some(compaction)
}

/// Insert one search/index row for a message whose content lives in the
/// transcript file.
pub(crate) fn insert_index_row(
    conn: &rusqlite::Connection,
    session_id: &str,
    seq: i64,
    turn_id: Option<&str>,
    record: &MessageRecord,
    text: Option<&str>,
) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO messages (
            id, session_id, turn_id, seq, role, tool_name, is_error, text, created_at,
            title_visible, user_round
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
    )?;
    stmt.execute(params![
        record.id,
        session_id,
        turn_id,
        seq,
        record.role,
        record.tool_name,
        record.is_error,
        text,
        ts_to_ms(&record.created_at),
        titles::visible_text(record),
        rounds::is_user_round(record),
    ])?;
    Ok(())
}

fn recovered_session_title(records: &[MessageRecord]) -> String {
    let title = records
        .iter()
        .find(|record| record.role == "user")
        .and_then(record_index_text)
        .map(|text| {
            text.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(48)
                .collect::<String>()
        })
        .unwrap_or_default();
    if title.is_empty() {
        "Recovered session".into()
    } else {
        title
    }
}

fn insert_recovered_session_row(
    tx: &rusqlite::Transaction<'_>,
    session_id: &str,
    title: &str,
    last_seq: i64,
    created_at: i64,
    updated_at: i64,
) -> Result<()> {
    tx.prepare_cached(
        "INSERT INTO sessions (
            id, title, last_seq, thinking_level, permission_mode, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![
        session_id,
        title,
        last_seq,
        default_thinking_level(),
        default_permission_mode(),
        created_at,
        updated_at
    ])?;
    Ok(())
}

/// Restore a missing sessions row (and its search index) from an orphaned
/// JSONL transcript. Returns true when a row was inserted (D318).
pub fn restore_orphaned_session(db: &Database, session_id: &str) -> Result<bool> {
    if crate::assistant_identity::restart::is_retired(db.conn(), session_id)? {
        return Ok(false);
    }
    if session_created_at(db, session_id).is_ok() {
        return Ok(false);
    }
    let path = transcripts::transcript_path(db.data_dir(), session_id)?;
    if !path.exists() {
        return Ok(false);
    }
    let read = transcripts::read_transcript_with_compactions(db.data_dir(), session_id)?;
    let mut records = dedupe_records(read.messages);
    let mut remapped = false;
    for record in &mut records {
        if let Some(owner) = message_owner(db, &record.id)? {
            if owner != session_id {
                record.id = namespaced_message_id(session_id, &record.id);
                remapped = true;
            }
        }
    }
    if remapped {
        let header = records
            .first()
            .map(|record| record.created_at.clone())
            .unwrap_or_else(|| ms_to_ts(now_ms()));
        transcripts::write_transcript_with_compactions(
            db.data_dir(),
            session_id,
            &header,
            &records,
            &read.compactions,
        )?;
        invalidate_transcript_layout(session_id);
    }
    let created_at = records
        .first()
        .map(|record| ts_to_ms(&record.created_at))
        .unwrap_or_else(now_ms);
    let updated_at = records
        .last()
        .map(|record| ts_to_ms(&record.created_at))
        .unwrap_or(created_at);
    let title = recovered_session_title(&records);
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    insert_recovered_session_row(
        &tx,
        session_id,
        &title,
        records.len() as i64,
        created_at,
        updated_at,
    )?;
    for (seq, record) in records.iter().enumerate() {
        insert_index_row(
            &tx,
            session_id,
            seq as i64,
            None,
            record,
            record_index_text(record).as_deref(),
        )?;
    }
    tx.commit()?;
    tracing::info!(
        %session_id,
        messages = records.len(),
        "restored orphaned session row from transcript"
    );
    Ok(true)
}

/// Boot sweep: every live transcript whose sessions row is gone is reinserted
/// so the sidebar and the persistence outbox can see it again (D318).
pub fn recover_orphaned_sessions(db: &Database) -> Result<usize> {
    let mut restored = 0;
    for session_id in transcripts::list_transcript_sessions(db.data_dir())? {
        match restore_orphaned_session(db, &session_id) {
            Ok(true) => restored += 1,
            Ok(false) => {}
            Err(error) => {
                tracing::warn!(%session_id, %error, "orphaned session restore failed");
            }
        }
    }
    Ok(restored)
}

fn ensure_session_for_append(db: &Database, session_id: &str) -> Result<String> {
    if crate::assistant_identity::restart::is_retired(db.conn(), session_id)? {
        return Err(anyhow!("session retired by assistant restart"));
    }
    match session_created_at(db, session_id) {
        Ok(created) => Ok(created),
        Err(error) if error.to_string().starts_with("session not found") => {
            if restore_orphaned_session(db, session_id)? {
                return session_created_at(db, session_id);
            }
            let now = now_ms();
            let conn = db.conn();
            let tx = conn.unchecked_transaction()?;
            insert_recovered_session_row(&tx, session_id, "Recovered session", 0, now, now)?;
            tx.commit()?;
            tracing::warn!(
                %session_id,
                "recreated missing session row so a persistence outbox can drain"
            );
            session_created_at(db, session_id)
        }
        Err(error) => Err(error),
    }
}

/// The session's created_at (RFC3339, used as the transcript header stamp) —
/// doubles as the existence check before any transcript file is touched.
fn session_created_at(db: &Database, session_id: &str) -> Result<String> {
    let ms: Option<i64> = db
        .conn()
        .prepare_cached("SELECT created_at FROM sessions WHERE id = ?1")?
        .query_row(params![session_id], |r| r.get(0))
        .optional()?;
    ms.map(ms_to_ts)
        .ok_or_else(|| anyhow!("session not found: {session_id}"))
}

const SUMMARY_SELECT: &str =
    "SELECT s.id, s.title, s.last_seq, p.path, s.model_id, s.provider_id, s.mode,
            s.thinking_level, s.permission_mode, s.side_ask_parent_json,
            s.updated_at, s.created_at, s.fast_mode,
            EXISTS(SELECT 1 FROM assistant_session_identities a WHERE a.session_id=s.id) AS personal_assistant
     FROM available_sessions s LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.deleted_at IS NULL";

pub(crate) fn summary_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    Ok(SessionSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        message_count: row.get(2)?,
        project_path: row.get(3)?,
        model_id: row.get(4)?,
        provider_id: row.get(5)?,
        mode: row.get(6)?,
        thinking_level: row.get(7)?,
        permission_mode: row.get(8)?,
        side_ask_parent: row
            .get::<_, Option<String>>(9)?
            .and_then(|value| serde_json::from_str(&value).ok()),
        updated_at: ms_to_ts(row.get(10)?),
        created_at: ms_to_ts(row.get(11)?),
        fast_mode: row.get("fast_mode")?,
        personal_assistant: row.get("personal_assistant")?,
    })
}

// ---- sessions ---------------------------------------------------------------

pub fn list_sessions(db: &Database) -> Result<Vec<SessionSummary>> {
    let sql = format!("{SUMMARY_SELECT} ORDER BY s.updated_at DESC");
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map([], summary_from_row)?;
    let mut out = Vec::new();
    for row in rows {
        let mut session = row?;
        titles::derive_on_list(db, &mut session)?;
        out.push(session);
    }
    Ok(out)
}

/// Rebuild a missing canonical transcript from the durable SQLite message
/// index.  The index deliberately keeps searchable text and role metadata, so
/// this is a loss-bounded recovery path for an interrupted file move or an
/// older cleanup bug.  Existing transcripts are never rewritten.
pub fn repair_missing_transcripts(db: &Database) -> Result<usize> {
    let mut sessions = db
        .conn()
        .prepare("SELECT id, created_at FROM sessions ORDER BY created_at")?;
    let session_rows = sessions.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let mut repaired = 0;

    for session_row in session_rows {
        let (session_id, created_at) = session_row?;
        let path = transcripts::transcript_path(db.data_dir(), &session_id)?;
        if path.exists() {
            continue;
        }

        let mut messages = db.conn().prepare(
            "SELECT id, role, tool_name, is_error, text, created_at
             FROM messages WHERE session_id = ?1 ORDER BY seq",
        )?;
        let rows = messages.query_map(params![session_id], |row| {
            let id: String = row.get(0)?;
            let role: String = row.get(1)?;
            let tool_name: Option<String> = row.get(2)?;
            let is_error: bool = row.get(3)?;
            let text: Option<String> = row.get(4)?;
            let created_at_ms: i64 = row.get(5)?;
            let content = text.unwrap_or_default();
            let blocks = if role == "tool" {
                json!([{
                    "type": "tool_call",
                    "callId": id,
                    "name": tool_name.clone().unwrap_or_else(|| "tool".into()),
                    "text": content,
                }])
            } else {
                json!([{"type": "text", "text": content}])
            };
            let meta = (role != "tool").then(|| json!({"status": "complete"}));
            Ok(MessageRecord {
                id,
                role,
                tool_name,
                is_error,
                blocks,
                meta,
                created_at: ms_to_ts(created_at_ms),
            })
        })?;
        let records = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        transcripts::write_transcript(db.data_dir(), &session_id, &ms_to_ts(created_at), &records)?;
        repaired += 1;
    }

    Ok(repaired)
}

/// Backwards-compatible session constructor.  New callers that need an
/// explicit thinking level should use [`create_session_with_thinking`].
pub fn create_session(
    db: &Database,
    title: Option<String>,
    mode: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    project_path: Option<String>,
) -> Result<SessionSummary> {
    create_session_with_thinking(db, title, mode, provider_id, model_id, project_path, None)
}

/// Inputs for creating a durable session. Keeping the optional permission mode
/// in this value lets the host validate and persist the full configuration in
/// one database operation without widening the legacy constructor signature.
#[derive(Debug, Default)]
pub struct SessionCreateOptions {
    pub title: Option<String>,
    pub mode: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    pub project_path: Option<String>,
    pub thinking_level: Option<String>,
    pub permission_mode: Option<String>,
    pub fast_mode: bool,
}

pub fn create_session_with_thinking(
    db: &Database,
    title: Option<String>,
    mode: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
    project_path: Option<String>,
    thinking_level: Option<String>,
) -> Result<SessionSummary> {
    create_session_with_options(
        db,
        SessionCreateOptions {
            title,
            mode,
            provider_id,
            model_id,
            project_path,
            thinking_level,
            permission_mode: None,
            fast_mode: false,
        },
    )
}

/// Create a session with all optional configuration applied atomically.
///
/// Omitting `permission_mode` preserves the historical `inherit` default. The
/// extra input is used by trusted desktop orchestration so a new worker can be
/// created with its parent's permission ceiling in the same host transaction.
pub fn create_session_with_options(
    db: &Database,
    options: SessionCreateOptions,
) -> Result<SessionSummary> {
    let default_title = options.title.is_none();
    create_session_with_title_source(db, options, default_title)
}

pub(crate) fn create_session_with_title_source(
    db: &Database,
    options: SessionCreateOptions,
    default_title: bool,
) -> Result<SessionSummary> {
    let SessionCreateOptions {
        title,
        mode,
        provider_id,
        model_id,
        project_path,
        thinking_level,
        permission_mode,
        fast_mode,
    } = options;
    let now = now_ms();
    let id = Uuid::new_v4().to_string();
    let title = title.unwrap_or_else(|| "New task".into());
    let mode = normalize_mode(mode.as_deref());
    let thinking_level = thinking_level.unwrap_or_else(default_thinking_level);
    validate_thinking_level(&thinking_level)?;
    let permission_mode = permission_mode.unwrap_or_else(default_permission_mode);
    validate_permission_mode(&permission_mode)?;
    let project_id = match project_path
        .as_deref()
        .filter(|path| !path.trim().is_empty())
    {
        Some(path) => Some(db.ensure_project(path, false)?),
        None => None,
    };
    let project_path = match project_id {
        Some(id) => db.project_path(id)?,
        None => None,
    };
    // Expert and worker creation already own a transaction. Join that unit of
    // work rather than nesting BEGIN or committing the caller's transaction.
    let tx = db
        .conn()
        .is_autocommit()
        .then(|| db.conn().unchecked_transaction())
        .transpose()?;
    db.conn()
        .prepare_cached(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, mode, thinking_level,
                permission_mode, fast_mode, created_at, updated_at, title_source
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?10, ?9, ?9, ?11)",
        )?
        .execute(params![
            id,
            title,
            project_id,
            provider_id,
            model_id,
            mode,
            thinking_level,
            permission_mode,
            now,
            fast_mode,
            if default_title { "default" } else { "manual" }
        ])?;
    if let Some(kind) = crate::plans::kind_for_mode(&mode) {
        crate::plans::task_slot::acquire(db.conn(), &id, kind)?;
    }
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(SessionSummary {
        personal_assistant: false,
        id,
        title,
        message_count: 0,
        project_path,
        model_id,
        provider_id,
        mode,
        thinking_level,
        permission_mode,
        fast_mode,
        side_ask_parent: None,
        updated_at: ms_to_ts(now),
        created_at: ms_to_ts(now),
    })
}

/// The persisted per-session permission mode, or None for unknown sessions.
pub fn session_permission_mode(db: &Database, id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT permission_mode FROM sessions WHERE id = ?1")?
        .query_row(params![id], |row| row.get(0))
        .optional()?)
}

/// Resolve the durable operating mode for authorization. Unknown sessions
/// return None so callers can fail closed instead of trusting sidecar input.
pub fn session_mode(db: &Database, id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .prepare_cached("SELECT mode FROM sessions WHERE id = ?1")?
        .query_row(params![id], |row| row.get::<_, String>(0))
        .optional()?
        .map(|mode| normalize_mode(Some(&mode))))
}

/// Process-wide cache of transcript layouts, keyed by session id.
///
/// The layout is derived data: it can always be rebuilt by scanning the file,
/// and `file_len` makes a stale entry detectable. Caching it turns a repeated
/// session open, and each older page, into a bounded seek-and-parse instead of
/// another full-history scan.
static TRANSCRIPT_LAYOUTS: OnceLock<Mutex<HashMap<String, transcripts::TranscriptLayout>>> =
    OnceLock::new();

fn layout_cache() -> &'static Mutex<HashMap<String, transcripts::TranscriptLayout>> {
    TRANSCRIPT_LAYOUTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Return an up-to-date layout for one session, reusing the cached offsets and
/// scanning only what was appended since.
pub(crate) fn session_layout(
    db: &Database,
    session_id: &str,
) -> Result<transcripts::TranscriptLayout> {
    session_layout_for_read(db, session_id, true)
}

/// A tool read may reuse the layout built during context restoration, but
/// cannot trigger an arbitrarily large cold scan under the Host lock.
pub(crate) fn bounded_session_layout(
    db: &Database,
    session_id: &str,
    scan_bytes: u64,
) -> Result<Option<transcripts::TranscriptLayout>> {
    let path = transcripts::transcript_path(db.data_dir(), session_id)?;
    let len = std::fs::metadata(path)?.len();
    let cached = cached_session_layout(session_id);
    if len > scan_bytes
        && (!cached.has_unique_complete_positions()
            || cached.file_len > len
            || len - cached.file_len > scan_bytes)
    {
        return Ok(None);
    }
    refresh_session_layout(db, session_id, cached, true).map(Some)
}

fn session_layout_for_read(
    db: &Database,
    session_id: &str,
    index_ids: bool,
) -> Result<transcripts::TranscriptLayout> {
    refresh_session_layout(db, session_id, cached_session_layout(session_id), index_ids)
}

fn cached_session_layout(session_id: &str) -> transcripts::TranscriptLayout {
    layout_cache()
        .lock()
        .ok()
        .and_then(|guard| guard.get(session_id).cloned())
        .unwrap_or_default()
}

fn refresh_session_layout(
    db: &Database,
    session_id: &str,
    cached: transcripts::TranscriptLayout,
    index_ids: bool,
) -> Result<transcripts::TranscriptLayout> {
    let layout =
        transcripts::refresh_layout_for_read(db.data_dir(), session_id, cached, index_ids)?;
    if let Ok(mut guard) = layout_cache().lock() {
        guard.insert(session_id.to_string(), layout.clone());
    }
    Ok(layout)
}

/// Drop a session's cached layout. Called after a rewrite or a delete so the
/// next read rebuilds from the file rather than trusting stale offsets.
pub fn invalidate_transcript_layout(session_id: &str) {
    if let Ok(mut guard) = layout_cache().lock() {
        guard.remove(session_id);
    }
}

/// Adopt the layout a byte-range rewrite just produced. Every offset describes
/// the file on disk, so the next read seeks instead of rescanning a history that
/// did not change.
fn store_transcript_layout(session_id: &str, layout: transcripts::TranscriptLayout) {
    if let Ok(mut guard) = layout_cache().lock() {
        guard.insert(session_id.to_string(), layout);
    }
}

pub fn get_session(db: &Database, id: &str) -> Result<Option<SessionDetail>> {
    get_session_with_options(db, id, SessionReadOptions::default())
}

/// Choose complete conversation boundaries before materializing message bodies.
fn conversation_window(
    db: &Database,
    id: &str,
    layout: &transcripts::TranscriptLayout,
    options: &SessionReadOptions,
) -> Result<(usize, usize)> {
    let total = layout.message_count();
    if total == 0 {
        return Ok((0, 0));
    }
    let mut statement = db.conn().prepare_cached(
        "SELECT id, turn_id FROM messages WHERE session_id = ?1 AND role = 'user' AND turn_id IS NOT NULL")?;
    let turns: std::collections::HashMap<String, String> = statement
        .query_map(params![id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut seen_turns = std::collections::HashSet::new();
    let mut starts = vec![0];
    let mut first = true;
    for (position, message_id) in &layout.request_boundaries {
        if let Some(turn) = turns.get(message_id) {
            if !seen_turns.insert(turn) {
                continue;
            }
        }
        // Leading system/import records belong to the first conversation.
        if first {
            first = false;
            continue;
        }
        starts.push(*position);
    }
    let requested_end = options
        .message_before
        .map(|value| value.max(0) as usize)
        .unwrap_or(total)
        .min(total);
    let end = starts
        .iter()
        .copied()
        .find(|position| *position >= requested_end)
        .unwrap_or(total);
    let end_group = starts.partition_point(|position| *position < end);
    let budgeted = options.history_byte_budget.is_some() || options.history_record_budget.is_some();
    // Preserve the legacy unbudgeted limit; budgeted UI pages contain at most ten turns.
    let count = options
        .conversation_limit
        .unwrap_or(1)
        .clamp(1, if budgeted { 10 } else { 50 }) as usize;
    let first_group = end_group.saturating_sub(count);
    let mut start = end;
    for &candidate in starts[first_group..end_group].iter().rev() {
        // Never split or drop the newest conversation, even if it alone exceeds
        // either budget. Stop at the first older group that does not fit: no gaps.
        if start != end
            && (options
                .history_byte_budget
                .is_some_and(|budget| layout.message_source_bytes(candidate, end) > budget)
                || options
                    .history_record_budget
                    .is_some_and(|budget| (end - candidate) as u64 > budget))
        {
            break;
        }
        start = candidate;
    }
    Ok((start, end))
}

/// Validate a session without loading or serializing its transcript.
/// Attachment imports only need this indexed lookup, regardless of history size.
pub fn session_exists(db: &Database, id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM available_sessions WHERE id = ?1 AND deleted_at IS NULL)",
        params![id],
        |row| row.get(0),
    )?)
}

fn record_is_nested(record: &MessageRecord) -> bool {
    record
        .meta
        .as_ref()
        .and_then(|value| value.get("parentToolCallId"))
        .and_then(Value::as_str)
        .is_some()
}

/// A renderer page must start at a logical turn boundary. Tool and assistant
/// rows are persisted as separate message lines, so a physical page can land
/// in the middle of one turn and make its duration/step count grow every time
/// the reader prepends another page. User requests (excluding steering rows)
/// and system rows are the boundaries used by the renderer's turn projection.
fn record_starts_turn(record: &MessageRecord) -> bool {
    if record.role == "system" {
        return true;
    }
    if record.role != "user" {
        return false;
    }
    let meta = record.meta.as_ref();
    let steering = meta
        .and_then(|value| value.get("steering"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    !steering && !record_is_nested(record)
}

fn page_starts_turn_boundary(messages: &[MessageRecord]) -> bool {
    messages
        .first()
        .is_some_and(|record| !record_is_nested(record) && record_starts_turn(record))
}

/// Load a session detail with an optional renderer-facing message window.
/// The uncapped default is intentionally retained for the sidecar and for
/// mutation paths that need the canonical transcript. Renderer callers should
/// request a bounded tail and a display content limit.
/// Metadata only: never opens or indexes the transcript/checkpoints.
pub fn get_session_summary(db: &Database, id: &str) -> Result<Option<SessionSummary>> {
    let sql = format!("{SUMMARY_SELECT} AND s.id = ?1");
    Ok(db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id], summary_from_row)
        .optional()?)
}

pub fn get_session_with_options(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
) -> Result<Option<SessionDetail>> {
    get_session_read(db, id, options, false)
}

/// Restores only the current model context, without UI truncation or old checkpoint payloads.
pub fn get_session_context(db: &Database, id: &str) -> Result<Option<SessionDetail>> {
    get_session_read(db, id, SessionReadOptions::default(), true)
}

/// A usage-only read normally follows a strict page. Reuse its verified index;
/// leave ambiguous records and interrupted compaction cleanup to context restore.
pub fn read_context_tokens(db: &Database, id: &str) -> Result<Option<i64>> {
    if !session_exists(db, id)? {
        return Ok(None);
    }
    if compaction_progress::read(db, id)?.is_none() {
        if let Some(tokens) = session_layout(db, id)?.indexed_context_tokens() {
            return Ok((tokens > 0).then_some(tokens));
        }
    }
    Ok(get_session_context(db, id)?
        .as_ref()
        .and_then(session_context_tokens))
}

/// Aggregate cold context usage in the persistence owner; never ship message bodies for a counter.
pub fn session_context_tokens(session: &SessionDetail) -> Option<i64> {
    let checkpoint = session.compactions.last().or(session.compaction.as_ref());
    let start = checkpoint
        .and_then(|checkpoint| {
            session
                .messages
                .iter()
                .position(|message| message.id == checkpoint.through_message_id)
        })
        .map_or(0, |index| index + 1);
    session.messages[start..]
        .iter()
        .filter(|message| {
            !message
                .parent_tool_call_id
                .as_deref()
                .is_some_and(|id| !id.is_empty())
        })
        .filter_map(|message| message.usage.as_ref())
        .map(MessageUsage::occupied)
        .filter(|tokens| *tokens > 0)
        .max()
}

/// Lossless read-only display detail, scoped to a live session. The derived
/// physical identity index preserves last-valid-write-wins without model restoration.
/// With a warm layout only the selected message is decoded; no checkpoint payloads are loaded.
pub fn get_session_message(db: &Database, id: &str, message_id: &str) -> Result<Option<UiMessage>> {
    if !session_exists(db, id)? {
        return Ok(None);
    }
    let layout = session_layout(db, id)?;
    if layout.message_count() == 0 {
        return Ok(None);
    }
    let Some(position) =
        transcripts::find_message_position(db.data_dir(), id, &layout, message_id)?
    else {
        return Ok(None);
    };
    let read = transcripts::read_transcript_messages_with_layout(
        db.data_dir(),
        id,
        &layout,
        position,
        Some(1),
    )?;
    Ok(read
        .messages
        .into_iter()
        .find(|record| record.id == message_id)
        .map(record_to_ui))
}

/// Largest lossless detail chunk, in characters (at most 64 KiB of UTF-8).
pub const MESSAGE_CHUNK_MAX_CHARS: usize = 16 * 1024;
/// Chunk size used when a caller omits `limit`.
pub const MESSAGE_CHUNK_DEFAULT_CHARS: usize = 8 * 1024;

/// One slice of a message's lossless JSON projection.
pub struct MessageChunk {
    pub text: String,
    pub next_offset: Option<usize>,
}

/// Full JSON text of one message, exactly as `session.getMessage` projects it.
/// Scoped to the indexed position of that single row: no session restore and no
/// checkpoint payload is loaded.
fn message_json_text(db: &Database, id: &str, message_id: &str) -> Result<Option<String>> {
    if !session_exists(db, id)? {
        return Ok(None);
    }
    let layout = session_layout(db, id)?;
    let Some(position) =
        transcripts::find_message_position(db.data_dir(), id, &layout, message_id)?
    else {
        return Ok(None);
    };
    let Some(mut reader) = transcripts::MessageLineReader::open(db.data_dir(), id)? else {
        return Ok(None);
    };
    let Some(record) = reader.message_at(&layout, position)? else {
        return Ok(None);
    };
    Ok(Some(serde_json::to_string(&record_to_ui(record))?))
}

/// Slice one message's lossless JSON by character offsets.
///
/// Offsets and limits are Unicode scalar values, not bytes, so a chunk boundary
/// always falls on a valid UTF-8 boundary. `limit` is clamped to
/// 1..`MESSAGE_CHUNK_MAX_CHARS`; callers page with the returned `nextOffset`
/// until it is `None`, then parse the concatenated text. The canonical
/// transcript is never truncated: only the transport slice is bounded.
pub fn get_session_message_chunk(
    db: &Database,
    id: &str,
    message_id: &str,
    offset: usize,
    limit: usize,
) -> Result<Option<MessageChunk>> {
    let Some(json) = message_json_text(db, id, message_id)? else {
        return Ok(None);
    };
    Ok(Some(slice_message_text(&json, offset, limit)))
}

/// User-facing details exclude the storage envelope, reasoning and usage metadata.
/// Offsets address Unicode scalar values in the displayed text, not serialized JSON.
pub fn get_session_message_display_chunk(
    db: &Database,
    id: &str,
    message_id: &str,
    offset: usize,
    limit: usize,
) -> Result<Option<MessageChunk>> {
    let Some(message) = get_session_message(db, id, message_id)? else {
        return Ok(None);
    };
    let text = if message.role == "tool" {
        match message.tool_result {
            Some(Value::String(result)) => result,
            Some(result) => serde_json::to_string_pretty(&result)?,
            None => message.content,
        }
    } else {
        message.content
    };
    Ok(Some(slice_message_text(&text, offset, limit)))
}

fn slice_message_text(source: &str, offset: usize, limit: usize) -> MessageChunk {
    let limit = limit.clamp(1, MESSAGE_CHUNK_MAX_CHARS);
    let mut chars = source.chars().skip(offset);
    let mut text = String::with_capacity(limit.min(4096));
    let mut taken = 0usize;
    let mut next_offset = None;
    for ch in chars.by_ref() {
        if taken == limit {
            next_offset = Some(offset.saturating_add(taken));
            break;
        }
        text.push(ch);
        taken += 1;
    }
    MessageChunk { text, next_offset }
}
// ---- Strict history pages ----------------------------------------------------
//
// A strict page is the mobile-friendly form of a bounded read:
//
// * it never extends backwards to a whole turn, so one huge turn cannot inflate
//   the answer beyond `messageLimit` physical lines;
// * one serialized byte budget covers the page rows plus the request anchors;
// * every row carries its persisted turn, and the user request that opened that
//   turn is reported through `historyTurns` even when it lies outside the page;
// * the row cursor is physical, so duplicate, empty and undecodable pages still
//   advance instead of returning the same window forever.

/// Hard ceiling for one strict history response, in serialized bytes.
pub const STRICT_HISTORY_MAX_BYTE_BUDGET: u64 = 512 * 1024;
/// Budget used when a caller opts into `strictHistory` without naming one.
pub const STRICT_HISTORY_DEFAULT_BYTE_BUDGET: u64 = 512 * 1024;
/// A page must always be renderable, so smaller requested budgets are raised.
pub const STRICT_HISTORY_MIN_BYTE_BUDGET: u64 = 8 * 1024;
/// Largest physical page a strict read will consider.
pub const STRICT_HISTORY_MAX_MESSAGE_LIMIT: i64 = 200;
/// Characters kept per identity/status field on a strict row.
const STRICT_METADATA_TEXT_CHARS: usize = 256;
/// Attachments above this count are display noise, not payload.
const STRICT_ATTACHMENT_LIMIT: usize = 32;
/// Structural preview budget for embedded JSON metadata (`sessionMessage`, ...).
const STRICT_JSON_METADATA_BYTES: usize = 1024;
/// Reserve for the session summary, cursors and the JSON envelope.
const STRICT_ENVELOPE_RESERVE: usize = 4 * 1024;
/// Largest serialized row target, so one huge row cannot consume the page.
const STRICT_MAX_ROW_BYTES: usize = 128 * 1024;
const STRICT_MIN_ROW_BYTES: usize = 2 * 1024;
const STRICT_MAX_ANCHOR_BYTES: usize = 32 * 1024;
const STRICT_MIN_ANCHOR_BYTES: usize = 1024;

/// One strictly bounded page, before it is folded into `SessionDetail`.
struct StrictHistoryRead {
    messages: Vec<UiMessage>,
    turns: Vec<HistoryTurn>,
    message_start: i64,
    message_end: i64,
    has_more_before: bool,
    has_more_after: bool,
}

fn clip_metadata_text(text: String, max_chars: usize) -> (String, bool) {
    if text.chars().count() <= max_chars {
        return (text, false);
    }
    let clipped = text.chars().take(max_chars).collect::<String>();
    (format!("{clipped}…"), true)
}

fn clip_optional_text(field: &mut Option<String>, max_chars: usize) -> bool {
    let Some(value) = field.take() else {
        return false;
    };
    let (value, changed) = clip_metadata_text(value, max_chars);
    *field = Some(value);
    changed
}

/// Bound the display-only metadata of one strict row. Content, thinking and
/// tool payloads are capped separately; this keeps identities readable while
/// stopping a nested JSON value, attachment list or label from dominating the
/// page budget. Returns whether anything was reduced.
fn cap_strict_metadata(message: &mut UiMessage) -> bool {
    let mut truncated = clip_optional_text(&mut message.status, STRICT_METADATA_TEXT_CHARS)
        | clip_optional_text(&mut message.model_id, STRICT_METADATA_TEXT_CHARS)
        | clip_optional_text(&mut message.provider_id, STRICT_METADATA_TEXT_CHARS)
        | clip_optional_text(&mut message.tool_name, STRICT_METADATA_TEXT_CHARS)
        | clip_optional_text(&mut message.tool_status, STRICT_METADATA_TEXT_CHARS)
        | clip_optional_text(&mut message.agent_name, STRICT_METADATA_TEXT_CHARS);
    for value in [
        &mut message.session_message,
        &mut message.hosted_search,
        &mut message.error,
    ] {
        if let Some(current) = value.take() {
            let (preview, changed) = preview_value(current, STRICT_JSON_METADATA_BYTES);
            *value = Some(preview);
            truncated |= changed;
        }
    }
    if let Some(attachments) = message.attachments.as_mut() {
        if attachments.len() > STRICT_ATTACHMENT_LIMIT {
            attachments.truncate(STRICT_ATTACHMENT_LIMIT);
            truncated = true;
        }
        for attachment in attachments.iter_mut() {
            // References and IDs participate in lookups; only labels are previews.
            for field in [&mut attachment.kind, &mut attachment.name] {
                let (value, changed) =
                    clip_metadata_text(std::mem::take(field), STRICT_METADATA_TEXT_CHARS);
                *field = value;
                truncated |= changed;
            }
            truncated |= clip_optional_text(&mut attachment.mime_type, STRICT_METADATA_TEXT_CHARS);
        }
    }
    truncated
}

fn serialized_message_len(message: &UiMessage) -> usize {
    serde_json::to_vec(message)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
}

/// Characters of `text` whose JSON-escaped form fits `budget` bytes, quotes
/// included. Escapes are counted exactly, so multi-byte and control characters
/// cannot smuggle the row past its serialized allowance.
fn content_chars_for_json_budget(text: &str, budget: usize) -> usize {
    let mut spent = 2usize;
    let mut chars = 0usize;
    for ch in text.chars() {
        let cost = json_char_cost(ch);
        if spent.saturating_add(cost) > budget {
            break;
        }
        spent += cost;
        chars += 1;
    }
    chars
}

/// Degrade one row until its serialized JSON fits `budget`. A single giant row
/// is previewed instead of widening the response, and `displayTruncated` says
/// so; the lossless copy stays in the transcript and in `session.getMessageChunk`.
fn fit_strict_message(mut message: UiMessage, budget: usize) -> (UiMessage, usize) {
    let mut size = serialized_message_len(&message);
    if size <= budget {
        return (message, size);
    }
    // Primary text keeps a readable prefix of the allowance.
    let (content, changed) =
        truncate_display_text(std::mem::take(&mut message.content), (budget / 2).max(1));
    message.content = content;
    message.display_truncated |= changed;
    if let Some(thinking) = message.thinking.take() {
        let (thinking, changed) = truncate_display_text(thinking, (budget / 8).max(1));
        message.thinking = Some(thinking);
        message.display_truncated |= changed;
    }
    for value in [&mut message.tool_args, &mut message.tool_result] {
        if let Some(current) = value.take() {
            let (preview, changed) = preview_value(current, (budget / 4).max(256));
            *value = Some(preview);
            message.display_truncated |= changed;
        }
    }
    size = serialized_message_len(&message);
    if size > budget {
        // Only identity, text and counters remain; nothing optional can be
        // dropped any more.
        message.session_message = None;
        message.attachments = None;
        message.hosted_search = None;
        message.provider_replay = None;
        message.error = None;
        message.thinking = None;
        message.tool_args = None;
        message.tool_result = None;
        message.display_truncated = true;
        size = serialized_message_len(&message);
    }
    if size > budget {
        let rest = size.saturating_sub(
            serde_json::to_string(&message.content)
                .map(|text| text.len())
                .unwrap_or(0),
        );
        let keep = content_chars_for_json_budget(
            &message.content,
            budget.saturating_sub(rest).saturating_sub(128),
        );
        let (content, changed) = truncate_display_text(std::mem::take(&mut message.content), keep);
        message.content = content;
        message.display_truncated |= changed;
        size = serialized_message_len(&message);
        if size > budget {
            // The row identity itself is close to the allowance: publish an
            // empty body rather than an oversized response.
            message.content = String::new();
            message.display_truncated = true;
            size = serialized_message_len(&message);
        }
    }
    (message, size)
}

/// Project one transcript row for a strict page under a serialized allowance.
fn strict_history_message(
    record: MessageRecord,
    budget: usize,
    turn_id: Option<String>,
    options: &SessionReadOptions,
) -> (UiMessage, usize) {
    let limit = if record.role == "tool" {
        options.tool_content_limit.or(options.content_limit)
    } else {
        options.content_limit
    };
    // A byte allowance is also a conservative character cap: one character is
    // at most four UTF-8 bytes.
    let char_limit = limit.map_or(budget, |limit| limit.min(budget)).max(1);
    let mut message = record_to_ui_for_display(record, char_limit);
    message.turn_id = turn_id;
    message.display_truncated |= cap_strict_metadata(&mut message);
    fit_strict_message(message, budget)
}

/// Index into `layout.request_boundaries` that owns one physical position.
/// Leading system/import rows before the first request belong to the first
/// turn, matching the whole-conversation page rule. `None` means the transcript
/// has no user request at all.
fn request_anchor(boundaries: &[(usize, String)], position: usize) -> Option<usize> {
    if boundaries.is_empty() {
        return None;
    }
    Some(
        boundaries
            .partition_point(|(at, _)| *at <= position)
            .saturating_sub(1),
    )
}

/// Persisted turn ownership for the requests that can appear in this page.
/// Bounded by the anchors in the window: this never scans the session's rows.
fn persisted_turn_ids(
    db: &Database,
    session_id: &str,
    anchor_ids: &[String],
) -> Result<HashMap<String, String>> {
    let mut unique = anchor_ids.iter().map(String::as_str).collect::<Vec<_>>();
    unique.sort_unstable();
    unique.dedup();
    let mut turns = HashMap::new();
    // Stay below SQLite's bound-variable limit on every supported build.
    for chunk in unique.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, turn_id FROM messages
             WHERE session_id = ?1 AND turn_id IS NOT NULL AND id IN ({placeholders})"
        );
        let mut statement = db.conn().prepare_cached(&sql)?;
        let mut values = Vec::with_capacity(chunk.len() + 1);
        values.push(session_id);
        values.extend(chunk.iter().copied());
        let rows = statement.query_map(rusqlite::params_from_iter(values), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (message_id, turn_id) = row?;
            turns.insert(message_id, turn_id);
        }
    }
    Ok(turns)
}

/// Read one strictly bounded page.
///
/// `None` means the `messageAround` anchor does not exist, matching the legacy
/// message window contract. Rows are decided newest first while the serialized
/// allowance lasts, so neither the page nor a single row can grow unbounded.
fn strict_history_read(
    db: &Database,
    id: &str,
    options: &SessionReadOptions,
    layout: &transcripts::TranscriptLayout,
) -> Result<Option<StrictHistoryRead>> {
    let total = layout.message_count();
    let limit = options
        .message_limit
        .unwrap_or(0)
        .clamp(0, STRICT_HISTORY_MAX_MESSAGE_LIMIT) as usize;
    let limit = options
        .history_record_budget
        .map_or(limit, |budget| limit.min(budget as usize))
        .max(1);
    let before = if let Some(message_id) = options.message_around.as_deref() {
        let Some(position) =
            transcripts::find_message_position(db.data_dir(), id, layout, message_id)?
        else {
            return Ok(None);
        };
        (position + limit / 2 + 1).min(total)
    } else {
        options
            .message_before
            .map(|value| (value.max(0) as usize).min(total))
            .unwrap_or(total)
    };
    let start = before.saturating_sub(limit);

    let budget = options
        .history_byte_budget
        .unwrap_or(STRICT_HISTORY_DEFAULT_BYTE_BUDGET)
        .clamp(
            STRICT_HISTORY_MIN_BYTE_BUDGET,
            STRICT_HISTORY_MAX_BYTE_BUDGET,
        ) as usize;
    // The envelope and summary are fixed overhead; what remains is shared by
    // rows and anchors. Anchors are reserved up front so a page made of one
    // huge turn always has room to report the request that opened it.
    let working = budget
        .saturating_sub(STRICT_ENVELOPE_RESERVE)
        .max(STRICT_MIN_ROW_BYTES);
    let anchor_reserve = (working / 4).clamp(STRICT_MIN_ANCHOR_BYTES, STRICT_MAX_ANCHOR_BYTES);
    let row_budget = working.saturating_sub(anchor_reserve);
    let row_cap = (row_budget / 4).clamp(STRICT_MIN_ROW_BYTES, STRICT_MAX_ROW_BYTES);

    // Resolve turn ownership from the SQLite index for the requests this window
    // can reach, and fall back to the request id for older sessions.
    let mut anchor_indexes: Vec<usize> = Vec::new();
    for position in start..before {
        if let Some(anchor) = request_anchor(&layout.request_boundaries, position) {
            if anchor_indexes.last().copied() != Some(anchor) {
                anchor_indexes.push(anchor);
            }
        }
    }
    let anchor_ids = anchor_indexes
        .iter()
        .map(|index| layout.request_boundaries[*index].1.clone())
        .collect::<Vec<_>>();
    let persisted = persisted_turn_ids(db, id, &anchor_ids)?;
    let turn_for_anchor = |index: usize| -> String {
        let anchor_id = &layout.request_boundaries[index].1;
        persisted
            .get(anchor_id)
            .cloned()
            .unwrap_or_else(|| anchor_id.clone())
    };

    let mut messages: Vec<(usize, UiMessage)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    // Physical progress cursor: every consumed line moves it, so duplicates,
    // invalid lines and an exhausted budget all advance the next older page.
    let mut cursor = before;
    let mut used = 0usize;
    if let Some(mut reader) = transcripts::MessageLineReader::open(db.data_dir(), id)? {
        for position in (start..before).rev() {
            cursor = position;
            let Some(record) = reader.message_at(layout, position)? else {
                continue;
            };
            // Newest valid write wins inside the page; an older rewrite of the
            // same id is not re-sent.
            if !seen.insert(record.id.clone()) {
                continue;
            }
            if !messages.is_empty() && used + STRICT_MIN_ROW_BYTES > row_budget {
                break;
            }
            let anchor = request_anchor(&layout.request_boundaries, position);
            let turn_id = anchor.map(&turn_for_anchor);
            let remaining = row_budget.saturating_sub(used).max(STRICT_MIN_ROW_BYTES);
            let (message, size) =
                strict_history_message(record, remaining.min(row_cap), turn_id, options);
            used = used.saturating_add(size);
            messages.push((position, message));
            if used >= row_budget {
                break;
            }
        }
    }
    messages.reverse();
    let oldest = messages.first().map_or(cursor, |(position, _)| *position);

    // Group the user requests that open the turns covered by this page. The
    // grouping only walks the request index, so a long turn is never rescanned.
    let boundaries = &layout.request_boundaries;
    let mut groups: Vec<(String, usize, usize)> = Vec::new();
    let mut group_anchors: Vec<usize> = Vec::new();
    if before > oldest && !boundaries.is_empty() {
        let first = boundaries
            .partition_point(|(at, _)| *at <= oldest)
            .saturating_sub(1);
        let last = boundaries
            .partition_point(|(at, _)| *at < before)
            .saturating_sub(1);
        for index in first..=last {
            let turn_id = turn_for_anchor(index);
            let turn_end = boundaries.get(index + 1).map_or(total, |(at, _)| *at);
            match groups.last_mut() {
                Some(group) if group.0 == turn_id => group.2 = turn_end,
                _ => {
                    groups.push((turn_id, boundaries[index].0, turn_end));
                    group_anchors.push(index);
                }
            }
        }
    }

    // Anchors share what the rows left over, so the whole response stays inside
    // one budget. At least one anchor fits whenever a turn is covered at all.
    let anchor_total = working.saturating_sub(used);
    let per_anchor = (anchor_total / groups.len().max(1))
        .clamp(STRICT_MIN_ANCHOR_BYTES, STRICT_MAX_ANCHOR_BYTES);
    let mut anchor_used = 0usize;
    let mut turns = Vec::with_capacity(groups.len());
    let mut anchor_reader = transcripts::MessageLineReader::open(db.data_dir(), id)?;
    for ((turn_id, request_position, turn_end), anchor_index) in
        groups.into_iter().zip(group_anchors)
    {
        let partial_before = request_position < oldest;
        let partial_after = turn_end > before;
        let totals = layout.turn_metrics(request_position, turn_end);
        let request = if anchor_used + STRICT_MIN_ANCHOR_BYTES <= anchor_total {
            let target = per_anchor.min(anchor_total - anchor_used);
            let record = match anchor_reader.as_mut() {
                Some(reader) => reader.message_at(layout, boundaries[anchor_index].0)?,
                None => None,
            };
            record.map(|record| {
                let (message, size) = strict_history_message(
                    record,
                    target.max(STRICT_MIN_ANCHOR_BYTES),
                    Some(turn_id.clone()),
                    options,
                );
                anchor_used = anchor_used.saturating_add(size);
                message
            })
        } else {
            None
        };
        turns.push(HistoryTurn {
            turn_id,
            request,
            partial_before,
            partial_after,
            steps: totals.as_ref().map(|t| t.steps),
            duration_ms: totals.as_ref().and_then(|t| t.duration_ms),
            tool_actions: totals.map(|t| t.tool_actions),
        });
    }

    Ok(Some(StrictHistoryRead {
        messages: messages.into_iter().map(|(_, message)| message).collect(),
        turns,
        message_start: oldest as i64,
        message_end: before as i64,
        has_more_before: oldest > 0,
        has_more_after: before < total,
    }))
}

/// Include every field in the final transport budget, including headers and a
/// navigation parent outside the physical page. Shrinking changes display
/// payloads only: cursor coordinates and lookup identities stay intact.
fn fit_strict_detail(mut detail: SessionDetail, budget: usize) -> Result<SessionDetail> {
    let mut size = serde_json::to_vec(&detail)?.len();
    while size > budget {
        let payloads = detail
            .messages
            .iter_mut()
            .chain(
                detail
                    .history_turns
                    .iter_mut()
                    .filter_map(|turn| turn.request.as_mut()),
            )
            .chain(detail.navigation_parent.iter_mut());
        for message in payloads {
            let target = (serialized_message_len(message) / 2).max(256);
            *message = fit_strict_message(message.clone(), target).0;
        }
        let next_size = serde_json::to_vec(&detail)?.len();
        if next_size >= size {
            // Never return an oversized response or corrupt an identity to fit.
            return Err(anyhow!(
                "history page metadata exceeds the response byte budget"
            ));
        }
        size = next_size;
    }
    Ok(detail)
}

fn get_session_read(
    db: &Database,
    id: &str,
    options: SessionReadOptions,
    context_only: bool,
) -> Result<Option<SessionDetail>> {
    let summary = get_session_summary(db, id)?;
    let Some(summary) = summary else {
        return Ok(None);
    };

    let mut strict_messages: Option<Vec<UiMessage>> = None;
    let mut history_turns: Vec<HistoryTurn> = Vec::new();
    let (records, compactions, message_start, has_more_before, message_end, has_more_after) =
        if context_only {
            let layout = session_layout(db, id)?;
            let read = transcripts::read_context_with_layout(db.data_dir(), id, &layout)?;
            (
                dedupe_records(read.messages),
                read.compactions,
                None,
                None,
                None,
                None,
            )
        } else if options.strict_history {
            let layout = session_layout(db, id)?;
            let Some(page) = strict_history_read(db, id, &options, &layout)? else {
                return Ok(None);
            };
            // A strict page carries no checkpoint payload: the viewer only needs
            // the rows and anchors, and old compaction bodies are the largest
            // values in a long transcript.
            history_turns = page.turns;
            strict_messages = Some(page.messages);
            (
                Vec::new(),
                Vec::new(),
                Some(page.message_start),
                Some(page.has_more_before),
                Some(page.message_end),
                Some(page.has_more_after),
            )
        } else if options.conversation_limit.is_some_and(|limit| limit > 0) {
            let layout = session_layout_for_read(db, id, !options.folded_tool_details)?;
            let (start, end) = conversation_window(db, id, &layout, &options)?;
            let read = transcripts::read_transcript_page_with_layout(
                db.data_dir(),
                id,
                &layout,
                start,
                Some(end.saturating_sub(start)),
            )?;
            (
                dedupe_records(read.messages),
                read.compactions,
                Some(start as i64),
                Some(start > 0),
                Some(end as i64),
                Some(end < layout.message_count()),
            )
        } else if let Some(raw_limit) = options.message_limit.filter(|limit| *limit > 0) {
            let limit = raw_limit.min(1_000) as usize;
            // Window coordinates are physical transcript lines, so they must be
            // clamped against the file layout rather than against `last_seq`.
            // The index counter is a deduplicated logical count: a retried
            // append leaves two lines with one id, and mixing the two spaces
            // silently dropped the newest messages of a long session.
            let layout = session_layout(db, id)?;
            let total = layout.message_count();
            let before = if let Some(message_id) = options.message_around.as_deref() {
                let Some(position) =
                    transcripts::find_message_position(db.data_dir(), id, &layout, message_id)?
                else {
                    return Ok(None);
                };
                (position + limit / 2 + 1).min(total)
            } else {
                match options.message_before {
                    Some(value) => (value.max(0) as usize).min(total),
                    None => total,
                }
            };
            let mut start = before.saturating_sub(limit);
            let read = transcripts::read_transcript_page_with_layout(
                db.data_dir(),
                id,
                &layout,
                start,
                Some(before.saturating_sub(start)),
            )?;
            let mut messages = read.messages;
            // The page size is a minimum for the first/latest page and for
            // every older page. Extend its start backwards until the first
            // top-level user/system row is present, so one logical turn is
            // never split across two renderer pages. A single long turn may
            // therefore exceed `message_limit`, which is preferable to
            // publishing partial elapsed/step aggregates.
            if options.message_around.is_none() {
                while start > 0 && !page_starts_turn_boundary(&messages) {
                    let prefix_start = start.saturating_sub(limit);
                    let prefix = transcripts::read_transcript_messages_with_layout(
                        db.data_dir(),
                        id,
                        &layout,
                        prefix_start,
                        Some(start.saturating_sub(prefix_start)),
                    )?;
                    if prefix.messages.is_empty() {
                        break;
                    }
                    let mut combined = prefix.messages;
                    combined.extend(messages);
                    messages = combined;
                    start = prefix_start;
                }
            }
            (
                dedupe_records(messages),
                read.compactions,
                Some(start as i64),
                Some(start > 0),
                Some(before as i64),
                Some(before < total),
            )
        } else {
            let read = transcripts::read_transcript_with_compactions(db.data_dir(), id)?;
            (
                dedupe_records(read.messages),
                read.compactions,
                None,
                None,
                None,
                None,
            )
        };
    // Content comes from the transcript file; SQLite only indexes it. A
    // renderer window may additionally request a display cap so a single
    // pasted or tool-produced multi-megabyte message never crosses the UI IPC
    // boundary. The uncapped path remains lossless for model reconstruction.
    // A strict page is already projected under its byte budget.
    let messages: Vec<UiMessage> = match strict_messages {
        Some(messages) => messages,
        None => records
            .into_iter()
            .map(|record| record_to_ui_with_options(record, &options))
            .collect(),
    };
    let parent_call_id = options.message_around.as_deref().and_then(|target| {
        messages
            .iter()
            .find(|message| message.id == target)
            .and_then(|message| message.parent_tool_call_id.as_deref())
    });
    let navigation_parent = match parent_call_id {
        Some(call_id) => {
            transcripts::read_tool_call(db.data_dir(), id, &session_layout(db, id)?, call_id)?
                .map(|record| record_to_ui_with_options(record, &options))
        }
        None => None,
    };
    // Recover an interrupted append/cleanup pair without resurrecting a completed slot.
    let mut progress = compaction_progress::read(db, id)?;
    if progress.as_ref().is_some_and(|progress| {
        compactions.iter().any(|record| {
            record
                .details
                .as_ref()
                .and_then(|d| d.get("presentation"))
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                == Some(progress.id.as_str())
        })
    }) {
        compaction_progress::clear(db, id)?;
        progress = None;
    }
    let detail = SessionDetail {
        compaction_progress: progress,
        summary,
        navigation_parent,
        message_start,
        message_end,
        has_more_after,
        has_more_before,
        messages,
        compaction: compactions.last().cloned(),
        compactions,
        history_turns,
    };
    if options.strict_history && !context_only {
        let budget = options
            .history_byte_budget
            .unwrap_or(STRICT_HISTORY_DEFAULT_BYTE_BUDGET)
            .clamp(
                STRICT_HISTORY_MIN_BYTE_BUDGET,
                STRICT_HISTORY_MAX_BYTE_BUDGET,
            ) as usize;
        return fit_strict_detail(detail, budget).map(Some);
    }
    Ok(Some(detail))
}

/// Create an independent session from the source session's current canonical
/// transcript. Regenerate revisions, turns, artifacts, notifications, scratch
/// data, and live runtime state are intentionally not copied.
pub enum ForkSessionResult {
    Created(Box<SessionDetail>),
    NotFound,
    Busy,
}

/// Whether the session currently owns a running turn.
///
/// A running turn owns its project's instructions, tools, and working
/// directory, so an operation that crosses that boundary (fork, move, or the
/// bulk delete of a project) is refused for as long as the turn lasts.
pub fn session_has_running_turn(db: &Database, id: &str) -> Result<bool> {
    let running: bool = db.conn().query_row(
        "SELECT EXISTS(
            SELECT 1 FROM turns WHERE session_id = ?1 AND status = 'running'
         )",
        params![id],
        |row| row.get(0),
    )?;
    Ok(running)
}

/// Create an independent session from the source transcript, optionally
/// stopping after one message. Message-scoped forks use this to keep later
/// turns out of the child while preserving the same cache/runtime isolation as
/// a full session fork.
#[allow(dead_code)]
pub fn fork_session_through(
    db: &Database,
    source_id: &str,
    title: Option<&str>,
    through_message_id: Option<&str>,
) -> Result<ForkSessionResult> {
    fork_session_through_with_side_ask(db, source_id, title, through_message_id, None)
}

/// Fork with optional host-owned SideAsk provenance. Ordinary branches use
/// `fork_session_through`; the dedicated entry point keeps its public contract
/// stable while letting the RPC persist the hidden-child relation atomically
/// with the new session row.
pub fn fork_session_through_with_side_ask(
    db: &Database,
    source_id: &str,
    title: Option<&str>,
    through_message_id: Option<&str>,
    side_ask_parent: Option<&Value>,
) -> Result<ForkSessionResult> {
    fork_session_through_with_side_ask_options(
        db,
        source_id,
        title,
        through_message_id,
        side_ask_parent,
        None,
    )
}

/// Response options affect only the child UI snapshot, never the durable copy.
/// `message_around`, when supplied, names a source message and is remapped before
/// reading the child. Legacy callers retain the full in-memory response.
pub fn fork_session_through_with_side_ask_options(
    db: &Database,
    source_id: &str,
    title: Option<&str>,
    through_message_id: Option<&str>,
    side_ask_parent: Option<&Value>,
    mut response_options: Option<SessionReadOptions>,
) -> Result<ForkSessionResult> {
    let Some(source) = get_session_summary(db, source_id)? else {
        return Ok(ForkSessionResult::NotFound);
    };
    if session_has_running_turn(db, source_id)? {
        return Ok(ForkSessionResult::Busy);
    }
    let read = transcripts::read_transcript_with_compactions(db.data_dir(), source_id)?;
    let mut source_records = dedupe_records(read.messages);
    if let Some(message_id) = through_message_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let Some(position) = source_records
            .iter()
            .position(|record| record.id == message_id)
        else {
            return Ok(ForkSessionResult::NotFound);
        };
        source_records.truncate(position + 1);
    }
    let (records, message_ids, tool_call_ids) = clone_records_for_fork(source_records);
    if let Some(options) = response_options.as_mut() {
        if let Some(source_message_id) = options.message_around.as_ref() {
            let Some(child_message_id) = message_ids.get(source_message_id) else {
                return Ok(ForkSessionResult::NotFound);
            };
            options.message_around = Some(child_message_id.clone());
        }
    }
    // Each checkpoint is remapped on its own: a message-scoped fork can cut the
    // anchor of a later checkpoint while the earlier ones stay intact.
    let compactions: Vec<CompactionRecord> = read
        .compactions
        .into_iter()
        .filter_map(|record| clone_compaction_for_fork(record, &message_ids, &tool_call_ids))
        .collect();
    let texts = records.iter().map(record_index_text).collect::<Vec<_>>();
    let id = Uuid::new_v4().to_string();
    let now = now_ms();
    let created_at = ms_to_ts(now);
    let requested_title = title.map(str::trim).filter(|value| !value.is_empty());
    let title = requested_title
        .map(|value| value.chars().take(100).collect::<String>())
        .unwrap_or_else(|| format!("{} (branch)", source.title));
    let side_ask_parent_json = side_ask_parent
        .filter(|value| value.is_object())
        .map(serde_json::to_string)
        .transpose()?;

    invalidate_transcript_layout(&id);
    let mut response = None;
    let indexed = (|| -> Result<()> {
        transcripts::write_transcript_with_compactions(
            db.data_dir(),
            &id,
            &created_at,
            &records,
            &compactions,
        )?;
        let tx = db.conn().unchecked_transaction()?;
        let inserted = tx
            .prepare_cached(
                "INSERT INTO sessions (
                    id, title, project_id, provider_id, model_id, mode, thinking_level,
                    permission_mode, fast_mode, source, side_ask_parent_json, pinned, last_seq,
                    created_at, updated_at
                 )
                 SELECT ?1, ?2, project_id, provider_id, model_id, mode, thinking_level,
                        permission_mode, fast_mode, NULL, ?3, 0, ?4, ?5, ?5
                 FROM sessions WHERE id = ?6",
            )?
            .execute(params![
                id,
                title,
                side_ask_parent_json,
                records.len() as i64,
                now,
                source_id
            ])?;
        if inserted == 0 {
            return Err(anyhow!("session not found: {source_id}"));
        }
        if let Some(kind) = crate::plans::kind_for_mode(&source.mode) {
            crate::plans::task_slot::acquire(&tx, &id, kind)?;
        }
        crate::session_experts::copy_for_fork(&tx, source_id, &id)?;
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(&tx, &id, seq as i64, None, record, texts[seq].as_deref())?;
        }
        if let Some(options) = response_options {
            // Read only the requested child page under the same transaction and
            // RPC lock. A read failure rolls back the index and cleans up below.
            response = Some(
                get_session_with_options(db, &id, options)?
                    .ok_or_else(|| anyhow!("fork response not found: {id}"))?,
            );
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = indexed {
        invalidate_transcript_layout(&id);
        transcripts::remove_session_files(db.data_dir(), &id);
        return Err(error);
    }
    if let Some(response) = response {
        return Ok(ForkSessionResult::Created(Box::new(response)));
    }

    let summary = SessionSummary {
        personal_assistant: false,
        id,
        title,
        message_count: records.len() as i64,
        project_path: source.project_path,
        model_id: source.model_id,
        provider_id: source.provider_id,
        mode: source.mode,
        thinking_level: source.thinking_level,
        permission_mode: source.permission_mode,
        side_ask_parent: side_ask_parent.cloned(),
        fast_mode: source.fast_mode,
        updated_at: created_at.clone(),
        created_at,
    };
    let messages = records.into_iter().map(record_to_ui).collect();
    Ok(ForkSessionResult::Created(Box::new(SessionDetail {
        compaction_progress: None,
        summary,
        navigation_parent: None,
        message_start: None,
        message_end: None,
        has_more_after: None,
        has_more_before: None,
        messages,
        compaction: compactions.last().cloned(),
        compactions,
        history_turns: Vec::new(),
    })))
}

/// Backwards-compatible configurator.  Omitting the thinking level preserves
/// the current persisted value.
#[allow(dead_code)]
pub fn configure_session(
    db: &Database,
    id: &str,
    mode: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
) -> Result<Option<SessionSummary>> {
    configure_session_with_thinking(db, id, mode, provider_id, model_id, None, None)
}

#[allow(clippy::too_many_arguments)]
pub fn configure_session_with_thinking(
    db: &Database,
    id: &str,
    mode: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    thinking_level: Option<&str>,
    permission_mode: Option<&str>,
) -> Result<Option<SessionSummary>> {
    configure_session_with_fast_mode(
        db,
        id,
        mode,
        provider_id,
        model_id,
        thinking_level,
        permission_mode,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn configure_session_with_fast_mode(
    db: &Database,
    id: &str,
    mode: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    thinking_level: Option<&str>,
    permission_mode: Option<&str>,
    fast_mode: Option<bool>,
) -> Result<Option<SessionSummary>> {
    if !(is_valid_mode(mode) || mode == "chat") {
        return Err(anyhow!("mode must be plan or agent"));
    }
    let mode = normalize_mode(Some(mode));
    if let Some(level) = thinking_level {
        validate_thinking_level(level)?;
    }
    if let Some(mode) = permission_mode {
        validate_permission_mode(mode)?;
    }
    crate::plans::gate_session_configure(
        db,
        id,
        &mode,
        provider_id,
        model_id,
        thinking_level,
        permission_mode,
        fast_mode,
    )?;
    let tx = db.conn().unchecked_transaction()?;
    let slot = crate::plans::task_slot::read(&tx, id)?;
    if let Some(slot) = &slot {
        let current = session_mode(db, id)?.unwrap_or_default();
        slot.check_mode(&current, &mode)?;
    }
    let changed = tx
        .prepare_cached(
            "UPDATE sessions
             SET mode = ?2, provider_id = COALESCE(?3, provider_id),
                 model_id = COALESCE(?4, model_id),
                 thinking_level = COALESCE(?5, thinking_level),
                 permission_mode = COALESCE(?6, permission_mode), fast_mode = COALESCE(?8, fast_mode), updated_at = ?7
             WHERE id = ?1",
        )?
        .execute(params![
            id,
            mode,
            provider_id,
            model_id,
            thinking_level,
            permission_mode,
            now_ms(),
            fast_mode
        ])?;
    if changed == 0 {
        return Ok(None);
    }
    if slot.is_none() {
        if let Some(kind) = crate::plans::kind_for_mode(&mode) {
            crate::plans::task_slot::acquire(&tx, id, kind)?;
        }
    }
    tx.commit()?;
    get_session_summary(db, id)
}

pub fn delete_session(db: &Database, id: &str) -> Result<bool> {
    let started = std::time::Instant::now();
    let removed = delete_session_records(db, id)?;
    let database_ms = started.elapsed().as_millis() as u64;
    if removed {
        // Here rather than in the RPC handler so every deletion path (UI,
        // failed scheduled-run cleanup) also drops the transcript files.
        cleanup_deleted_session_files(db, id);
    }
    tracing::info!(
        session_id = id,
        database_ms,
        transcript_cleanup_ms = (started.elapsed().as_millis() as u64).saturating_sub(database_ms),
        "session delete storage timing"
    );
    Ok(removed)
}

/// Delete only durable session data inside the caller's transaction. Bulk
/// removal must commit before calling `cleanup_deleted_session_files`.
pub(crate) fn delete_session_records(db: &Database, id: &str) -> Result<bool> {
    let n = db
        .conn()
        .prepare_cached("DELETE FROM sessions WHERE id = ?1")?
        .execute(params![id])?;
    if n > 0 {
        compaction_progress::clear(db, id)?;
    }
    Ok(n > 0)
}

/// Transcript ownership stays here, shared with ordinary session deletion.
/// Unlike scratch data, transcripts have no orphan/age cleanup policy.
pub(crate) fn cleanup_deleted_session_files(db: &Database, id: &str) {
    invalidate_transcript_layout(id);
    transcripts::remove_session_files(db.data_dir(), id);
}

pub fn normalize_session_title(title: &str) -> Result<String> {
    let title = title.trim();
    if title.is_empty() {
        return Err(anyhow!("session title must not be empty"));
    }
    if title.chars().count() > MAX_SESSION_TITLE_CHARS {
        return Err(anyhow!(
            "session title must be at most {MAX_SESSION_TITLE_CHARS} characters"
        ));
    }
    Ok(title.to_string())
}

pub fn rename_session(db: &Database, id: &str, title: &str) -> Result<bool> {
    let title = normalize_session_title(title)?;
    let n = db
        .conn()
        .prepare_cached("UPDATE sessions SET title = ?1, title_source = 'manual' WHERE id = ?2")?
        .execute(params![title, id])?;
    Ok(n > 0)
}

/// Outcome of moving a session to a different project.
pub enum MoveSessionProjectResult {
    Moved(Box<SessionSummary>),
    NotFound,
    Busy,
}

/// Move an idle session to another project.
///
/// Only the session's project association and `updated_at` change: transcript,
/// revisions, artifacts, notifications, scratch data, and runtime state belong
/// to the session rather than the project and stay untouched. A session with a
/// running turn is rejected so a live agent never switches instruction roots
/// mid-turn.
pub fn move_session_project(
    db: &Database,
    id: &str,
    project_path: &str,
) -> Result<MoveSessionProjectResult> {
    if get_session(db, id)?.is_none() {
        return Ok(MoveSessionProjectResult::NotFound);
    }
    if session_has_running_turn(db, id)? {
        return Ok(MoveSessionProjectResult::Busy);
    }
    let project_id = db.ensure_project(project_path, false)?;
    db.conn()
        .prepare_cached("UPDATE sessions SET project_id = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![project_id, now_ms(), id])?;
    let Some(moved) = get_session(db, id)? else {
        return Ok(MoveSessionProjectResult::NotFound);
    };
    Ok(MoveSessionProjectResult::Moved(Box::new(moved.summary)))
}

/// Per-message records plus their extracted index text, in input order.
fn records_and_texts(messages: &[UiMessage]) -> (Vec<MessageRecord>, Vec<Option<String>>) {
    let mut records = Vec::with_capacity(messages.len());
    let mut texts = Vec::with_capacity(messages.len());
    for message in messages {
        let (record, text) = ui_to_record(message);
        records.push(record);
        texts.push(text);
    }
    (records, texts)
}

pub fn append_message(
    db: &Database,
    session_id: &str,
    message: &UiMessage,
    turn_id: Option<&str>,
) -> Result<()> {
    append_message_with_receipt(db, session_id, message, turn_id).map(|_| ())
}

/// Return the canonical user message ID only after a new transcript and index write.
pub fn append_message_with_receipt(
    db: &Database,
    session_id: &str,
    message: &UiMessage,
    turn_id: Option<&str>,
) -> Result<Option<String>> {
    let message = crate::session_collaboration::prepare_append(db, session_id, message, turn_id)?;
    let session_created = ensure_session_for_append(db, session_id)?;
    let (mut record, text) = ui_to_record(&message);
    // Electron may replay an outbox entry after a host restart. Message ids
    // are globally unique, so an existing row in this session is already the
    // durable result. Provider toolCallIds are not globally unique: a collision
    // with another session is remapped before any transcript write (D444).
    // A steering input reserves its preceding streaming assistant's position;
    // a terminal assistant snapshot replaces that provisional row. A Task
    // receipt also accepts its background delegate's terminal result.
    if message_indexed(db, session_id, &record.id)? {
        if message.role == "assistant"
            && message.status.as_deref() != Some("streaming")
            && streaming_assistant_indexed(db, session_id, &record.id)?
        {
            if !replace_reply(db, session_id, &record)? {
                return Err(anyhow!(
                    "streaming assistant is missing from its transcript"
                ));
            }
            db.conn().execute(
                "UPDATE messages SET text = ?3, is_error = ?4, title_visible = ?5
                 WHERE session_id = ?1 AND id = ?2",
                params![
                    session_id,
                    record.id,
                    text,
                    record.is_error,
                    titles::visible_text(&record)
                ],
            )?;
        } else {
            task_snapshot::refresh(db, session_id, &message, &record.id)?;
            return Ok(None);
        }
    } else {
        if let Some(owner) = message_owner(db, &record.id)? {
            if owner != session_id {
                let original_id = record.id.clone();
                record.id = namespaced_message_id(session_id, &record.id);
                if message_indexed(db, session_id, &record.id)? {
                    task_snapshot::refresh(db, session_id, &message, &record.id)?;
                    return Ok(None);
                }
                // Old hosts wrote JSONL then failed UNIQUE. Replaying that
                // leftover must not append a second remapped line (D444).
                if transcript_contains_id(db, session_id, &original_id)? {
                    return Ok(None);
                }
            } else {
                return Ok(None);
            }
        }
        append_record(
            db,
            session_id,
            &session_created,
            &record,
            text.as_deref(),
            turn_id,
        )?;
        if record.role == "user" {
            return Ok(Some(record.id));
        }
    }
    if message.role == "assistant" && message.status.as_deref() == Some("streaming") {
        // Even an empty reservation needs a checkpoint so a crash can settle
        // it as aborted. Later stream checkpoints replace this snapshot.
        let existing = transcripts::read_inflight(db.data_dir(), session_id)?;
        if existing.as_ref().is_none_or(|checkpoint| {
            ts_to_ms(&checkpoint.message.created_at) < ts_to_ms(&record.created_at)
        }) {
            transcripts::write_inflight(
                db.data_dir(),
                session_id,
                &transcripts::InflightRecord {
                    schema: transcripts::INFLIGHT_SCHEMA,
                    session_id: session_id.to_string(),
                    turn_id: turn_id.map(str::to_string),
                    saved_at: ms_to_ts(now_ms()),
                    message: record,
                },
            )?;
        }
        return Ok(None);
    }
    // The final assistant row supersedes any checkpoint of the same message
    // (D299). A checkpoint for a different id belongs to a newer fragment and
    // stays until its own final row or the turn end settles it.
    if record.role == "assistant" {
        if let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? {
            if inflight.message.id == record.id {
                transcripts::remove_inflight(db.data_dir(), session_id)?;
            }
        }
    }
    Ok(None)
}

/// Whether the session's index already carries `message_id`.
fn message_indexed(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    let existing: Option<i64> = db
        .conn()
        .query_row(
            "SELECT mid FROM messages WHERE id = ?1 AND session_id = ?2",
            params![message_id, session_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(existing.is_some())
}

/// Session that currently owns this globally unique message id, if any.
fn message_owner(db: &Database, message_id: &str) -> Result<Option<String>> {
    let owner: Option<String> = db
        .conn()
        .query_row(
            "SELECT session_id FROM messages WHERE id = ?1",
            params![message_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(owner)
}

fn namespaced_message_id(session_id: &str, message_id: &str) -> String {
    format!("{session_id}:{message_id}")
}

fn transcript_contains_id(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    Ok(transcripts::read_transcript(db.data_dir(), session_id)?
        .iter()
        .any(|record| record.id == message_id))
}

fn streaming_assistant_indexed(db: &Database, session_id: &str, message_id: &str) -> Result<bool> {
    let layout = session_layout(db, session_id)?;
    let Some(position) =
        transcripts::find_message_position(db.data_dir(), session_id, &layout, message_id)?
    else {
        return Ok(false);
    };
    let Some(mut reader) = transcripts::MessageLineReader::open(db.data_dir(), session_id)? else {
        return Ok(false);
    };
    Ok(reader.message_at(&layout, position)?.is_some_and(|record| {
        record.id == message_id
            && record.role == "assistant"
            && record
                .meta
                .as_ref()
                .and_then(|meta| meta.get("status"))
                .and_then(Value::as_str)
                == Some("streaming")
    }))
}

fn replace_reply(db: &Database, session_id: &str, record: &MessageRecord) -> Result<bool> {
    let mut layout = cached_session_layout(session_id);
    if transcripts::replace_indexed_reply(db.data_dir(), session_id, &mut layout, record)? {
        store_transcript_layout(session_id, layout);
        return Ok(true);
    }
    invalidate_transcript_layout(session_id);
    transcripts::update_message(db.data_dir(), session_id, record)
}

/// Append one canonical record: transcript line first, then the index row.
fn append_record(
    db: &Database,
    session_id: &str,
    session_created: &str,
    record: &MessageRecord,
    text: Option<&str>,
    turn_id: Option<&str>,
) -> Result<()> {
    // File first: the transcript is the source of truth. A crash before the
    // index commit costs one derived row (self-healed by the next rewrite),
    // never message content.
    transcripts::append_message(db.data_dir(), session_id, session_created, record)?;
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let now = now_ms();
    let seq: Option<i64> = tx
        .prepare_cached(
            "UPDATE sessions SET last_seq = last_seq + 1, updated_at = ?2
             WHERE id = ?1 RETURNING last_seq",
        )?
        .query_row(params![session_id, now], |r| r.get(0))
        .optional()?;
    let Some(seq) = seq else {
        return Err(anyhow!("session not found: {session_id}"));
    };
    insert_index_row(&tx, session_id, seq - 1, turn_id, record, text)?;
    tx.commit()?;
    Ok(())
}

/// Checkpoint the assistant message currently streaming for `session_id`
/// (D299). The checkpoint is a single atomically replaced file beside the
/// transcript, never a transcript line, so a long reply does not bloat the
/// file with one copy per checkpoint. An empty message is not worth keeping;
/// a message whose final row already landed must not be resurrected by a
/// checkpoint that was still in flight when the row was appended.
pub fn save_inflight_message(
    db: &Database,
    session_id: &str,
    turn_id: Option<&str>,
    message: &UiMessage,
) -> Result<bool> {
    session_created_at(db, session_id)?;
    if message.role != "assistant" {
        return Err(anyhow!("in-flight checkpoint must be an assistant message"));
    }
    let has_text = !message.content.trim().is_empty()
        || message
            .thinking
            .as_deref()
            .is_some_and(|thinking| !thinking.trim().is_empty());
    if !has_text {
        return Ok(false);
    }
    if message_indexed(db, session_id, &message.id)?
        && !streaming_assistant_indexed(db, session_id, &message.id)?
    {
        transcripts::remove_inflight(db.data_dir(), session_id)?;
        return Ok(false);
    }
    let (record, _) = ui_to_record(message);
    transcripts::write_inflight(
        db.data_dir(),
        session_id,
        &transcripts::InflightRecord {
            schema: transcripts::INFLIGHT_SCHEMA,
            session_id: session_id.to_string(),
            turn_id: turn_id.map(str::to_string),
            saved_at: ms_to_ts(now_ms()),
            message: record,
        },
    )?;
    Ok(true)
}

/// Settle the session's in-flight checkpoint once its turn can no longer
/// finish on its own (D299, D327). The checkpoint is removed when the final
/// row already landed; otherwise it is promoted into the transcript. A
/// completed turn whose outbox append never arrived is promoted as
/// `complete`; every other leftover is `aborted`. Returns the promoted
/// message so the caller can echo it to the renderer.
pub fn recover_inflight_message(
    db: &Database,
    session_id: &str,
    include_completed: bool,
) -> Result<Option<UiMessage>> {
    let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? else {
        return Ok(None);
    };
    let session_created = match session_created_at(db, session_id) {
        Ok(created) => created,
        // The session is gone; its checkpoint was an orphan.
        Err(_) => {
            transcripts::remove_inflight(db.data_dir(), session_id)?;
            return Ok(None);
        }
    };
    let indexed = message_indexed(db, session_id, &inflight.message.id)?;
    if indexed && !streaming_assistant_indexed(db, session_id, &inflight.message.id)? {
        transcripts::remove_inflight(db.data_dir(), session_id)?;
        return Ok(None);
    }
    // A leftover checkpoint whose final row never landed is the durable
    // reply. Boot skips `completed` turns so the outbox can still append the
    // finished row first (D327). A later pass with `include_completed`
    // promotes whatever the outbox did not land as `complete`. Mid-stream
    // loss and sidecar-loss recovery stay aborted.
    let turn_status: Option<String> = match inflight.turn_id.as_deref() {
        Some(turn_id) => db
            .conn()
            .prepare_cached("SELECT status FROM turns WHERE id = ?1")?
            .query_row(params![turn_id], |r| r.get(0))
            .optional()?,
        None => None,
    };
    let completed = turn_status.as_deref() == Some("completed");
    if completed && !include_completed {
        return Ok(None);
    }
    transcripts::remove_inflight(db.data_dir(), session_id)?;
    let promoted_status = if completed { "complete" } else { "aborted" };
    let mut record = inflight.message;
    let mut meta = match record.meta.take() {
        Some(Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    meta.insert("status".into(), json!(promoted_status));
    record.meta = Some(Value::Object(meta));
    let text = record_index_text(&record);
    if indexed {
        append_message(
            db,
            session_id,
            &record_to_ui(record.clone()),
            inflight.turn_id.as_deref(),
        )?;
    } else {
        append_record(
            db,
            session_id,
            &session_created,
            &record,
            text.as_deref(),
            inflight.turn_id.as_deref(),
        )?;
    }
    Ok(Some(record_to_ui(record)))
}

/// Boot sweep companion to `Database::boot_maintenance` (D299, D327): every
/// checkpoint left behind by a quit or crash is promoted or discarded before
/// the first client request can read its session. A leftover whose turn
/// already completed is promoted as `complete`.
pub fn recover_inflight_messages(
    db: &Database,
    include_completed: bool,
) -> Result<Vec<(String, UiMessage)>> {
    let mut recovered = Vec::new();
    for session_id in transcripts::list_inflight_sessions(db.data_dir())? {
        match recover_inflight_message(db, &session_id, include_completed) {
            Ok(Some(message)) => recovered.push((session_id, message)),
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%session_id, %error, "in-flight reply recovery failed");
            }
        }
    }
    Ok(recovered)
}

pub fn append_compaction(
    db: &Database,
    session_id: &str,
    compaction: &CompactionRecord,
) -> Result<()> {
    if compaction.id.trim().is_empty()
        || compaction.summary.trim().is_empty()
        || compaction.through_message_id.trim().is_empty()
        || compaction.tokens_before < 0
    {
        return Err(anyhow!("invalid compaction record"));
    }
    let session_created = session_created_at(db, session_id)?;
    transcripts::append_compaction(db.data_dir(), session_id, &session_created, compaction)?;
    compaction_progress::complete(db, session_id, compaction.details.as_ref())?;
    db.finalize_profile_document_compaction(session_id, compaction);
    Ok(())
}

fn compaction_valid_for_records(compaction: &CompactionRecord, records: &[MessageRecord]) -> bool {
    let Some(through_index) = records
        .iter()
        .position(|record| record.id == compaction.through_message_id)
    else {
        return false;
    };
    compaction.first_kept_message_id.as_ref().is_none_or(|id| {
        records
            .iter()
            .position(|record| &record.id == id)
            .is_some_and(|index| index <= through_index)
    })
}

/// Withdraw only the settled latest human round; durable effects are untouched.
pub fn withdraw_assistant_round(db: &Database, session_id: &str, expected: &str) -> Result<()> {
    if !crate::assistant_identity::is_assistant(db, session_id)?
        || session_has_running_turn(db, session_id)?
    {
        return Err(anyhow!(
            "Only an idle assistant conversation can be withdrawn"
        ));
    }
    let detail = get_session(db, session_id)?.ok_or_else(|| anyhow!("session not found"))?;
    let index = detail
        .messages
        .iter()
        .rposition(|m| m.role == "user")
        .ok_or_else(|| anyhow!("no user round"))?;
    if expected.trim().is_empty()
        || detail.messages[index].id != expected
        || detail.messages[index]
            .attachments
            .as_ref()
            .is_some_and(|attachments| !attachments.is_empty())
        || detail.messages[index..]
            .iter()
            .any(|m| m.session_message.is_some())
    {
        return Err(anyhow!(
            "Latest round changed or contains attachments or collaboration messages"
        ));
    }
    replace_messages(db, session_id, &detail.messages[..index])
}

/// Delete by durable identity under the RPC lock, without a transcript-sized
/// request or a transcript-sized rewrite. A human message owns the following
/// non-user messages in its round.
///
/// The previous implementation materialized the whole history, re-serialized it
/// and rebuilt every index row, which is quadratic work for one message on a
/// multi-hundred-megabyte transcript. Here the file is rewritten as a byte-range
/// copy: only the deleted lines leave it, surviving payloads are never parsed or
/// normalized, the checkpoint chain keeps every anchor that still exists, and
/// only the deleted ids leave the SQL index. Because surviving bytes are copied
/// verbatim, collaboration provenance cannot be stripped or forged by this path
/// (a whole-array replace has to check exactly that), and the delivery ledger of
/// a received row is never touched.
pub fn delete_message(db: &Database, session_id: &str, message_id: &str) -> Result<usize> {
    if session_has_running_turn(db, session_id)? {
        return Err(anyhow!(
            "CONFLICT: cannot delete messages in a running session"
        ));
    }
    if !session_exists(db, session_id)? {
        return Err(anyhow!("NOT_FOUND: session not found"));
    }
    let layout = session_layout(db, session_id)?;
    // Interrupted append retries can leave duplicate physical ids. Preserve the
    // canonical reader's keep-last semantics on this uncommon repair path.
    if !layout.has_unique_complete_positions() {
        let mut messages = get_session(db, session_id)?
            .context("session disappeared")?
            .messages;
        let start = messages
            .iter()
            .position(|message| message.id == message_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: message is not in this session"))?;
        let mut end = start + 1;
        if messages[start].role == "user" {
            while end < messages.len() && messages[end].role != "user" {
                end += 1;
            }
        }
        let removed: Vec<_> = messages[start..end]
            .iter()
            .map(|message| transcripts::MessageIdentity {
                id: message.id.clone(),
                role: message.role.clone(),
            })
            .collect();
        let inflight = prepare_deleted_inflight(db, session_id, &removed)?;
        let backup = transcripts::TranscriptBackup::capture(db.data_dir(), session_id, None)?;
        messages.drain(start..end);
        invalidate_transcript_layout(session_id);
        if let Err(error) = replace_messages(db, session_id, &messages) {
            backup
                .rollback()
                .context("restore transcript after failed canonical deletion")?;
            return Err(error);
        }
        backup.commit();
        if let Some(inflight) = inflight {
            inflight.commit();
        }
        return Ok(removed.len());
    }
    let start = transcripts::find_message_position(db.data_dir(), session_id, &layout, message_id)?
        .ok_or_else(|| anyhow!("NOT_FOUND: message is not in this session"))?;
    let (end, removed) = transcripts::removal_scope(db.data_dir(), session_id, &layout, start)?;
    let inflight = prepare_deleted_inflight(db, session_id, &removed)?;
    // Keep stale coordinates out of the cache if any file/SQL step fails.
    invalidate_transcript_layout(session_id);
    let rewrite =
        transcripts::remove_message_range(db.data_dir(), session_id, &layout, start, end)?;
    if let Err(error) = drop_message_index_rows(db, session_id, &removed) {
        rewrite
            .backup
            .rollback()
            .context("restore transcript after failed deletion")?;
        return Err(error);
    }
    tracing::debug!(%session_id, messages = removed.len(), dropped_compactions = rewrite.dropped_compactions,
        "deleted a message round from its transcript");
    store_transcript_layout(session_id, rewrite.layout);
    rewrite.backup.commit();
    if let Some(inflight) = inflight {
        inflight.commit();
    }
    Ok(removed.len())
}

fn prepare_deleted_inflight(
    db: &Database,
    session_id: &str,
    removed: &[transcripts::MessageIdentity],
) -> Result<Option<transcripts::TranscriptBackup>> {
    let checkpoint = transcripts::read_inflight(db.data_dir(), session_id)?;
    if checkpoint.is_some_and(|checkpoint| {
        removed
            .iter()
            .any(|message| message.id == checkpoint.message.id)
    }) {
        let backup = transcripts::TranscriptBackup::capture_inflight(db.data_dir(), session_id)?;
        transcripts::remove_inflight(db.data_dir(), session_id)?;
        Ok(Some(backup))
    } else {
        Ok(None)
    }
}

/// Remove exactly the index rows of the deleted messages and close the gap they
/// leave in the per-session `seq` order.
///
/// A rewrite used to delete and re-insert every row of the session, which
/// re-populated the whole full-text index under the RPC lock. Surviving rows keep
/// their owning `turn_id` and search text because they are never touched.
fn drop_message_index_rows(
    db: &Database,
    session_id: &str,
    removed: &[transcripts::MessageIdentity],
) -> Result<()> {
    let clear_progress = compaction_progress::read(db, session_id)?.is_some_and(|progress| {
        removed
            .iter()
            .any(|message| message.id == progress.through_message_id)
    });
    let conn = db.conn();
    let tx = conn.unchecked_transaction()?;
    let mut seqs = Vec::with_capacity(removed.len());
    let mut seen = std::collections::HashSet::new();
    for identity in removed {
        if !seen.insert(identity.id.as_str()) {
            continue;
        }
        let seq: Option<i64> = tx
            .prepare_cached("SELECT seq FROM messages WHERE session_id = ?1 AND id = ?2")?
            .query_row(params![session_id, identity.id], |row| row.get(0))
            .optional()?;
        let Some(seq) = seq else { continue };
        tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1 AND id = ?2")?
            .execute(params![session_id, identity.id])?;
        seqs.push(seq);
    }
    if let (Some(min), Some(max)) = (seqs.iter().copied().min(), seqs.iter().copied().max()) {
        let count = seqs.len() as i64;
        // Only a contiguous run can be closed by shifting its tail into the freed
        // slots, and the two phases keep UNIQUE(session_id, seq) satisfied while
        // the values move down. A stale index that cannot be closed this way keeps
        // its gaps: order and uniqueness still hold.
        if max - min + 1 == count {
            tx.prepare_cached(
                "UPDATE messages SET seq = -(seq + 1) WHERE session_id = ?1 AND seq > ?2",
            )?
            .execute(params![session_id, max])?;
            tx.prepare_cached(
                "UPDATE messages SET seq = -seq - 1 - ?3 WHERE session_id = ?1 AND seq <= ?2",
            )?
            .execute(params![session_id, -(max + 2), count])?;
        }
    }
    tx.prepare_cached(
        "UPDATE sessions SET last_seq = (SELECT COALESCE(MAX(seq) + 1, 0) FROM messages
         WHERE session_id = ?1), updated_at = ?2 WHERE id = ?1",
    )?
    .execute(params![session_id, now_ms()])?;
    if clear_progress {
        tx.execute(
            "DELETE FROM kv WHERE ns = 'session.compaction-progress.v1' AND key = ?1",
            params![session_id],
        )?;
    }
    tx.commit()?;
    crate::session_artifacts::prune_after_rewrite(db, session_id);
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SmartStopRequest {
    pub target_user_id: String,
    pub expected_tail_ids: Vec<String>,
}

/// Undo only the exact, still-unanswered suffix observed by Stop. Unlike
/// regenerate, this never aborts a turn or archives a revision. Called under
/// the RPC state lock so validation and replacement cannot race an append.
pub fn smart_stop(db: &Database, session_id: &str, request: &SmartStopRequest) -> Result<()> {
    let valid_id = |id: &str| !id.trim().is_empty() && id.len() <= 256;
    let ids = &request.expected_tail_ids;
    if !valid_id(session_id)
        || !valid_id(&request.target_user_id)
        || ids.is_empty()
        || ids.len() > 1024
        || ids.iter().any(|id| !valid_id(id))
        || ids.first() != Some(&request.target_user_id)
        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
    {
        return Err(anyhow!(
            "CONFLICT: invalid or oversized smart-stop boundary"
        ));
    }
    if session_has_running_turn(db, session_id)? {
        return Err(anyhow!(
            "CONFLICT: cannot undo a prompt in a running session"
        ));
    }
    let detail =
        get_session(db, session_id)?.ok_or_else(|| anyhow!("CONFLICT: session not found"))?;
    let messages = detail.messages;
    let index = messages
        .iter()
        .position(|message| message.id == request.target_user_id)
        .ok_or_else(|| anyhow!("CONFLICT: smart-stop target not found"))?;
    let tail = &messages[index..];
    if tail.len() != ids.len()
        || tail.iter().zip(ids).any(|(message, id)| &message.id != id)
        || tail[0].role != "user"
        || tail
            .iter()
            .any(|message| message.steering == Some(true) || message.session_message.is_some())
        || tail[1..].iter().any(|message| {
            message.role != "assistant"
                || !message.content.trim().is_empty()
                || message
                    .thinking
                    .as_deref()
                    .is_some_and(|text| !text.trim().is_empty())
        })
    {
        return Err(anyhow!(
            "CONFLICT: smart-stop tail changed or response already started"
        ));
    }
    replace_messages(db, session_id, &messages[..index])?;
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(())
}
pub fn replace_messages(db: &Database, session_id: &str, messages: &[UiMessage]) -> Result<()> {
    rewrite_messages(db, session_id, messages, true)
}

/// A plugin supplies a whole new text history. Even a reused anchor id does
/// not establish that the compacted prefix still describes that history.
pub(crate) fn replace_plugin_history(
    db: &Database,
    session_id: &str,
    messages: &[UiMessage],
) -> Result<()> {
    rewrite_messages(db, session_id, messages, false)
}

fn rewrite_messages(
    db: &Database,
    session_id: &str,
    messages: &[UiMessage],
    retain_checkpoints: bool,
) -> Result<()> {
    let session_created = session_created_at(db, session_id)?;
    crate::session_collaboration::validate_replacement(db, session_id, messages)?;
    let (records, texts) = records_and_texts(messages);
    let compactions: Vec<CompactionRecord> = if retain_checkpoints {
        transcripts::read_compactions(db.data_dir(), session_id)?
            .into_iter()
            .filter(|record| compaction_valid_for_records(record, &records))
            .collect()
    } else {
        Vec::new()
    };
    invalidate_transcript_layout(session_id);
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        session_id,
        &session_created,
        &records,
        &compactions,
    )?;
    let conn = db.conn();
    // A rewrite reseats every index row, so the turn each surviving message was
    // produced in has to be carried across it. Dropping it here cost the whole
    // session its turn/token attribution on any regenerate.
    let mut owning_turns: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT id, turn_id FROM messages
             WHERE session_id = ?1 AND turn_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, turn_id) = row?;
            owning_turns.insert(id, turn_id);
        }
    }
    let tx = conn.unchecked_transaction()?;
    if !retain_checkpoints
        || compaction_progress::read(db, session_id)?
            .is_some_and(|p| !records.iter().any(|r| r.id == p.through_message_id))
    {
        compaction_progress::clear(db, session_id)?;
    }
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
        .execute(params![session_id])?;
    for (seq, record) in records.iter().enumerate() {
        insert_index_row(
            &tx,
            session_id,
            seq as i64,
            owning_turns.get(&record.id).map(String::as_str),
            record,
            texts[seq].as_deref(),
        )?;
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![records.len() as i64, now_ms(), session_id])?;
    tx.commit()?;
    crate::session_artifacts::prune_after_rewrite(db, session_id);
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateRevisionMeta {
    pub root_user_id: String,
    pub revision_count: i64,
    pub active_revision: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateFromResult {
    pub ok: bool,
    pub kept_count: i64,
    pub discarded_count: i64,
    pub aborted_turn_id: Option<String>,
    pub revision: Option<TruncateRevisionMeta>,
}

/// Cut the live transcript at a named message (or a count) under the RPC lock.
///
/// Regenerating from Electron used to ship the kept prefix back through
/// `session.replaceMessages`. That JSON-RPC line is one NDJSON record, so an
/// 80 MB transcript both exceeds the 64 MiB stdin cap and races the 130 s
/// client deadline. This call reads, archives the discarded tail, and rewrites
/// the prefix inside host-core. No transcript snapshot crosses the process
/// boundary.
pub fn truncate_from(
    db: &Database,
    session_id: &str,
    from_message_id: Option<&str>,
    truncate_before: Option<i64>,
) -> Result<TruncateFromResult> {
    let Some(detail) = get_session(db, session_id)? else {
        return Err(anyhow!("NOT_FOUND: session not found"));
    };
    let messages = detail.messages;
    let cut = match from_message_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(message_id) => messages
            .iter()
            .position(|message| message.id == message_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: truncateFromMessageId is not in this session"))?,
        None => match truncate_before {
            Some(count) if count >= 0 => (count as usize).min(messages.len()),
            Some(_) => {
                return Err(anyhow!(
                    "INVALID_PARAMS: truncateBefore must be non-negative"
                ));
            }
            None => {
                return Err(anyhow!(
                    "INVALID_PARAMS: fromMessageId or truncateBefore required"
                ));
            }
        },
    };
    let discarded = &messages[cut..];
    // Edit-resend archives the original receipt and starts a fresh human turn;
    // it never changes the delivery's content, origin, status or callback.
    let kept = &messages[..cut];

    let aborted_turn_id = abort_running_turn(db, session_id)?;
    let revision = archive_discarded_regenerate_branch(db, session_id, discarded)?;
    replace_messages(db, session_id, kept)?;
    let _ = transcripts::remove_inflight(db.data_dir(), session_id);
    Ok(TruncateFromResult {
        ok: true,
        kept_count: kept.len() as i64,
        discarded_count: discarded.len() as i64,
        aborted_turn_id,
        revision,
    })
}

fn abort_running_turn(db: &Database, session_id: &str) -> Result<Option<String>> {
    let turn_id: Option<String> = db
        .conn()
        .query_row(
            "SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'",
            params![session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(turn_id) = turn_id else {
        return Ok(None);
    };
    end_turn_settling(
        db,
        &turn_id,
        "aborted",
        Some("TURN_ABORTED"),
        None,
        false,
        false,
    )?;
    Ok(Some(turn_id))
}

/// Archive the discarded regenerate tail the way Electron main used to, but
/// without copying the branch across the JSON-RPC pipe.
fn archive_discarded_regenerate_branch(
    db: &Database,
    session_id: &str,
    discarded: &[UiMessage],
) -> Result<Option<TruncateRevisionMeta>> {
    let Some(root_user) = discarded
        .iter()
        .find(|message| message.role == "user" && !message.id.trim().is_empty())
    else {
        return Ok(None);
    };
    if discarded.is_empty() {
        return Ok(None);
    }
    let stable_root = root_user
        .revision_root_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(root_user.id.as_str())
        .to_string();
    let existing = list_message_revisions(db, session_id, &stable_root)?;
    let stamped = root_user.active_revision.unwrap_or(0);
    let target = if stamped > 0 {
        existing
            .iter()
            .find(|revision| revision.revision_index == stamped)
    } else {
        existing.iter().find(|revision| revision.is_active)
    };
    if let Some(target) = target {
        refresh_message_revision(
            db,
            session_id,
            &stable_root,
            target.revision_index,
            discarded,
        )?;
    } else {
        save_message_revision(db, session_id, &stable_root, discarded, false)?;
    }
    let count = list_message_revisions(db, session_id, &stable_root)?.len() as i64;
    Ok(Some(TruncateRevisionMeta {
        root_user_id: stable_root,
        revision_count: count + 1,
        active_revision: count + 1,
    }))
}

/// Persist the rollback state on the tool message that owns a review snapshot.
/// The tool result remains the message-local source of truth after restart.
pub fn update_tool_review_state(
    db: &Database,
    session_id: &str,
    message_id: &str,
    snapshot_id: &str,
    state: &str,
) -> Result<bool> {
    let Some(detail) = get_session(db, session_id)? else {
        return Ok(false);
    };
    let mut messages = detail.messages;
    let mut changed = false;
    for message in &mut messages {
        if message.id != message_id || message.role != "tool" {
            continue;
        }
        let Some(tool_result) = message.tool_result.as_mut().and_then(Value::as_object_mut) else {
            continue;
        };
        let Some(details) = tool_result
            .get_mut("details")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        let Some(review) = details.get_mut("review").and_then(Value::as_object_mut) else {
            continue;
        };
        if review.get("snapshotId").and_then(Value::as_str) != Some(snapshot_id) {
            continue;
        }
        review.insert("state".into(), Value::String(state.to_string()));
        changed = true;
        break;
    }
    if changed {
        replace_messages(db, session_id, &messages)?;
    }
    Ok(changed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageRevisionSummary {
    pub revision_index: i64,
    pub is_active: bool,
    pub created_at: String,
    pub message_count: i64,
}

/// Persist a discarded (or current) regenerate branch for a user root turn.
/// The branch payload goes to the append-only revisions file; SQLite keeps
/// the index row (identity, ordering, active flag, count).
pub fn save_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    messages: &[UiMessage],
    make_active: bool,
) -> Result<MessageRevisionSummary> {
    if root_user_id.trim().is_empty() {
        return Err(anyhow!("rootUserId required"));
    }
    if messages.is_empty() {
        return Err(anyhow!("messages required"));
    }
    let conn = db.conn();
    let next_index: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(revision_index), 0) + 1
             FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2",
            params![session_id, root_user_id],
            |row| row.get(0),
        )
        .unwrap_or(1);
    let created = now_ms();
    let (records, _) = records_and_texts(messages);
    let turns = owning_turns_for(db, session_id, messages)?;
    transcripts::append_revision(
        db.data_dir(),
        session_id,
        &RevisionRecord {
            root_user_id: root_user_id.to_string(),
            revision_index: next_index,
            created_at: ms_to_ts(created),
            messages: records,
            turns,
        },
    )?;
    let tx = conn.unchecked_transaction()?;
    if make_active {
        tx.prepare_cached(
            "UPDATE message_revisions
             SET is_active = 0
             WHERE session_id = ?1 AND root_user_id = ?2",
        )?
        .execute(params![session_id, root_user_id])?;
    }
    let id = Uuid::new_v4().to_string();
    tx.prepare_cached(
        "INSERT INTO message_revisions (
            id, session_id, root_user_id, revision_index, is_active, message_count, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?
    .execute(params![
        id,
        session_id,
        root_user_id,
        next_index,
        if make_active { 1 } else { 0 },
        messages.len() as i64,
        created
    ])?;
    tx.commit()?;
    Ok(MessageRevisionSummary {
        revision_index: next_index,
        is_active: make_active,
        created_at: ms_to_ts(created),
        message_count: messages.len() as i64,
    })
}

/// Owning turn per message id, for the messages of one branch. The turn is
/// index-row state, so an archived branch carries it explicitly.
fn owning_turns_for(
    db: &Database,
    session_id: &str,
    messages: &[UiMessage],
) -> Result<HashMap<String, String>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT id, turn_id FROM messages
         WHERE session_id = ?1 AND turn_id IS NOT NULL",
    )?;
    let rows = stmt.query_map(params![session_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut all: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (id, turn_id) = row?;
        all.insert(id, turn_id);
    }
    Ok(messages
        .iter()
        .filter_map(|message| {
            all.remove(&message.id)
                .map(|turn_id| (message.id.clone(), turn_id))
        })
        .collect())
}

/// Re-archive an existing revision with the branch as it stands now.
///
/// A branch keeps growing after its first archive: every later prompt appends
/// to it, and error-ended turns never reach the agent_end archive at all. The
/// refreshed payload replaces older snapshots for this revision key so the
/// revisions file remains proportional to retained branches instead of every
/// intermediate size of the active branch. The DB stamp is untouched.
pub fn refresh_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    messages: &[UiMessage],
) -> Result<MessageRevisionSummary> {
    if messages.is_empty() {
        return Err(anyhow!("messages required"));
    }
    let conn = db.conn();
    let (is_active, created): (i64, i64) = conn
        .query_row(
            "SELECT is_active, created_at FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
            params![session_id, root_user_id, revision_index],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("revision not found"))?;
    let (records, _) = records_and_texts(messages);
    let turns = owning_turns_for(db, session_id, messages)?;
    transcripts::replace_revision(
        db.data_dir(),
        session_id,
        &RevisionRecord {
            root_user_id: root_user_id.to_string(),
            revision_index,
            created_at: ms_to_ts(created),
            messages: records,
            turns,
        },
    )?;
    conn.prepare_cached(
        "UPDATE message_revisions SET message_count = ?4
         WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
    )?
    .execute(params![
        session_id,
        root_user_id,
        revision_index,
        messages.len() as i64
    ])?;
    Ok(MessageRevisionSummary {
        revision_index,
        is_active: is_active != 0,
        created_at: ms_to_ts(created),
        message_count: messages.len() as i64,
    })
}

/// Where a revision family starts in the live transcript: the root itself, or
/// (after a regenerate gave the live prompt a new id) the first user message
/// stamped with that family key.
fn live_branch_start(messages: &[UiMessage], root_user_id: &str) -> Option<usize> {
    messages
        .iter()
        .position(|message| message.id == root_user_id)
        .or_else(|| {
            messages.iter().position(|message| {
                message.role == "user" && message.revision_root_id.as_deref() == Some(root_user_id)
            })
        })
}

/// Write the live branch of `root_user_id` back over the revision it belongs to
/// before a switch replaces it. Anything appended since the last archive
/// (later prompts, error-ended turns that never hit agent_end) would otherwise
/// vanish the moment the user pages away and back.
///
/// Returns the branch start in `live` when the family is present at all.
fn archive_live_branch(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    live: &[UiMessage],
) -> Result<Option<usize>> {
    let Some(start) = live_branch_start(live, root_user_id) else {
        return Ok(None);
    };
    let branch = &live[start..];
    if branch.is_empty() {
        return Ok(Some(start));
    }
    let existing = list_message_revisions(db, session_id, root_user_id)?;
    // The stamp on the live root names the variant this branch is. It beats
    // the DB active flag, which only moves on agent_end: after a regenerate
    // whose turn failed, the DB still points at the previous variant, and
    // refreshing that would bury the previous branch under this one.
    let stamped = live[start].active_revision.unwrap_or(0);
    let target = if stamped > 0 {
        existing
            .iter()
            .find(|revision| revision.revision_index == stamped)
    } else {
        existing.iter().find(|revision| revision.is_active)
    }
    .map(|revision| revision.revision_index);
    match target {
        Some(index) => {
            refresh_message_revision(db, session_id, root_user_id, index, branch)?;
        }
        None => {
            // Stamped but never archived (or never stamped at all): the live
            // tail is a variant of its own.
            save_message_revision(db, session_id, root_user_id, branch, true)?;
        }
    }
    Ok(Some(start))
}

pub fn list_message_revisions(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
) -> Result<Vec<MessageRevisionSummary>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT revision_index, is_active, created_at, message_count
         FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2
         ORDER BY revision_index ASC",
    )?;
    let rows = stmt.query_map(params![session_id, root_user_id], |row| {
        Ok(MessageRevisionSummary {
            revision_index: row.get(0)?,
            is_active: row.get::<_, i64>(1)? != 0,
            created_at: ms_to_ts(row.get(2)?),
            message_count: row.get(3)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRevisionSave {
    pub root_user_id: String,
    pub revision_count: i64,
    pub active_revision: i64,
    /// False when the branch was already archived and only the stamp was refreshed.
    pub archived: bool,
    /// The user root as it now stands on disk, for the renderer's pager.
    pub root: UiMessage,
}

/// Archive the branch that just finished as the active revision of its user
/// root, then stamp that root with the pager metadata.
///
/// This exists as one host call on purpose. Doing it from the app process meant
/// `session.get` -> `session.replaceMessages`, and that round trip raced the
/// same turn's final assistant message still draining the app's persistence
/// outbox: the stale snapshot went back to disk and deleted the answer. Here the
/// read, the archive and the stamp all happen under the RPC lock, and the stamp
/// rewrites one line instead of the whole transcript.
///
/// Returns `None` when the latest user turn owns no regenerate history, which is
/// every session that was never regenerated.
pub fn save_active_branch_revision(
    db: &Database,
    session_id: &str,
) -> Result<Option<ActiveRevisionSave>> {
    if get_session_summary(db, session_id)?.is_none() {
        return Ok(None);
    }
    let layout = session_layout(db, session_id)?;
    let mut messages = if layout.has_unique_complete_positions() {
        let Some(start) = layout.last_revision_user else {
            return Ok(None);
        };
        let tail = transcripts::read_transcript_messages_with_layout(
            db.data_dir(),
            session_id,
            &layout,
            start,
            None,
        )?;
        tail.messages.into_iter().map(record_to_ui).collect()
    } else {
        // Retried IDs keep their first logical position and their last body.
        // Preserve that ordering for legacy, duplicate or incomplete records.
        let Some(detail) = get_session(db, session_id)? else {
            return Ok(None);
        };
        detail.messages
    };
    let Some(root_index) = messages
        .iter()
        .rposition(|message| message.role == "user" && message.revision_count.is_some())
    else {
        return Ok(None);
    };
    let root_user_id = messages[root_index]
        .revision_root_id
        .clone()
        .unwrap_or_else(|| messages[root_index].id.clone());

    let existing = list_message_revisions(db, session_id, &root_user_id)?;
    let desired_active = messages[root_index].active_revision.unwrap_or(0);
    let already_archived = existing
        .iter()
        .any(|revision| revision.revision_index == desired_active);
    let mut active = if desired_active > 0 {
        desired_active
    } else {
        existing.len() as i64 + 1
    };
    let mut archived = false;
    if already_archived {
        // The branch grew past its stored copy (this turn appended to it).
        // Refresh the payload so paging away and back restores all of it.
        refresh_message_revision(
            db,
            session_id,
            &root_user_id,
            desired_active,
            &messages[root_index..],
        )?;
    } else {
        let saved =
            save_message_revision(db, session_id, &root_user_id, &messages[root_index..], true)?;
        active = saved.revision_index;
        archived = true;
    }
    let total = list_message_revisions(db, session_id, &root_user_id)?.len() as i64;
    if active < 1 {
        active = total;
    }

    let root = &mut messages[root_index];
    if root.revision_root_id.as_deref() != Some(root_user_id.as_str())
        || root.revision_count != Some(total)
        || root.active_revision != Some(active)
    {
        root.revision_root_id = Some(root_user_id.clone());
        root.revision_count = Some(total);
        root.active_revision = Some(active);
        let (record, _) = ui_to_record(root);
        invalidate_transcript_layout(session_id);
        transcripts::update_message(db.data_dir(), session_id, &record)?;
    }
    Ok(Some(ActiveRevisionSave {
        root_user_id,
        revision_count: total,
        active_revision: active,
        archived,
        root: root.clone(),
    }))
}

/// Activate a stored revision: replace the live transcript with prefix + branch.
/// `prefix` is every message before the root user turn, as the renderer sees
/// it; the durable transcript wins over it whenever the family is found there.
pub fn activate_message_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    prefix: &[UiMessage],
) -> Result<Vec<UiMessage>> {
    activate_revision(db, session_id, root_user_id, revision_index, prefix, None)
}

/// A renderer window cannot supply a lossless prefix. Require its observed
/// user identity to still own the live branch, and return no transcript.
pub fn activate_revision_by_id(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    expected_root_message_id: &str,
) -> Result<()> {
    if session_has_running_turn(db, session_id)? {
        return Err(anyhow!("Cannot activate a revision in a running session"));
    }
    activate_revision(
        db,
        session_id,
        root_user_id,
        revision_index,
        &[],
        Some(expected_root_message_id),
    )?;
    Ok(())
}

fn activate_revision(
    db: &Database,
    session_id: &str,
    root_user_id: &str,
    revision_index: i64,
    prefix: &[UiMessage],
    expected_root_message_id: Option<&str>,
) -> Result<Vec<UiMessage>> {
    let session_created = session_created_at(db, session_id)?;
    {
        let conn = db.conn();
        let known: i64 = conn.query_row(
            "SELECT COUNT(*) FROM message_revisions
             WHERE session_id = ?1 AND root_user_id = ?2 AND revision_index = ?3",
            params![session_id, root_user_id, revision_index],
            |row| row.get(0),
        )?;
        if known == 0 {
            return Err(anyhow!("revision not found"));
        }
    }
    // The switch below throws the live branch away. Archive it first, from the
    // durable transcript rather than the renderer's copy, so every message that
    // landed since the last archive survives the round trip.
    let live = get_session(db, session_id)?
        .map(|detail| detail.messages)
        .unwrap_or_default();
    if let Some(expected) = expected_root_message_id {
        let root = live_branch_start(&live, root_user_id).map(|index| &live[index]);
        if !root.is_some_and(|message| {
            message.role == "user"
                && message.id == expected
                && message.revision_root_id.as_deref().unwrap_or(&message.id) == root_user_id
        }) {
            return Err(anyhow!("Live revision root changed"));
        }
    }
    let live_start = archive_live_branch(db, session_id, root_user_id, &live)?;
    let prefix: &[UiMessage] = match live_start {
        Some(start) => &live[..start],
        None => prefix,
    };

    let revision =
        transcripts::read_revision(db.data_dir(), session_id, root_user_id, revision_index)?
            .ok_or_else(|| anyhow!("revision payload missing from revisions file"))?;
    let archived_turns = revision.turns;
    let branch: Vec<UiMessage> = revision.messages.into_iter().map(record_to_ui).collect();

    let conn = db.conn();
    let total: i64 = conn.query_row(
        "SELECT COUNT(*) FROM message_revisions
         WHERE session_id = ?1 AND root_user_id = ?2",
        params![session_id, root_user_id],
        |row| row.get(0),
    )?;
    // rebuild live messages = prefix + branch
    let mut combined = Vec::with_capacity(prefix.len() + branch.len());
    combined.extend_from_slice(prefix);
    combined.extend(branch);
    // Stamp revision meta on the branch's user root. After regenerate the live
    // prompt id may differ from the stable family key, so prefer an exact id
    // match and fall back to the first user message in the restored branch.
    let root_pos = combined
        .iter()
        .position(|m| m.id == root_user_id)
        .or_else(|| {
            combined
                .iter()
                .skip(prefix.len())
                .position(|m| m.role == "user")
                .map(|rel| prefix.len() + rel)
        });
    if let Some(pos) = root_pos {
        if let Some(root) = combined.get_mut(pos) {
            root.revision_root_id = Some(root_user_id.to_string());
            root.revision_count = Some(total);
            root.active_revision = Some(revision_index);
        }
    }

    let (records, texts) = records_and_texts(&combined);
    // A checkpoint whose anchors survive the switch stays valid; the rest is
    // dropped with the branch it summarised, exactly as on truncation.
    let compactions: Vec<CompactionRecord> =
        transcripts::read_compactions(db.data_dir(), session_id)?
            .into_iter()
            .filter(|record| compaction_valid_for_records(record, &records))
            .collect();
    invalidate_transcript_layout(session_id);
    transcripts::write_transcript_with_compactions(
        db.data_dir(),
        session_id,
        &session_created,
        &records,
        &compactions,
    )?;
    // Reseating the index rows must carry each surviving message's owning turn
    // across, or the whole session loses its turn/token attribution on switch.
    let mut owning_turns: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT id, turn_id FROM messages
             WHERE session_id = ?1 AND turn_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, turn_id) = row?;
            owning_turns.insert(id, turn_id);
        }
    }
    // Restored messages left the index with the branch; their turns come back
    // from the archive. A live row's own turn is never overridden.
    for (id, turn_id) in archived_turns {
        owning_turns.entry(id).or_insert(turn_id);
    }
    let tx = conn.unchecked_transaction()?;
    tx.prepare_cached(
        "UPDATE message_revisions
         SET is_active = CASE WHEN revision_index = ?3 THEN 1 ELSE 0 END
         WHERE session_id = ?1 AND root_user_id = ?2",
    )?
    .execute(params![session_id, root_user_id, revision_index])?;
    tx.prepare_cached("DELETE FROM messages WHERE session_id = ?1")?
        .execute(params![session_id])?;
    for (seq, record) in records.iter().enumerate() {
        insert_index_row(
            &tx,
            session_id,
            seq as i64,
            owning_turns.get(&record.id).map(String::as_str),
            record,
            texts[seq].as_deref(),
        )?;
    }
    tx.prepare_cached("UPDATE sessions SET last_seq = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![records.len() as i64, now_ms(), session_id])?;
    tx.commit()?;
    crate::session_artifacts::prune_after_rewrite(db, session_id);
    Ok(combined)
}

/// Insert a session with caller-provided timestamps and messages in one
/// transaction. Idempotent: if a session with the same id already exists the
/// call is a no-op and returns false.
pub fn import_session(
    db: &Database,
    summary: &SessionSummary,
    messages: &[UiMessage],
) -> Result<bool> {
    if crate::assistant_identity::restart::is_retired(db.conn(), &summary.id)? {
        return Err(anyhow!("session retired by assistant restart"));
    }
    validate_thinking_level(&summary.thinking_level)?;
    let mode = normalize_mode(Some(&summary.mode));
    let conn = db.conn();
    let exists: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sessions WHERE id = ?1",
        params![summary.id],
        |row| row.get(0),
    )?;
    if exists > 0 {
        return Ok(false);
    }
    let (records, texts) = records_and_texts(messages);
    invalidate_transcript_layout(&summary.id);
    transcripts::write_transcript(db.data_dir(), &summary.id, &summary.created_at, &records)?;
    let indexed = (|| -> Result<()> {
        let tx = conn.unchecked_transaction()?;
        let project_id = match summary
            .project_path
            .as_deref()
            .filter(|path| !path.trim().is_empty())
        {
            Some(path) => Some(db.ensure_project(path, false)?),
            None => None,
        };
        let source = summary.id.strip_prefix("import-").map(|rest| {
            for known in ["claude-code", "opencode", "codex", "pi"] {
                if rest.starts_with(&format!("{known}-")) {
                    return known.to_string();
                }
            }
            "external".to_string()
        });
        let side_ask_parent_json = summary
            .side_ask_parent
            .as_ref()
            .filter(|value| value.is_object())
            .map(serde_json::to_string)
            .transpose()?;
        tx.prepare_cached(
            "INSERT INTO sessions (
                id, title, project_id, provider_id, model_id, mode, thinking_level, source,
                side_ask_parent_json, last_seq, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        )?
        .execute(params![
            summary.id,
            summary.title,
            project_id,
            summary.provider_id,
            summary.model_id,
            mode,
            summary.thinking_level,
            source,
            side_ask_parent_json,
            records.len() as i64,
            ts_to_ms(&summary.created_at),
            ts_to_ms(&summary.updated_at),
        ])?;
        for (seq, record) in records.iter().enumerate() {
            insert_index_row(
                &tx,
                &summary.id,
                seq as i64,
                None,
                record,
                texts[seq].as_deref(),
            )?;
        }
        tx.commit()?;
        Ok(())
    })();
    if let Err(e) = indexed {
        // Don't leave transcript files behind for a session row that never
        // materialized.
        invalidate_transcript_layout(&summary.id);
        transcripts::remove_session_files(db.data_dir(), &summary.id);
        return Err(e);
    }
    Ok(true)
}

pub fn session_count(db: &Database) -> Result<i64> {
    Ok(db
        .conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))?)
}

// ---- turns ------------------------------------------------------------------

pub fn begin_turn(
    db: &Database,
    session_id: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    let inserted = db
        .conn()
        .prepare_cached(
            "INSERT INTO turns (id, session_id, provider_id, model_id, started_at)
             SELECT ?1, ?2, ?3, ?4, ?5
             WHERE EXISTS (SELECT 1 FROM available_sessions WHERE id = ?2)
               AND NOT EXISTS (
                 SELECT 1 FROM turns WHERE session_id = ?2 AND status = 'running'
               )",
        )?
        .execute(params![id, session_id, provider_id, model_id, now_ms()])
        .map_err(|error| {
            let message = error.to_string();
            if message.contains("turns.session_id")
                || message.contains("idx_turns_one_running_session")
            {
                anyhow!("AGENT_BUSY")
            } else {
                error.into()
            }
        })?;
    if inserted == 0 {
        let session_exists: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM available_sessions WHERE id = ?1)",
            params![session_id],
            |row| row.get(0),
        )?;
        if !session_exists {
            return Err(anyhow!("session not found: {session_id}"));
        }
        return Err(anyhow!("AGENT_BUSY"));
    }
    Ok(id)
}

pub struct EndTurnResult {
    pub updated: bool,
    pub notification: Option<Notification>,
    /// In-flight reply promoted into the transcript by this turn end (D299).
    pub recovered: Option<UiMessage>,
}

/// Test-facing shorthand for `end_turn_settling` without checkpoint recovery.
#[cfg(test)]
pub fn end_turn(
    db: &Database,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
    usage: Option<&Value>,
    create_notification: bool,
) -> Result<EndTurnResult> {
    end_turn_settling(
        db,
        turn_id,
        status,
        error_code,
        usage,
        create_notification,
        false,
    )
}

/// `end_turn` that also settles the session's in-flight reply checkpoint
/// (D299). `recover_inflight` promotes a checkpoint whose final row can no
/// longer arrive; it is what a caller passes when the sidecar is gone.
pub fn end_turn_settling(
    db: &Database,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
    usage: Option<&Value>,
    create_notification: bool,
    recover_inflight: bool,
) -> Result<EndTurnResult> {
    let status = match status {
        "completed" | "aborted" | "error" => status,
        _ => "completed",
    };
    let input_tokens = usage
        .and_then(|u| u.get("inputTokens"))
        .and_then(|v| v.as_i64());
    let output_tokens = usage
        .and_then(|u| u.get("outputTokens"))
        .and_then(|v| v.as_i64());
    let session_id: Option<String> = db
        .conn()
        .prepare_cached("SELECT session_id FROM turns WHERE id = ?1")?
        .query_row(params![turn_id], |r| r.get(0))
        .optional()?;
    let tx = db.conn().unchecked_transaction()?;
    let n = tx
        .prepare_cached(
            "UPDATE turns SET status = ?1, error_code = ?2, ended_at = ?3,
                input_tokens = COALESCE(?4, input_tokens),
                output_tokens = COALESCE(?5, output_tokens),
                usage_json = COALESCE(?6, usage_json)
             WHERE id = ?7 AND status = 'running'",
        )?
        .execute(params![
            status,
            error_code,
            now_ms(),
            input_tokens,
            output_tokens,
            usage.map(|u| u.to_string()),
            turn_id,
        ])?;
    if n > 0 && matches!(status, "aborted" | "error") {
        if let Some(session_id) = session_id.as_deref() {
            crate::plans::task_slot::interrupt(&tx, session_id)?;
        }
    }
    let notification = if n > 0 && create_notification {
        notifications::insert_for_terminal_turn(&tx, turn_id, status, error_code)?
    } else {
        None
    };
    tx.commit()?;
    // Settle the in-flight checkpoint (D299, D327). A caller that knows the
    // reply can never finish (sidecar gone) asks for recovery. A completed or
    // error turn drops the checkpoint only once its final row is indexed —
    // otherwise the outbox may still be draining, and a quit would lose the
    // reply the user already saw. A user stop leaves the checkpoint alone:
    // the aborted final row is still on its way and removes it on arrival,
    // and the boot sweep settles a row that never came.
    let recovered = match session_id.as_deref() {
        Some(session_id) if recover_inflight => recover_inflight_message(db, session_id, true)?,
        Some(session_id) if status != "aborted" => {
            if let Some(inflight) = transcripts::read_inflight(db.data_dir(), session_id)? {
                if message_indexed(db, session_id, &inflight.message.id)?
                    && !streaming_assistant_indexed(db, session_id, &inflight.message.id)?
                {
                    transcripts::remove_inflight(db.data_dir(), session_id)?;
                }
            }
            None
        }
        _ => None,
    };
    Ok(EndTurnResult {
        updated: n > 0,
        notification,
        recovered,
    })
}

// ---- search -----------------------------------------------------------------

pub fn search_messages(db: &Database, query: &str, limit: i64) -> Result<Vec<SearchHit>> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 100);
    // trigram FTS needs >= 3 chars; shorter queries fall back to LIKE.
    if query.chars().count() >= 3 {
        let quoted = format!("\"{}\"", query.replace('"', "\"\""));
        let mut stmt = db.conn().prepare_cached(
            "SELECT m.id, m.session_id, s.title, m.role, m.created_at,
                    snippet(messages_fts, 0, '', '', '…', 16)
             FROM messages_fts
             JOIN messages m ON m.mid = messages_fts.rowid
             JOIN available_sessions s ON s.id = m.session_id
             WHERE messages_fts MATCH ?1
             ORDER BY m.created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![quoted, limit], |row| {
            Ok(SearchHit {
                message_id: row.get(0)?,
                session_id: row.get(1)?,
                session_title: row.get(2)?,
                role: row.get(3)?,
                created_at: ms_to_ts(row.get(4)?),
                snippet: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    } else {
        let escaped = query
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let mut stmt = db.conn().prepare_cached(
            "SELECT m.id, m.session_id, s.title, m.role, m.created_at,
                    substr(m.text, 1, 160)
             FROM messages m
             JOIN available_sessions s ON s.id = m.session_id
             WHERE m.text LIKE '%' || ?1 || '%' ESCAPE '\\'
             ORDER BY m.created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![escaped, limit], |row| {
            Ok(SearchHit {
                message_id: row.get(0)?,
                session_id: row.get(1)?,
                session_title: row.get(2)?,
                role: row.get(3)?,
                created_at: ms_to_ts(row.get(4)?),
                snippet: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

fn normalize_usage_bucket(bucket: &str) -> &'static str {
    match bucket {
        "week" => "week",
        "month" => "month",
        _ => "day",
    }
}

fn local_from_ms(ms: i64) -> Option<chrono::DateTime<chrono::Local>> {
    chrono::DateTime::from_timestamp_millis(ms).map(|dt| dt.with_timezone(&chrono::Local))
}

fn usage_bucket_key(dt: &chrono::DateTime<chrono::Local>, bucket: &str) -> String {
    match bucket {
        "month" => dt.format("%Y-%m").to_string(),
        "week" => dt.format("%G-W%V").to_string(),
        _ => dt.format("%Y-%m-%d").to_string(),
    }
}

fn default_history_start(
    end: chrono::DateTime<chrono::Local>,
    bucket: &str,
) -> chrono::DateTime<chrono::Local> {
    match bucket {
        "month" => end - chrono::Duration::days(365 * 2),
        "week" => end - chrono::Duration::weeks(52),
        _ => end - chrono::Duration::weeks(53),
    }
}

fn resolve_history_range(
    start_date: Option<i64>,
    end_date: Option<i64>,
    bucket: &str,
) -> (i64, i64) {
    let now = chrono::Local::now();
    let end = end_date
        .filter(|v| *v > 0)
        .and_then(local_from_ms)
        .unwrap_or(now);
    let start = start_date
        .filter(|v| *v > 0)
        .and_then(local_from_ms)
        .unwrap_or_else(|| default_history_start(end, bucket));
    if start <= end {
        (start.timestamp_millis(), end.timestamp_millis())
    } else {
        (end.timestamp_millis(), start.timestamp_millis())
    }
}

fn naive_local_midnight(date: chrono::NaiveDate) -> Option<chrono::DateTime<chrono::Local>> {
    use chrono::TimeZone;
    let naive = date.and_hms_opt(0, 0, 0)?;
    match chrono::Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => Some(dt),
        chrono::LocalResult::Ambiguous(dt, _) => Some(dt),
        chrono::LocalResult::None => None,
    }
}

fn filled_history_keys(start_ms: i64, end_ms: i64, bucket: &str) -> Vec<(String, i64)> {
    use chrono::{Datelike, TimeZone};
    let start = local_from_ms(start_ms).unwrap_or_else(chrono::Local::now);
    let end = local_from_ms(end_ms).unwrap_or_else(chrono::Local::now);
    let mut keys = Vec::new();
    match bucket {
        "month" => {
            let mut year = start.year();
            let mut month = start.month();
            let end_y = end.year();
            let end_m = end.month();
            loop {
                if let chrono::LocalResult::Single(dt) | chrono::LocalResult::Ambiguous(dt, _) =
                    chrono::Local.with_ymd_and_hms(year, month, 1, 0, 0, 0)
                {
                    keys.push((dt.format("%Y-%m").to_string(), dt.timestamp_millis()));
                }
                if year > end_y || (year == end_y && month >= end_m) {
                    break;
                }
                month += 1;
                if month == 13 {
                    month = 1;
                    year += 1;
                }
            }
        }
        "week" => {
            let weekday = start.weekday().num_days_from_monday() as i64;
            let mut cursor = start.date_naive() - chrono::Duration::days(weekday);
            let end_date = end.date_naive();
            while cursor <= end_date {
                if let Some(dt) = naive_local_midnight(cursor) {
                    keys.push((dt.format("%G-W%V").to_string(), dt.timestamp_millis()));
                }
                cursor += chrono::Duration::days(7);
            }
        }
        _ => {
            let mut cursor = start.date_naive();
            let end_date = end.date_naive();
            while cursor <= end_date {
                if let Some(dt) = naive_local_midnight(cursor) {
                    keys.push((dt.format("%Y-%m-%d").to_string(), dt.timestamp_millis()));
                }
                cursor += chrono::Duration::days(1);
            }
        }
    }
    keys
}

#[derive(Default, Clone, Copy)]
struct UsageBucketAcc {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
    reasoning: i64,
    turns: i64,
    timestamp: i64,
}

impl UsageBucketAcc {
    fn add(
        &mut self,
        input: i64,
        output: i64,
        cache_read: i64,
        cache_write: i64,
        reasoning: i64,
        ts: i64,
    ) {
        if self.turns == 0 {
            self.timestamp = ts;
        }
        self.input += input;
        self.output += output;
        self.cache_read += cache_read;
        self.cache_write += cache_write;
        self.reasoning += reasoning;
        self.turns += 1;
    }

    fn total_tokens(&self) -> i64 {
        self.input + self.output + self.cache_read + self.cache_write
    }

    fn to_json(self, date: &str) -> Value {
        json!({
            "date": date,
            "timestamp": self.timestamp,
            "inputTokens": self.input,
            "outputTokens": self.output,
            "totalTokens": self.total_tokens(),
            "cacheReadTokens": self.cache_read,
            "cacheWriteTokens": self.cache_write,
            "reasoningTokens": self.reasoning,
            "turnCount": self.turns,
        })
    }
}

pub fn get_token_usage_history(
    db: &Database,
    start_date: Option<i64>,
    end_date: Option<i64>,
    bucket: &str,
) -> Result<Value> {
    let bucket = normalize_usage_bucket(bucket);
    let (range_start, range_end) = resolve_history_range(start_date, end_date, bucket);
    let mut stmt = db.conn().prepare_cached(
        "SELECT ended_at, input_tokens, output_tokens, usage_json
         FROM turns
         WHERE status = 'completed' AND ended_at IS NOT NULL AND ended_at >= ?1 AND ended_at <= ?2
         ORDER BY ended_at ASC",
    )?;

    let rows = stmt.query_map(params![range_start, range_end], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;

    use std::collections::BTreeMap;
    let mut bucket_map: BTreeMap<String, UsageBucketAcc> = BTreeMap::new();
    let mut total_input = 0i64;
    let mut total_output = 0i64;
    let mut total_turns = 0i64;
    let mut total_cache_read = 0i64;
    let mut total_cache_write = 0i64;
    let mut total_reasoning = 0i64;

    for row in rows {
        let (ended_at, input_tokens, output_tokens, usage_json) = row?;
        let Some(dt) = local_from_ms(ended_at) else {
            continue;
        };
        total_turns += 1;
        total_input += input_tokens;
        total_output += output_tokens;

        let parsed_usage = usage_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let cache_read = parsed_usage
            .as_ref()
            .and_then(|u| u.get("cacheReadTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let cache_write = parsed_usage
            .as_ref()
            .and_then(|u| u.get("cacheWriteTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        let reasoning = parsed_usage
            .as_ref()
            .and_then(|u| u.get("reasoningTokens"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        total_cache_read += cache_read;
        total_cache_write += cache_write;
        total_reasoning += reasoning;

        let key = usage_bucket_key(&dt, bucket);
        bucket_map.entry(key).or_default().add(
            input_tokens,
            output_tokens,
            cache_read,
            cache_write,
            reasoning,
            ended_at,
        );
    }

    let items: Vec<Value> = filled_history_keys(range_start, range_end, bucket)
        .into_iter()
        .map(|(date, timestamp)| {
            let mut acc = bucket_map.remove(&date).unwrap_or_default();
            if acc.turns == 0 {
                acc.timestamp = timestamp;
            }
            acc.to_json(&date)
        })
        .collect();

    Ok(json!({
        "bucket": bucket,
        "rangeStart": range_start,
        "rangeEnd": range_end,
        "items": items,
        "totals": {
            "inputTokens": total_input,
            "outputTokens": total_output,
            "totalTokens": total_input + total_output + total_cache_read + total_cache_write,
            "cacheReadTokens": total_cache_read,
            "cacheWriteTokens": total_cache_write,
            "reasoningTokens": total_reasoning,
            "turnCount": total_turns,
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::simple_canonicalize;

    #[test]
    fn summary_only_does_not_open_the_transcript() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        if path.is_file() {
            std::fs::remove_file(&path).unwrap();
        }
        // A directory cannot be read as a transcript on any supported platform.
        std::fs::create_dir_all(&path).unwrap();
        let summary = get_session_summary(&db, &session.id).unwrap().unwrap();
        assert_eq!(summary.id, session.id);
        assert_eq!(summary.title, session.title);
        assert!(get_session_summary(&db, "missing").unwrap().is_none());
        assert!(get_session(&db, &session.id).is_err());

        // Switching models must not load history just to return the updated summary.
        let switched = configure_session(&db, &session.id, "agent", None, Some("model-2"))
            .unwrap()
            .unwrap();
        assert_eq!(switched.model_id.as_deref(), Some("model-2"));
        std::fs::remove_dir(path).unwrap();
    }

    #[test]
    fn context_tokens_exclude_checkpoint_and_delegate_usage() {
        let db = test_db();
        let summary = create_session(&db, None, None, None, None, None).unwrap();
        let mut session = get_session(&db, &summary.id).unwrap().unwrap();
        let usage_message = |id: &str, tokens: i64| {
            let mut message = user_msg(id, id, "2026-10-24T00:00:00Z");
            message.usage = Some(MessageUsage {
                input_tokens: tokens,
                output_tokens: 0,
                cache_read_tokens: None,
                cache_write_tokens: None,
                reasoning_tokens: None,
                total_tokens: tokens,
            });
            message
        };
        let mut delegate = usage_message("delegate", 99999);
        delegate.parent_tool_call_id = Some("task".into());
        let mut occupancy = usage_message("occupancy", 40000);
        occupancy.usage.as_mut().unwrap().cache_read_tokens = Some(2000);
        session.messages = vec![
            usage_message("old", 90000),
            user_msg("checkpoint", "checkpoint", "2026-10-24T00:00:00Z"),
            occupancy,
            delegate,
            usage_message("last", 31000),
        ];
        session.compactions = vec![checkpoint("last", "checkpoint")];
        assert_eq!(session_context_tokens(&session), Some(42000));
        session.messages = vec![usage_message("empty", 0)];
        assert_eq!(session_context_tokens(&session), None);
        session.messages[0].usage.as_mut().unwrap().total_tokens = 123;
        assert_eq!(session_context_tokens(&session), Some(123));
    }
    fn test_db() -> Database {
        let dir = std::env::temp_dir().join(format!("asterdesk-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open(&dir.join("test.sqlite")).unwrap()
    }

    fn user_msg(id: &str, content: &str, ts: &str) -> UiMessage {
        UiMessage {
            display_truncated: false,
            id: id.into(),
            turn_id: None,
            role: "user".into(),
            content: content.into(),
            attachments: None,
            steering: None,
            created_at: ts.into(),
            thinking: None,
            status: None,
            model_id: None,
            provider_id: None,
            usage: None,
            response_duration_ms: None,
            response_output_tokens: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            provider_replay: None,
            session_message: None,
        }
    }

    fn checkpoint(first: &str, through: &str) -> CompactionRecord {
        CompactionRecord {
            id: Uuid::new_v4().to_string(),
            summary: "durable summary".into(),
            first_kept_message_id: Some(first.into()),
            through_message_id: through.into(),
            tokens_before: 120_000,
            usage: None,
            retained_tail: Some(json!([{
                "role": "user",
                "content": "recent",
                "timestamp": 1
            }])),
            details: None,
            provider_id: Some("provider-1".into()),
            model_id: Some("model-1".into()),
            created_at: "2026-07-28T00:00:03Z".into(),
        }
    }

    #[test]
    fn compaction_presentation_survives_retry_and_remaps_on_fork() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "first", "2026-07-28T00:00:00Z"),
            user_msg("u2", "origin", "2026-07-28T00:00:01Z"),
            user_msg("u3", "newer", "2026-07-28T00:00:02Z"),
        ];
        replace_messages(&db, &session.id, &messages).unwrap();
        let progress = || {
            serde_json::from_value(json!({"version":1,"id":"slot", "throughMessageId":"u2", "phase":"failed", "attempt":1})).unwrap()
        };
        compaction_progress::write(&db, &session.id, progress()).unwrap();
        replace_messages(&db, &session.id, &messages[..2]).unwrap();
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction_progress
            .is_some());
        replace_messages(&db, &session.id, &messages).unwrap();
        let mut receipt = checkpoint("u2", "u3");
        receipt.details = Some(json!({"presentation":{"id":"slot","throughMessageId":"u2"}}));
        append_compaction(&db, &session.id, &receipt).unwrap();
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_none());
        // Simulate a crash between the durable append and pending-slot cleanup.
        compaction_progress::write(&db, &session.id, progress()).unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert!(restored.compaction_progress.is_none());
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_none());
        let ForkSessionResult::Created(child) =
            fork_session_through(&db, &session.id, None, None).unwrap()
        else {
            panic!("expected fork");
        };
        let cp = child.compaction.unwrap();
        assert_eq!(
            cp.details.unwrap()["presentation"]["throughMessageId"],
            child.messages[1].id
        );
        assert_eq!(cp.through_message_id, child.messages[2].id);
        assert!(child.compaction_progress.is_none());
        compaction_progress::write(&db, &session.id, progress()).unwrap();
        replace_messages(&db, &session.id, &messages[..1]).unwrap();
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn compaction_survives_restart_and_late_truncation_but_not_early_truncation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
            user_msg("u3", "after", "2026-07-28T00:00:02Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 3);
        assert_eq!(
            restored.compaction.as_ref().unwrap().through_message_id,
            "u2"
        );

        replace_messages(&db, &session.id, &messages[..2]).unwrap();
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction
            .is_some());

        replace_messages(&db, &session.id, &messages[..1]).unwrap();
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .compaction
            .is_none());
    }

    #[test]
    fn the_whole_checkpoint_chain_survives_restart_and_partial_truncation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
            user_msg("u3", "after", "2026-07-28T00:00:02Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        append_compaction(&db, &session.id, &checkpoint("u1", "u1")).unwrap();
        append_compaction(&db, &session.id, &checkpoint("u2", "u3")).unwrap();

        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.compactions.len(), 2);
        // `compaction` stays the newest one: it is what the runtime reinstalls.
        assert_eq!(
            restored.compaction.as_ref().unwrap().id,
            restored.compactions[1].id
        );

        // Truncating past the second anchor invalidates that record alone.
        replace_messages(&db, &session.id, &messages[..2]).unwrap();
        let after = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            after
                .compactions
                .iter()
                .map(|record| record.through_message_id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1"]
        );
    }

    #[test]
    fn fork_remaps_each_checkpoint_in_the_chain_on_its_own() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        append_compaction(&db, &session.id, &checkpoint("u1", "u1")).unwrap();
        append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

        let ForkSessionResult::Created(full) =
            fork_session_through(&db, &session.id, None, None).unwrap()
        else {
            panic!("expected fork");
        };
        assert_eq!(
            full.compactions
                .iter()
                .map(|record| record.through_message_id.as_str())
                .collect::<Vec<_>>(),
            vec![full.messages[0].id.as_str(), full.messages[1].id.as_str()]
        );

        // A fork that cuts the later anchor keeps the earlier checkpoint.
        let ForkSessionResult::Created(partial) =
            fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
        else {
            panic!("expected fork");
        };
        assert_eq!(partial.compactions.len(), 1);
        assert_eq!(
            partial.compactions[0].through_message_id,
            partial.messages[0].id
        );
    }

    #[test]
    fn fork_copies_only_a_checkpoint_whose_boundary_is_included() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = [
            user_msg("u1", "old", "2026-07-28T00:00:00Z"),
            user_msg("u2", "recent", "2026-07-28T00:00:01Z"),
        ];
        for message in &messages {
            append_message(&db, &session.id, message, None).unwrap();
        }
        append_compaction(&db, &session.id, &checkpoint("u2", "u2")).unwrap();

        let ForkSessionResult::Created(before) =
            fork_session_through(&db, &session.id, None, Some("u1")).unwrap()
        else {
            panic!("expected fork");
        };
        assert!(before.compaction.is_none());

        let ForkSessionResult::Created(including) =
            fork_session_through(&db, &session.id, None, Some("u2")).unwrap()
        else {
            panic!("expected fork");
        };
        let copied = including.compaction.unwrap();
        assert_eq!(
            copied.first_kept_message_id.as_deref(),
            Some(including.messages[1].id.as_str())
        );
        assert_eq!(copied.through_message_id, including.messages[1].id);
        assert_ne!(
            copied.id,
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .compaction
                .unwrap()
                .id
        );
    }

    #[test]
    fn configure_session_persists_pi_runtime_selection() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        db.conn()
            .execute(
                "INSERT INTO providers (
                    id, name, vendor_key, type, protocol, enabled, base_url,
                    auth_kind, secret_ref, api_style, default_model_id,
                    created_at, updated_at
                 ) VALUES (
                    'provider-1', 'Provider', 'custom', 'openai_compatible',
                    'openai_compatible', 1, NULL, 'none', NULL,
                    'chat_completions', 'model-1', 1, 1
                 )",
                [],
            )
            .unwrap();

        let configured = configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            Some("provider-1"),
            Some("model-1"),
            Some("high"),
            None,
        )
        .unwrap()
        .unwrap();

        assert_eq!(configured.mode, "plan");
        assert_eq!(configured.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(configured.model_id.as_deref(), Some("model-1"));
        assert_eq!(configured.thinking_level, "high");
        // Omitting the new field is backwards-compatible and preserves the
        // configured value rather than resetting it to off.
        let preserved = configure_session(&db, &session.id, "chat", None, None)
            .unwrap()
            .unwrap();
        assert_eq!(preserved.thinking_level, "high");
        assert!(configure_session(&db, &session.id, "invalid", None, None).is_err());
        assert!(configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            None,
            None,
            Some("turbo"),
            None,
        )
        .is_err());
        let omitted = configure_session_with_thinking(
            &db,
            &session.id,
            "chat",
            None,
            None,
            Some("omit"),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(omitted.thinking_level, "omit");
    }

    #[test]
    fn create_session_permission_mode_is_optional_and_validated() {
        let db = test_db();
        let default_session = create_session(&db, None, None, None, None, None).unwrap();
        assert_eq!(default_session.permission_mode, "inherit");

        let worker = create_session_with_options(
            &db,
            SessionCreateOptions {
                title: Some("Worker".into()),
                mode: Some("agent".into()),
                thinking_level: Some("high".into()),
                permission_mode: Some("ask".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(worker.permission_mode, "ask");
        assert_eq!(worker.thinking_level, "high");

        assert!(create_session_with_options(
            &db,
            SessionCreateOptions {
                permission_mode: Some("unrestricted".into()),
                ..Default::default()
            },
        )
        .is_err());
    }

    #[test]
    fn rename_session_normalizes_title_without_touching_activity() {
        let db = test_db();
        let session = create_session(&db, Some("Original".into()), None, None, None, None).unwrap();
        let before: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();

        assert!(rename_session(&db, &session.id, "  Renamed task  ").unwrap());
        let renamed = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(renamed.summary.title, "Renamed task");
        let after: i64 = db
            .conn()
            .query_row(
                "SELECT updated_at FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, before);

        assert!(rename_session(&db, &session.id, &"界".repeat(MAX_SESSION_TITLE_CHARS),).is_ok());
        assert!(rename_session(&db, &session.id, "   ").is_err());
        assert!(
            rename_session(&db, &session.id, &"x".repeat(MAX_SESSION_TITLE_CHARS + 1),).is_err()
        );
        assert!(!rename_session(&db, "missing", "Valid").unwrap());
    }

    #[test]
    fn create_session_returns_canonical_project_path() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let spelling_with_trailing_slash = format!("{}/", project.display());

        let session = create_session(
            &db,
            None,
            None,
            None,
            None,
            Some(spelling_with_trailing_slash),
        )
        .unwrap();

        let canonical = simple_canonicalize(&project)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        assert_eq!(session.project_path.as_deref(), Some(canonical.as_str()));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .summary
                .project_path
                .as_deref(),
            Some(canonical.as_str())
        );
    }

    #[test]
    fn import_session_is_idempotent_and_preserves_timestamps() {
        let db = test_db();
        let summary = SessionSummary {
            personal_assistant: false,
            id: "import-claude-code-abc".into(),
            title: "Imported".into(),
            message_count: 1,
            project_path: Some("/tmp/proj".into()),
            model_id: None,
            provider_id: None,
            mode: "agent".into(),
            thinking_level: "off".into(),
            permission_mode: "inherit".into(),
            side_ask_parent: None,
            fast_mode: false,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-02T00:00:00Z".into(),
        };
        let messages = vec![user_msg("m1", "hello", "2025-01-01T00:00:01Z")];

        assert!(import_session(&db, &summary, &messages).unwrap());
        // Re-import of the same id is skipped.
        assert!(!import_session(&db, &summary, &messages).unwrap());

        let detail = get_session(&db, &summary.id).unwrap().unwrap();
        // Timestamps are stored as ms and re-emitted as RFC3339: compare instants.
        assert_eq!(
            ts_to_ms(&detail.summary.created_at),
            ts_to_ms("2025-01-01T00:00:00Z")
        );
        assert_eq!(
            ts_to_ms(&detail.summary.updated_at),
            ts_to_ms("2025-01-02T00:00:00Z")
        );
        assert_eq!(detail.summary.project_path.as_deref(), Some("/tmp/proj"));
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "hello");
        let projects = db.list_projects().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, "/tmp/proj");

        let source: Option<String> = db
            .conn()
            .query_row(
                "SELECT source FROM sessions WHERE id = ?1",
                params![summary.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(source.as_deref(), Some("claude-code"));
    }

    #[test]
    fn import_materializes_unique_projects_but_keeps_pathless_sessions_temporary() {
        let db = test_db();
        let base = SessionSummary {
            personal_assistant: false,
            id: "import-codex-one".into(),
            title: "Imported".into(),
            message_count: 0,
            project_path: Some("/tmp/project/".into()),
            model_id: None,
            provider_id: None,
            mode: "agent".into(),
            thinking_level: "off".into(),
            permission_mode: "inherit".into(),
            side_ask_parent: None,
            fast_mode: false,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-01T00:00:00Z".into(),
        };
        assert!(import_session(&db, &base, &[]).unwrap());

        let mut same_project = base.clone();
        same_project.id = "import-codex-two".into();
        same_project.project_path = Some("/tmp/project".into());
        assert!(import_session(&db, &same_project, &[]).unwrap());

        let mut temporary = base.clone();
        temporary.id = "import-codex-temporary".into();
        temporary.project_path = Some("   ".into());
        assert!(import_session(&db, &temporary, &[]).unwrap());

        let projects = db.list_projects().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, "/tmp/project");
        assert_eq!(
            get_session(&db, &temporary.id)
                .unwrap()
                .unwrap()
                .summary
                .project_path,
            None
        );
    }

    #[test]
    fn subagent_attribution_roundtrips() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        let mut assistant = user_msg("m1", "Found it.", "2025-05-01T00:00:00Z");
        assistant.role = "assistant".into();
        assistant.parent_tool_call_id = Some("task-1".into());
        assistant.agent_name = Some("explorer".into());
        append_message(&db, &session.id, &assistant, None).unwrap();

        let mut tool = user_msg("m2", "ok", "2025-05-01T00:00:01Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Read".into());
        tool.tool_call_id = Some("child-read".into());
        tool.tool_status = Some("success".into());
        tool.parent_tool_call_id = Some("task-1".into());
        tool.agent_name = Some("explorer".into());
        append_message(&db, &session.id, &tool, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        for message in &detail.messages {
            assert_eq!(message.parent_tool_call_id.as_deref(), Some("task-1"));
            assert_eq!(message.agent_name.as_deref(), Some("explorer"));
        }
        // A row without attribution stays unattributed rather than inheriting one.
        append_message(
            &db,
            &session.id,
            &user_msg("m3", "next", "2025-05-01T00:00:02Z"),
            None,
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[2].parent_tool_call_id, None);
        assert_eq!(detail.messages[2].agent_name, None);
    }

    #[test]
    fn append_and_roundtrip_tool_message() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, Some("/tmp/x".into())).unwrap();
        assert_eq!(session.message_count, 0);
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let tool = UiMessage {
            display_truncated: false,
            id: "m2".into(),
            turn_id: None,
            role: "tool".into(),
            content: "ok".into(),
            attachments: None,
            steering: None,
            created_at: "2025-05-01T00:00:02Z".into(),
            thinking: None,
            status: Some("complete".into()),
            model_id: None,
            provider_id: None,
            usage: None,
            response_duration_ms: None,
            response_output_tokens: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: Some("Write".into()),
            tool_call_id: Some("c1".into()),
            tool_status: Some("success".into()),
            tool_args: Some(json!({ "path": "a.txt" })),
            tool_result: Some(json!({ "ok": true })),
            tool_completed_at: Some("2025-05-01T00:00:03Z".into()),
            tool_duration_ms: Some(1_000),
            is_error: None,
            parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            provider_replay: None,
            session_message: None,
        };
        append_message(&db, &session.id, &tool, None).unwrap();
        // Host recovery may replay the Electron persistence outbox; a message
        // id must make that replay a no-op.
        append_message(&db, &session.id, &tool, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.summary.message_count, 2);
        let m2 = &detail.messages[1];
        assert_eq!(m2.role, "tool");
        assert_eq!(m2.tool_name.as_deref(), Some("Write"));
        assert_eq!(m2.tool_call_id.as_deref(), Some("c1"));
        assert_eq!(m2.tool_status.as_deref(), Some("success"));
        assert_eq!(m2.tool_args, Some(json!({ "path": "a.txt" })));
        assert_eq!(m2.tool_result, Some(json!({ "ok": true })));
        assert_eq!(
            m2.tool_completed_at.as_deref(),
            Some("2025-05-01T00:00:03Z")
        );
        assert_eq!(m2.tool_duration_ms, Some(1_000));
        assert_eq!(m2.content, "ok");
        assert_eq!(m2.status.as_deref(), Some("complete"));

        let mut review_tool = tool.clone();
        review_tool.tool_result = Some(json!({
            "ok": true,
            "details": {
                "root": "workspace",
                "review": {
                    "snapshotId": "snapshot-1",
                    "state": "active"
                }
            }
        }));
        replace_messages(
            &db,
            &session.id,
            &[
                user_msg("m1", "写一个文件", "2025-05-01T00:00:00Z"),
                review_tool,
            ],
        )
        .unwrap();
        assert!(
            update_tool_review_state(&db, &session.id, "m2", "snapshot-1", "rolledBack",).unwrap()
        );
        let updated = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(updated.summary.message_count, 2);
        assert_eq!(
            updated.messages[1].tool_result,
            Some(json!({
                "ok": true,
                "details": {
                    "root": "workspace",
                    "review": {
                        "snapshotId": "snapshot-1",
                        "state": "rolledBack"
                    }
                }
            }))
        );

        // seq allocation is monotonic per session.
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 2);
    }

    #[test]
    fn append_message_finalizes_without_rereading_unrelated_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let id = &session.id;
        let ts = "2026-09-16T15:42:41Z";
        let older = user_msg("older", &"x".repeat(1024 * 1024), ts);
        append_message(&db, id, &older, None).unwrap();
        let mut reply = user_msg("reply", "partial", ts);
        reply.role = "assistant".into();
        reply.status = Some("streaming".into());
        append_message(&db, id, &reply, None).unwrap();
        append_message(&db, id, &user_msg("later", "keep", ts), None).unwrap();
        session_layout(&db, id).unwrap();
        transcripts::LAYOUT_READ_IO.with(|io| io.set((0, 0)));
        reply.status = Some("complete".into());
        reply.content = "longer final answer".into();
        append_message(&db, id, &reply, None).unwrap();
        append_message(&db, id, &reply, None).unwrap();
        let layout = session_layout(&db, id).unwrap();
        assert_eq!(layout.message_count(), 3);
        let mut reader = transcripts::MessageLineReader::open(db.data_dir(), id)
            .unwrap()
            .unwrap();
        for (position, text) in [(1, "longer final answer"), (2, "keep")] {
            let record = reader.message_at(&layout, position).unwrap().unwrap();
            assert_eq!(record_to_ui(record).content, text);
        }
        let bytes = transcripts::LAYOUT_READ_IO.with(|io| io.get().1);
        assert!(bytes < 8192, "decoded {bytes} bytes");
        assert_eq!(
            layout.message_offsets,
            transcripts::refresh_layout(db.data_dir(), id, Default::default())
                .unwrap()
                .message_offsets
        );
    }

    #[test]
    fn append_message_remaps_ids_owned_by_another_session() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "first", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        append_message(&db, &second.id, &colliding, None).unwrap();

        let first_detail = get_session(&db, &first.id).unwrap().unwrap();
        let second_detail = get_session(&db, &second.id).unwrap().unwrap();
        assert_eq!(first_detail.messages[0].id, "call_421522");
        assert_eq!(
            second_detail.messages[0].id,
            format!("{}:call_421522", second.id)
        );
        assert_eq!(second_detail.messages[0].content, "first");

        append_message(&db, &second.id, &colliding, None).unwrap();
        assert_eq!(
            get_session(&db, &second.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &second.id)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn append_message_does_not_duplicate_a_unique_failed_jsonl_leftover() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "leftover", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        let (record, _) = ui_to_record(&colliding);
        transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record)
            .unwrap();
        append_message(&db, &second.id, &colliding, None).unwrap();
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &second.id)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            get_session(&db, &second.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn restore_orphaned_session_remaps_ids_owned_by_another_session() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let second = create_session(&db, None, None, None, None, None).unwrap();
        let colliding = user_msg("call_421522", "orphan", "2026-09-16T15:42:41Z");
        append_message(&db, &first.id, &colliding, None).unwrap();
        let (record, _) = ui_to_record(&colliding);
        transcripts::append_message(db.data_dir(), &second.id, &second.created_at, &record)
            .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![second.id])
            .unwrap();
        assert!(restore_orphaned_session(&db, &second.id).unwrap());
        let restored = get_session(&db, &second.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 1);
        assert_eq!(
            restored.messages[0].id,
            format!("{}:call_421522", second.id)
        );
        assert_eq!(
            get_session(&db, &first.id).unwrap().unwrap().messages[0].id,
            "call_421522"
        );
    }

    #[test]
    fn user_attachments_roundtrip_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut user = user_msg("image-1", "这是什么", "2025-05-01T00:00:00Z");
        user.attachments = Some(vec![MessageAttachment {
            kind: "image".into(),
            name: "image.png".into(),
            reference: "attachments/abc123".into(),
            mime_type: Some("image/png".into()),
            size: Some(42),
        }]);

        append_message(&db, &session.id, &user, None).unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[0].attachments, user.attachments);
        assert_eq!(detail.messages[0].content, "这是什么");

        let record = transcripts::read_transcript(db.data_dir(), &session.id)
            .unwrap()
            .into_iter()
            .find(|record| record.id == user.id)
            .expect("attachment message record");
        let blocks = record.blocks;
        assert_eq!(blocks[1]["type"], "attachment");
        assert_eq!(blocks[1]["ref"], "attachments/abc123");
        assert!(blocks[1].get("data").is_none());
    }

    #[test]
    fn a_window_over_a_duplicated_id_stays_complete_and_reaches_the_head() {
        // Physical lines can exceed distinct messages: a retried append leaves
        // one id on two lines and reads dedupe keep-last. A window is therefore
        // allowed to return fewer messages than its limit, and what matters is
        // that paging still covers every message exactly once.
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..4 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index}"),
                    &format!("body {index}"),
                    "2025-05-01T00:00:00Z",
                ),
                None,
            )
            .unwrap();
        }
        // Duplicate an *older* line so the duplicate pair straddles a page edge.
        let (record, _) = ui_to_record(&user_msg("m1", "body 1 retried", "2025-05-01T00:00:01Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();

        let mut collected: Vec<String> = Vec::new();
        let mut before: Option<i64> = None;
        loop {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_around: None,
                    message_before: before,
                    message_limit: Some(2),
                    conversation_limit: None,
                    content_limit: None,
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
            let mut ids: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
            ids.append(&mut collected);
            collected = ids;
            let start = page.message_start.unwrap();
            if start == 0 || page.has_more_before != Some(true) {
                break;
            }
            before = Some(start);
        }
        // Every message stays reachable by paging, which is the guarantee that
        // matters: the pre-change clamp against `last_seq` dropped the newest
        // ones entirely.
        for id in ["m0", "m1", "m2", "m3"] {
            assert!(
                collected.iter().any(|seen| seen == id),
                "missing {id} in {collected:?}"
            );
        }
        // The retried line is physically last, so it is the newest line the tail
        // window returns; the keep-last content wins and the renderer merges the
        // two sightings of that id. A page is always internally deduplicated.
        let newest = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(2),
                conversation_limit: None,
                content_limit: None,
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        let newest_ids: Vec<&str> = newest.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(newest_ids, ["m3", "m1"]);
        assert_eq!(newest.messages[1].content, "body 1 retried");
        // An uncapped read still collapses the pair to one message.
        let whole = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(whole.messages.len(), 4);
    }

    #[test]
    fn bounded_reads_use_physical_line_positions_not_the_dedup_counter() {
        // A retried append leaves the same message id on two file lines. The
        // index counter (`last_seq`) counts it once, so a window clamped
        // against that counter cut one line short and hid the newest message.
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..4 {
            append_message(
                &db,
                &session.id,
                &user_msg(
                    &format!("m{index}"),
                    &format!("body {index}"),
                    "2025-05-01T00:00:00Z",
                ),
                None,
            )
            .unwrap();
        }
        // Append one line straight to the file, as a crash between the durable
        // file append and its index commit does. `last_seq` stays at 4 while the
        // file holds 5 message lines, and it never catches up.
        let (record, _) = ui_to_record(&user_msg("m4", "newest", "2025-05-01T00:00:04Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 4);

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(2),
                conversation_limit: None,
                content_limit: None,
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        // Clamping the window to `last_seq` used to cut the newest line off the
        // tail, so the message existed on disk but never reached the renderer.
        let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["m3", "m4"]);
        assert_eq!(page.has_more_before, Some(true));

        // Paging backwards from the reported start reaches the true head
        // without skipping a message.
        let mut seen: Vec<String> = page.messages.iter().map(|m| m.id.clone()).collect();
        let mut start = page.message_start.unwrap();
        while start > 0 {
            let older = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_around: None,
                    message_before: Some(start),
                    message_limit: Some(2),
                    conversation_limit: None,
                    content_limit: None,
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
            let mut ids: Vec<String> = older.messages.iter().map(|m| m.id.clone()).collect();
            ids.append(&mut seen);
            seen = ids;
            start = older.message_start.unwrap();
        }
        assert_eq!(seen, ["m0", "m1", "m2", "m3", "m4"]);
    }

    #[test]
    fn bounded_session_reads_page_history_and_cap_display_content() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m2", &"x".repeat(80_000), "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(1),
                conversation_limit: None,
                content_limit: Some(128),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.message_start, Some(1));
        assert_eq!(page.has_more_before, Some(true));
        assert_eq!(page.messages.len(), 1);
        assert!(page.messages[0].content.len() < 256);
        assert!(page.messages[0].content.contains("truncated for display"));

        let full = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(full.messages[1].content.len(), 80_000);
    }

    #[test]
    fn bounded_session_reads_keep_a_long_turn_together() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("request", "run", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        for index in 0..3 {
            let mut assistant = user_msg(
                &format!("assistant-{index}"),
                &format!("step {index}"),
                &format!("2025-05-01T00:00:0{}Z", index + 1),
            );
            assistant.role = "assistant".into();
            assistant.response_duration_ms = Some(1_000);
            append_message(&db, &session.id, &assistant, None).unwrap();
        }

        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: None,
                message_before: None,
                message_limit: Some(2),
                conversation_limit: None,
                content_limit: None,
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.message_start, Some(0));
        assert_eq!(page.has_more_before, Some(false));
        assert_eq!(page.messages.len(), 4);
    }

    #[test]
    fn assistant_thinking_roundtrips_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let assistant = UiMessage {
            display_truncated: false,
            id: "assistant-1".into(),
            turn_id: None,
            role: "assistant".into(),
            content: "final answer".into(),
            attachments: None,
            steering: None,
            created_at: "2025-05-01T00:00:01Z".into(),
            thinking: Some("first plan\nsecond plan".into()),
            status: Some("complete".into()),
            model_id: Some("model-1".into()),
            provider_id: Some("provider-1".into()),
            usage: Some(MessageUsage {
                input_tokens: 12,
                output_tokens: 34,
                cache_read_tokens: Some(2),
                cache_write_tokens: None,
                reasoning_tokens: Some(5),
                total_tokens: 48,
            }),
            response_duration_ms: Some(2_000),
            response_output_tokens: Some(34),
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            agent_name: None,
            hosted_search: None,
            provider_replay: None,
            session_message: None,
        };
        append_message(&db, &session.id, &assistant, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        let blocks = &records[0].blocks;
        assert_eq!(
            blocks[0],
            json!({
                "type": "thinking",
                "text": "first plan\nsecond plan"
            })
        );
        assert_eq!(
            blocks[1],
            json!({
                "type": "text",
                "text": "final answer"
            })
        );

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].thinking.as_deref(),
            Some("first plan\nsecond plan")
        );
        assert_eq!(detail.messages[0].content, "final answer");
        assert_eq!(detail.messages[0].model_id.as_deref(), Some("model-1"));
        assert_eq!(
            detail.messages[0].provider_id.as_deref(),
            Some("provider-1")
        );
        let usage = detail.messages[0].usage.as_ref().expect("usage");
        assert_eq!(usage.input_tokens, 12);
        assert_eq!(usage.output_tokens, 34);
        assert_eq!(usage.cache_read_tokens, Some(2));
        assert_eq!(usage.reasoning_tokens, Some(5));
        assert_eq!(usage.total_tokens, 48);
        assert_eq!(detail.messages[0].response_duration_ms, Some(2_000));
        assert_eq!(detail.messages[0].response_output_tokens, Some(34));
    }

    #[test]
    fn assistant_hosted_search_roundtrips_as_canonical_blocks() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let assistant = UiMessage {
            display_truncated: false,
            id: "assistant-search-1".into(),
            turn_id: None,
            role: "assistant".into(),
            content: "answer with sources".into(),
            attachments: None,
            steering: None,
            created_at: "2025-05-01T00:00:01Z".into(),
            thinking: None,
            status: Some("complete".into()),
            model_id: Some("model-1".into()),
            provider_id: Some("provider-1".into()),
            usage: None,
            response_duration_ms: None,
            response_output_tokens: None,
            error: None,
            revision_root_id: None,
            revision_count: None,
            active_revision: None,
            tool_name: None,
            tool_call_id: None,
            tool_status: None,
            tool_args: None,
            tool_result: None,
            tool_completed_at: None,
            tool_duration_ms: None,
            is_error: None,
            parent_tool_call_id: None,
            agent_name: None,
            hosted_search: Some(json!({
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "asterdesk release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "asterdesk release notes" }
                    }
                ]
            })),
            provider_replay: None,
            session_message: None,
        };
        append_message(&db, &session.id, &assistant, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        let blocks = &records[0].blocks;
        assert_eq!(
            blocks[0],
            json!({
                "type": "hostedSearch",
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "asterdesk release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "asterdesk release notes" }
                    }
                ]
            })
        );

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail.messages[0].hosted_search,
            Some(json!({
                "status": "completed",
                "rounds": [
                    {
                        "id": "srvtoolu_01",
                        "status": "completed",
                        "query": "asterdesk release notes",
                        "sources": [
                            { "url": "https://example.com/a", "title": "A" }
                        ]
                    }
                ],
                "replay": [
                    {
                        "type": "hostedSearch",
                        "phase": "server_tool_use",
                        "blockId": "srvtoolu_01",
                        "name": "web_search",
                        "input": { "query": "asterdesk release notes" }
                    }
                ]
            }))
        );
        // The additive block must not disturb text reconstruction.
        assert_eq!(detail.messages[0].content, "answer with sources");
    }

    #[test]
    fn assistant_provider_replay_survives_reopen_and_child_attribution() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pi.sqlite");
        let db = Database::open(&db_path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        // Unknown provider fields stay opaque: host-core never interprets them.
        let replay = json!({
            "providerId": "anthropic",
            "modelId": "claude-test",
            "blocks": [
                {
                    "type": "thinking",
                    "thinking": "opaque reasoning",
                    "signature": "sig-unknown-to-host"
                },
                {
                    "type": "provider_future_block",
                    "payload": { "nested": [1, true, null] }
                }
            ]
        });
        // Incoming JSON, not a Rust literal: the optional field must survive
        // deserialization and the canonical block write.
        let child: UiMessage = serde_json::from_value(json!({
            "id": "assistant-child-replay",
            "role": "assistant",
            "content": "subagent answer",
            "createdAt": "2025-05-01T00:00:01Z",
            "status": "complete",
            "parentToolCallId": "tool-call-1",
            "agentName": "researcher",
            "providerReplay": replay,
        }))
        .unwrap();
        append_message(&db, &session.id, &child, None).unwrap();

        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        let blocks = records[0].blocks.as_array().unwrap();
        let replay_block = blocks
            .iter()
            .find(|block| block.get("type").and_then(Value::as_str) == Some("providerReplay"))
            .expect("provider replay must be persisted as a canonical block");
        assert_eq!(
            replay_block,
            &json!({ "type": "providerReplay", "replay": replay })
        );

        drop(db);
        let reopened = Database::open(&db_path).unwrap();
        let records = transcripts::read_transcript(reopened.data_dir(), &session.id).unwrap();
        assert_eq!(records.len(), 1);
        assert!(records[0]
            .blocks
            .as_array()
            .unwrap()
            .iter()
            .any(|block| block.get("type").and_then(Value::as_str) == Some("providerReplay")));
        let detail = get_session(&reopened, &session.id).unwrap().unwrap();
        let child = &detail.messages[0];
        assert_eq!(child.parent_tool_call_id.as_deref(), Some("tool-call-1"));
        assert_eq!(child.agent_name.as_deref(), Some("researcher"));
        assert_eq!(child.content, "subagent answer");
        assert_eq!(child.provider_replay, Some(replay.clone()));

        // Canonical getMessage keeps the opaque payload byte-for-byte.
        let message = get_session_message(&reopened, &session.id, "assistant-child-replay")
            .unwrap()
            .unwrap();
        assert_eq!(message.provider_replay, Some(replay.clone()));
        assert_eq!(message.content, "subagent answer");

        // Canonical getContext reconstructs the same opaque payload, including
        // the subagent attribution.
        let context = get_session_context(&reopened, &session.id)
            .unwrap()
            .unwrap();
        let context_child = context
            .messages
            .iter()
            .find(|message| message.id == "assistant-child-replay")
            .unwrap();
        assert_eq!(context_child.provider_replay, Some(replay.clone()));
        assert_eq!(
            context_child.parent_tool_call_id.as_deref(),
            Some("tool-call-1")
        );
        // A capped transcript page omits the runtime-only field; the canonical
        // read above still carries it and no visible text is lost.
        let page = get_session_with_options(
            &reopened,
            &session.id,
            SessionReadOptions {
                content_limit: Some(128),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.messages[0].provider_replay, None);
        assert_eq!(page.messages[0].content, "subagent answer");
        // Omission is a display projection, not truncation of visible text.
        assert!(!page.messages[0].display_truncated);
    }

    #[test]
    fn provider_replay_is_assistant_only_and_missing_metadata_degrades_to_none() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let user: UiMessage = serde_json::from_value(json!({
            "id": "user-replay",
            "role": "user",
            "content": "question",
            "createdAt": "2025-05-01T00:00:00Z",
            "providerReplay": { "blocks": [{ "type": "text", "text": "runtime only" }] },
        }))
        .unwrap();
        append_message(&db, &session.id, &user, None).unwrap();
        let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
        assert!(records[0]
            .blocks
            .as_array()
            .unwrap()
            .iter()
            .all(|block| { block.get("type").and_then(Value::as_str) != Some("providerReplay") }));
        assert_eq!(
            get_session_message(&db, &session.id, "user-replay")
                .unwrap()
                .unwrap()
                .provider_replay,
            None
        );

        // A row without the optional field is unchanged, and None is not
        // serialized into the wire shape.
        let plain = role_msg("assistant-plain", "assistant", "plain answer");
        assert_eq!(plain.provider_replay, None);
        assert!(serde_json::to_value(&plain)
            .unwrap()
            .get("providerReplay")
            .is_none());
        append_message(&db, &session.id, &plain, None).unwrap();
        let stored = get_session_message(&db, &session.id, "assistant-plain")
            .unwrap()
            .unwrap();
        assert_eq!(stored.provider_replay, None);
        assert_eq!(stored.content, "plain answer");

        // A legacy/malformed block without `replay` reads as absent.
        let mut empty = ui_to_record(&role_msg("assistant-empty", "assistant", "x")).0;
        empty.blocks = json!([
            { "type": "providerReplay" },
            { "type": "text", "text": "x" }
        ]);
        assert_eq!(record_to_ui(empty).provider_replay, None);

        // Unknown keys around a valid payload are ignored by the canonical read.
        let mut extra = ui_to_record(&role_msg("assistant-extra", "assistant", "y")).0;
        extra.blocks = json!([
            { "type": "providerReplay", "replay": { "blocks": [] }, "futureKey": true },
            { "type": "text", "text": "y" }
        ]);
        assert_eq!(
            record_to_ui(extra).provider_replay,
            Some(json!({ "blocks": [] }))
        );
    }

    #[test]
    fn assistant_error_roundtrips_in_message_metadata() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut assistant = user_msg("assistant-error", "", "2025-05-01T00:00:01Z");
        assistant.role = "assistant".into();
        assistant.status = Some("error".into());
        assistant.is_error = Some(true);
        assistant.error = Some(json!({
            "code": "MODEL_NOT_CONFIGURED",
            "message": "404: model not found",
            "retriable": false
        }));

        append_message(&db, &session.id, &assistant, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        let restored = &detail.messages[0];

        assert_eq!(restored.status.as_deref(), Some("error"));
        assert_eq!(restored.is_error, Some(true));
        assert_eq!(restored.error, assistant.error);
    }

    #[test]
    fn import_and_replace_preserve_thinking() {
        let db = test_db();
        let summary = SessionSummary {
            personal_assistant: false,
            id: "thinking-import".into(),
            title: "Thinking".into(),
            message_count: 0,
            project_path: None,
            model_id: None,
            provider_id: None,
            mode: "agent".into(),
            thinking_level: "medium".into(),
            permission_mode: "inherit".into(),
            side_ask_parent: None,
            fast_mode: false,
            created_at: "2025-01-01T00:00:00Z".into(),
            updated_at: "2025-01-01T00:00:00Z".into(),
        };
        let mut message = user_msg("m1", "prompt", "2025-01-01T00:00:01Z");
        message.role = "assistant".into();
        message.thinking = Some("persist me".into());
        assert!(import_session(&db, &summary, &[message.clone()]).unwrap());
        let detail = get_session(&db, &summary.id).unwrap().unwrap();
        assert_eq!(detail.summary.thinking_level, "medium");
        assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));

        let session = create_session(&db, None, None, None, None, None).unwrap();
        message.id = "m2".into();
        replace_messages(&db, &session.id, &[message]).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[0].thinking.as_deref(), Some("persist me"));
    }

    #[test]
    fn transcript_survives_reopen_from_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "durable", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        assert!(transcript.exists());

        drop(db);
        let db = Database::open(&path).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "durable");
    }

    #[test]
    fn delete_session_removes_transcript_files() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let root = user_msg("m1", "x", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "m1", &[root], true).unwrap();
        let transcript = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let revisions = transcripts::revisions_path(db.data_dir(), &session.id).unwrap();
        assert!(transcript.exists());
        assert!(revisions.exists());

        assert!(delete_session(&db, &session.id).unwrap());
        assert!(!transcript.exists());
        assert!(!revisions.exists());
    }

    #[test]
    fn missing_session_row_is_restored_from_transcript() {
        let db = test_db();
        let session = create_session(&db, Some("Keep me".into()), None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello world", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "second", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        assert!(get_session(&db, &session.id).unwrap().is_none());

        assert!(restore_orphaned_session(&db, &session.id).unwrap());
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 2);
        assert_eq!(restored.messages[0].content, "hello world");
        assert_eq!(restored.summary.title, "hello world");
        assert_eq!(restored.summary.message_count, 2);
        assert!(!restore_orphaned_session(&db, &session.id).unwrap());
    }

    #[test]
    fn recover_orphaned_sessions_restores_transcript_files_without_rows() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "keep", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        assert_eq!(recover_orphaned_sessions(&db).unwrap(), 1);
        assert!(get_session(&db, &session.id).unwrap().is_some());
        assert_eq!(recover_orphaned_sessions(&db).unwrap(), 0);
    }

    #[test]
    fn append_recreates_a_missing_session_row_so_the_outbox_can_drain() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "first", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id = ?1", params![session.id])
            .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "queued", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 2);
        assert_eq!(restored.messages[1].content, "queued");
    }

    #[test]
    fn append_creates_a_stub_session_when_the_transcript_is_also_gone() {
        let db = test_db();
        let id = "11111111-2222-4333-8444-555555555555";
        append_message(
            &db,
            id,
            &user_msg("u1", "from outbox", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let restored = get_session(&db, id).unwrap().unwrap();
        assert_eq!(restored.summary.title, "Recovered session");
        assert_eq!(restored.messages[0].content, "from outbox");
    }

    #[test]
    fn get_session_dedupes_retried_file_lines_keep_last() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "old", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        // Simulate a retried append whose first file line lost its index
        // transaction: the same id lands twice and the newest line wins.
        let (record, _) = ui_to_record(&user_msg("m1", "new", "2025-05-01T00:00:01Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &record)
            .unwrap();

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "new");
    }

    #[test]
    fn assistant_withdrawal_is_latest_idle_and_preserves_earlier_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, text) in [
            ("first", "Earlier context"),
            ("last", "Question to withdraw"),
        ] {
            append_message(
                &db,
                &session.id,
                &user_msg(id, text, "2025-05-01T00:00:00Z"),
                None,
            )
            .unwrap();
        }
        assert!(withdraw_assistant_round(&db, &session.id, "last").is_err());
        crate::assistant_identity::register(&db, &session.id).unwrap();
        assert!(withdraw_assistant_round(&db, &session.id, "first").is_err());
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(withdraw_assistant_round(&db, &session.id, "last").is_err());
        end_turn(&db, &turn, "completed", None, None, false).unwrap();
        withdraw_assistant_round(&db, &session.id, "last").unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].id, "first");
        assert!(withdraw_assistant_round(&db, &session.id, "last").is_err());
        let mut attached = user_msg("attached", "Question", "2025-05-01T00:00:01Z");
        attached.attachments = Some(vec![MessageAttachment {
            kind: "file".into(),
            name: "note.txt".into(),
            reference: "note.txt".into(),
            mime_type: None,
            size: None,
        }]);
        append_message(&db, &session.id, &attached, None).unwrap();
        assert!(withdraw_assistant_round(&db, &session.id, "attached").is_err());
    }

    #[test]
    fn replace_messages_resets_stream() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("a", "one", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("b", "two", "2025-05-01T00:00:01Z"),
            None,
        )
        .unwrap();
        replace_messages(
            &db,
            &session.id,
            &[user_msg("c", "compacted", "2025-05-01T00:00:02Z")],
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].content, "compacted");
        // Appending after replace continues from the new stream head.
        append_message(
            &db,
            &session.id,
            &user_msg("d", "next", "2025-05-01T00:00:03Z"),
            None,
        )
        .unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].content, "next");
    }

    #[test]
    fn fork_session_clones_active_transcript_and_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let source = create_session_with_thinking(
            &db,
            Some("Source".into()),
            Some("chat".into()),
            Some("provider-1".into()),
            Some("model-1".into()),
            Some("/tmp/project".into()),
            Some("high".into()),
        )
        .unwrap();
        configure_session_with_thinking(
            &db,
            &source.id,
            "chat",
            Some("provider-1"),
            Some("model-1"),
            Some("high"),
            Some("auto"),
        )
        .unwrap();

        let mut user = user_msg("user-1", "fork this", "2025-05-01T00:00:00Z");
        user.revision_root_id = Some("user-1".into());
        user.revision_count = Some(2);
        user.active_revision = Some(2);
        let mut tool = user_msg("tool-1", "ok", "2025-05-01T00:00:01Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Read".into());
        tool.tool_call_id = Some("call-1".into());
        tool.tool_status = Some("success".into());
        append_message(&db, &source.id, &user, None).unwrap();
        append_message(&db, &source.id, &tool, None).unwrap();
        save_message_revision(&db, &source.id, "user-1", &[user.clone()], true).unwrap();

        let ForkSessionResult::Created(fork) =
            fork_session_through(&db, &source.id, Some("Source (branch)"), None).unwrap()
        else {
            panic!("expected forked session");
        };
        let source_after = get_session(&db, &source.id).unwrap().unwrap();

        assert_ne!(fork.summary.id, source.id);
        assert_eq!(fork.summary.title, "Source (branch)");
        assert_eq!(fork.summary.project_path, source.project_path);
        assert_eq!(fork.summary.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(fork.summary.model_id.as_deref(), Some("model-1"));
        assert_eq!(fork.summary.mode, "plan");
        assert_eq!(fork.summary.thinking_level, "high");
        assert_eq!(fork.summary.permission_mode, "auto");
        assert_eq!(fork.messages.len(), 2);
        assert_eq!(source_after.messages[0].id, "user-1");
        assert_eq!(
            source_after.messages[1].tool_call_id.as_deref(),
            Some("call-1")
        );
        assert_ne!(fork.messages[0].id, source_after.messages[0].id);
        assert_ne!(fork.messages[1].id, source_after.messages[1].id);
        assert_ne!(
            fork.messages[1].tool_call_id,
            source_after.messages[1].tool_call_id
        );
        assert_eq!(fork.messages[0].content, "fork this");
        assert_eq!(fork.messages[0].revision_root_id, None);
        assert_eq!(fork.messages[0].revision_count, None);
        assert_eq!(fork.messages[0].active_revision, None);
        assert!(list_message_revisions(&db, &fork.summary.id, "user-1")
            .unwrap()
            .is_empty());
        assert!(
            !transcripts::revisions_path(db.data_dir(), &fork.summary.id)
                .unwrap()
                .exists()
        );
        assert!(search_messages(&db, "fork", 10)
            .unwrap()
            .iter()
            .any(|hit| hit.session_id == fork.summary.id));

        append_message(
            &db,
            &fork.summary.id,
            &user_msg("child-only", "continue here", "2025-05-01T00:00:02Z"),
            None,
        )
        .unwrap();
        // The fork now owns an independent planning task. Explicit cancellation
        // is required before replacing its mode with an ordinary Agent session.
        let owner = crate::plans::PlanManager
            .task_slot(&db, &fork.summary.id)
            .unwrap()
            .unwrap();
        crate::plans::PlanManager
            .cancel_task(&db, &fork.summary.id, &owner.id, owner.version)
            .unwrap();
        configure_session_with_thinking(
            &db,
            &fork.summary.id,
            "agent",
            Some("provider-2"),
            Some("model-2"),
            Some("off"),
            Some("ask"),
        )
        .unwrap();
        let source_final = get_session(&db, &source.id).unwrap().unwrap();
        let fork_final = get_session(&db, &fork.summary.id).unwrap().unwrap();
        assert_eq!(source_final.messages.len(), 2);
        assert_eq!(source_final.summary.mode, "plan");
        assert_eq!(source_final.summary.model_id.as_deref(), Some("model-1"));
        assert_eq!(fork_final.messages.len(), 3);
        assert_eq!(fork_final.summary.mode, "agent");
        assert_eq!(fork_final.summary.model_id.as_deref(), Some("model-2"));
        assert_eq!(fork_final.summary.thinking_level, "off");
        assert_eq!(fork_final.summary.permission_mode, "ask");

        drop(db);
        let db = Database::open(&path).unwrap();
        let source_reopened = get_session(&db, &source.id).unwrap().unwrap();
        let fork_reopened = get_session(&db, &fork.summary.id).unwrap().unwrap();
        assert_eq!(source_reopened.messages.len(), 2);
        assert_eq!(fork_reopened.messages.len(), 3);
        assert_eq!(fork_reopened.messages[2].content, "continue here");

        assert!(matches!(
            fork_session_through(&db, "missing", None, None).unwrap(),
            ForkSessionResult::NotFound
        ));
        let turn = begin_turn(&db, &source.id, None, None).unwrap();
        assert!(matches!(
            fork_session_through(&db, &source.id, None, None).unwrap(),
            ForkSessionResult::Busy
        ));
        end_turn(&db, &turn, "aborted", None, None, false).unwrap();
        delete_session(&db, &source.id).unwrap();
        assert!(get_session(&db, &source.id).unwrap().is_none());
        assert_eq!(
            get_session(&db, &fork.summary.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            3
        );
    }

    #[test]
    fn message_scoped_fork_stops_at_selected_assistant_response() {
        let db = test_db();
        let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
        let mut assistant_a = user_msg("assistant-a", "first response", "2025-05-01T00:00:01Z");
        assistant_a.role = "assistant".into();
        let mut assistant_b = user_msg("assistant-b", "second response", "2025-05-01T00:00:03Z");
        assistant_b.role = "assistant".into();
        for message in [
            user_msg("user-a", "first prompt", "2025-05-01T00:00:00Z"),
            assistant_a,
            user_msg("user-b", "second prompt", "2025-05-01T00:00:02Z"),
            assistant_b,
        ] {
            append_message(&db, &source.id, &message, None).unwrap();
        }

        let ForkSessionResult::Created(fork) = fork_session_through(
            &db,
            &source.id,
            Some("Response branch"),
            Some("assistant-a"),
        )
        .unwrap() else {
            panic!("expected message-scoped fork");
        };

        assert_eq!(fork.messages.len(), 2);
        assert_eq!(fork.messages[0].content, "first prompt");
        assert_eq!(fork.messages[1].content, "first response");
        assert_ne!(fork.messages[1].id, "assistant-a");
        assert_eq!(
            get_session(&db, &source.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            4
        );
        assert!(matches!(
            fork_session_through(&db, &source.id, None, Some("missing")).unwrap(),
            ForkSessionResult::NotFound
        ));
    }

    #[test]
    fn side_ask_fork_persists_parent_provenance() {
        let db = test_db();
        let source = create_session(&db, Some("Source".into()), None, None, None, None).unwrap();
        let mut assistant = user_msg("assistant-a", "source answer", "2025-05-01T00:00:01Z");
        assistant.role = "assistant".into();
        append_message(&db, &source.id, &assistant, None).unwrap();
        let parent = json!({
            "sessionId": source.id,
            "messageId": "assistant-a",
            "question": "What does this mean?",
            "selectedText": "source"
        });
        let ForkSessionResult::Created(fork) = fork_session_through_with_side_ask(
            &db,
            &source.id,
            Some("SideAsk"),
            Some("assistant-a"),
            Some(&parent),
        )
        .unwrap() else {
            panic!("expected SideAsk fork");
        };

        assert_eq!(fork.summary.side_ask_parent.as_ref(), Some(&parent));
        let restored = get_session(&db, &fork.summary.id).unwrap().unwrap();
        assert_eq!(restored.summary.side_ask_parent.as_ref(), Some(&parent));
        assert_eq!(
            list_sessions(&db)
                .unwrap()
                .into_iter()
                .find(|session| session.id == fork.summary.id)
                .and_then(|session| session.side_ask_parent),
            Some(parent),
        );
    }

    #[test]
    fn fork_long_history_keeps_durable_checkpoints_but_reads_one_source_and_one_page() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let source = create_session_with_options(
            &db,
            SessionCreateOptions {
                title: Some("Long source".into()),
                provider_id: Some("provider-1".into()),
                model_id: Some("model-1".into()),
                thinking_level: Some("high".into()),
                permission_mode: Some("auto".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let mut messages = Vec::new();
        let mut checkpoints = Vec::new();
        for index in 0..128 {
            let user = user_msg(&format!("u-{index}"), "prompt", "2026-07-28T00:00:00Z");
            let mut tool = user_msg(
                &format!("t-{index}"),
                &"x".repeat(8192),
                "2026-07-28T00:00:01Z",
            );
            tool.role = "tool".into();
            tool.tool_name = Some("Read".into());
            tool.tool_call_id = Some(format!("call-{index}"));
            tool.tool_result = Some(json!({"text":"y".repeat(8192)}));
            let mut assistant = user_msg(&format!("a-{index}"), "answer", "2026-07-28T00:00:02Z");
            assistant.role = "assistant".into();
            let mut cp = checkpoint(&user.id, &assistant.id);
            cp.retained_tail =
                Some(json!([{"toolCallId":format!("call-{index}"), "content":"z".repeat(16384)}]));
            checkpoints.push(cp);
            messages.extend([user, tool, assistant]);
        }
        replace_messages(&db, &source.id, &messages).unwrap();
        save_message_revision(&db, &source.id, "u-0", &messages[..3], true).unwrap();
        let mut records: Vec<_> = messages
            .iter()
            .map(|message| ui_to_record(message).0)
            .collect();
        records[0].meta =
            Some(json!({"revisionRootId":"u-0", "revisionCount":2, "activeRevision":2}));
        records[0].blocks.as_array_mut().unwrap().push(json!({
            "type":"attachment", "kind":"image", "name":"image.png", "ref":"synthetic/image.png", "mimeType":"image/png"
        }));
        transcripts::write_transcript_with_compactions(
            db.data_dir(),
            &source.id,
            &source.created_at,
            &records,
            &checkpoints,
        )
        .unwrap();
        invalidate_transcript_layout(&source.id);
        let source_path = transcripts::transcript_path(db.data_dir(), &source.id).unwrap();
        let source_bytes = std::fs::read(&source_path).unwrap();
        let revision_path = transcripts::revisions_path(db.data_dir(), &source.id).unwrap();
        let revision_bytes = std::fs::read(&revision_path).unwrap();
        let source_summary =
            serde_json::to_value(get_session_summary(&db, &source.id).unwrap()).unwrap();

        // Reproduce only the old source-read sequence, on synthetic data. Count
        // canonical passes/bytes deterministically rather than asserting timing.
        transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.set((0, 0)));
        drop(get_session(&db, &source.id).unwrap());
        drop(transcripts::read_transcript(db.data_dir(), &source.id).unwrap());
        drop(transcripts::read_compactions(db.data_dir(), &source.id).unwrap());
        let old_io = transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.get());
        assert_eq!(old_io, (3, source_bytes.len() * 3));
        let options = SessionReadOptions {
            conversation_limit: Some(10),
            history_byte_budget: Some(512 * 1024),
            history_record_budget: Some(256),
            content_limit: Some(65536),
            tool_content_limit: Some(4096),
            ..Default::default()
        };
        let parent = json!({"sessionId":source.id,"messageId":"a-127","question":"why?"});
        transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.set((0, 0)));
        transcripts::INDEXED_MESSAGE_READS.with(|count| count.set(0));
        transcripts::INDEXED_CHECKPOINT_READS.with(|count| count.set(0));
        let started = std::time::Instant::now();
        let ForkSessionResult::Created(page) = fork_session_through_with_side_ask_options(
            &db,
            &source.id,
            None,
            None,
            Some(&parent),
            Some(options.clone()),
        )
        .unwrap() else {
            panic!("expected paged fork")
        };
        let elapsed = started.elapsed();
        let new_io = transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.get());
        assert_eq!(new_io, (1, source_bytes.len()));
        // Existing byte accounting includes trailing checkpoint lines, so this
        // checkpoint-heavy tail keeps one complete conversation, not ten.
        assert_eq!(
            transcripts::INDEXED_MESSAGE_READS.with(|count| count.get()),
            3
        );
        assert_eq!(
            transcripts::INDEXED_CHECKPOINT_READS.with(|count| count.get()),
            1
        );
        assert_eq!(page.messages.len(), 3);
        assert_eq!(page.summary.message_count, 384);
        assert_eq!(page.message_start, Some(381));
        assert_eq!(page.message_end, Some(384));
        assert_eq!(page.has_more_before, Some(true));
        assert_eq!(page.has_more_after, Some(false));
        assert_eq!(page.summary.side_ask_parent, Some(parent));
        assert_eq!(page.summary.provider_id, source.provider_id);
        assert_eq!(page.summary.model_id, source.model_id);
        assert_eq!(page.summary.thinking_level, source.thinking_level);
        assert_eq!(page.summary.permission_mode, source.permission_mode);
        assert!(page
            .messages
            .iter()
            .any(|message| message.display_truncated));
        assert_eq!(page.compactions.len(), 128);
        assert!(page.compactions[..127]
            .iter()
            .all(|cp| cp.retained_tail.is_none()));
        assert!(page.compactions[127].retained_tail.is_some());
        let response_bytes = serde_json::to_vec(&page).unwrap().len();
        eprintln!("synthetic fork: 384 messages/128 checkpoints, canonical source I/O {old_io:?} -> {new_io:?}, response {response_bytes} bytes, elapsed {elapsed:?}");
        assert!(response_bytes < 512 * 1024);

        let child =
            transcripts::read_transcript_with_compactions(db.data_dir(), &page.summary.id).unwrap();
        assert_eq!(child.messages.len(), records.len());
        assert_eq!(child.compactions.len(), 128);
        for (index, (original, copied)) in records.iter().zip(&child.messages).enumerate() {
            assert_ne!(copied.id, original.id);
            let mut expected = original.clone();
            expected.id = copied.id.clone();
            if index == 0 {
                expected.meta = None;
            }
            if index % 3 == 1 {
                let call = &copied.blocks[0]["callId"];
                assert_ne!(call, &original.blocks[0]["callId"]);
                expected.blocks[0]["callId"] = call.clone();
            }
            assert_eq!(
                serde_json::to_value(copied).unwrap(),
                serde_json::to_value(expected).unwrap()
            );
        }
        for (index, cp) in child.compactions.iter().enumerate() {
            let mut expected = checkpoints[index].clone();
            assert_ne!(cp.id, expected.id);
            expected.id = cp.id.clone();
            expected.first_kept_message_id = Some(child.messages[index * 3].id.clone());
            expected.through_message_id = child.messages[index * 3 + 2].id.clone();
            expected.retained_tail.as_mut().unwrap()[0]["toolCallId"] =
                child.messages[index * 3 + 1].blocks[0]["callId"].clone();
            assert_eq!(
                serde_json::to_value(cp).unwrap(),
                serde_json::to_value(expected).unwrap()
            );
        }
        assert!(
            !transcripts::revisions_path(db.data_dir(), &page.summary.id)
                .unwrap()
                .exists()
        );
        let context = get_session_context(&db, &page.summary.id).unwrap().unwrap();
        assert_eq!(
            context.compaction.unwrap().retained_tail,
            child.compactions.last().unwrap().retained_tail
        );
        let ForkSessionResult::Created(early) = fork_session_through_with_side_ask_options(
            &db,
            &source.id,
            None,
            Some("a-2"),
            None,
            Some(options.clone()),
        )
        .unwrap() else {
            panic!("expected early fork")
        };
        let prefix =
            transcripts::read_transcript_with_compactions(db.data_dir(), &early.summary.id)
                .unwrap();
        assert_eq!((prefix.messages.len(), prefix.compactions.len()), (9, 3));
        for (index, cp) in prefix.compactions.iter().enumerate() {
            assert_eq!(cp.through_message_id, prefix.messages[index * 3 + 2].id);
        }
        let count = list_sessions(&db).unwrap().len();
        let files = || {
            let mut names: Vec<_> = std::fs::read_dir(source_path.parent().unwrap())
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect();
            names.sort();
            names
        };
        let before_files = files();
        assert!(matches!(
            fork_session_through_with_side_ask_options(
                &db,
                &source.id,
                None,
                Some("missing"),
                None,
                Some(options.clone()),
            )
            .unwrap(),
            ForkSessionResult::NotFound
        ));
        // Fail after partial child indexing, not before the copy starts.
        db.conn()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_fork_index BEFORE INSERT ON messages
            WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'injected fork index failure'); END;",
            )
            .unwrap();
        assert!(fork_session_through_with_side_ask_options(
            &db,
            &source.id,
            None,
            None,
            None,
            Some(options),
        )
        .is_err());
        assert_eq!(list_sessions(&db).unwrap().len(), count);
        assert_eq!(files(), before_files);
        assert_eq!(std::fs::read(&source_path).unwrap(), source_bytes);
        assert_eq!(std::fs::read(&revision_path).unwrap(), revision_bytes);
        assert_eq!(
            serde_json::to_value(get_session_summary(&db, &source.id).unwrap()).unwrap(),
            source_summary
        );
    }

    #[test]
    fn turns_lifecycle() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let ended = end_turn(
            &db,
            &turn,
            "completed",
            None,
            Some(&json!({ "inputTokens": 10, "outputTokens": 20 })),
            true,
        )
        .unwrap();
        assert!(ended.updated);
        assert_eq!(ended.notification.unwrap().kind, "task.completed");
        // Ending twice is a no-op.
        let duplicate = end_turn(&db, &turn, "completed", None, None, true).unwrap();
        assert!(!duplicate.updated);
        assert!(duplicate.notification.is_none());
        let (status, input, output): (String, i64, i64) = db
            .conn()
            .query_row(
                "SELECT status, input_tokens, output_tokens FROM turns WHERE id = ?1",
                params![turn],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "completed");
        assert_eq!((input, output), (10, 20));
    }

    #[test]
    fn begin_turn_rejects_a_second_running_turn_with_agent_busy() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let first = begin_turn(&db, &session.id, None, None).unwrap();

        let error = begin_turn(&db, &session.id, None, None).unwrap_err();
        assert_eq!(error.to_string(), "AGENT_BUSY");

        end_turn(&db, &first, "aborted", None, None, false).unwrap();
        assert!(begin_turn(&db, &session.id, None, None).is_ok());
    }

    #[test]
    fn move_session_project_reassigns_only_the_project_and_rejects_running_turns() {
        let db = test_db();
        let source = std::env::temp_dir().join(format!("pi-move-source-{}", Uuid::new_v4()));
        let target = std::env::temp_dir().join(format!("pi-move-target-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&source).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        let session = create_session(
            &db,
            Some("Move me".into()),
            Some("agent".into()),
            Some("provider".into()),
            Some("model".into()),
            Some(source.to_string_lossy().to_string()),
        )
        .unwrap();

        // The host stores the same canonical spelling it derives here: resolved,
        // with forward slashes.
        let target_path = crate::db::canonical_project_path(&target.to_string_lossy())
            .expect("canonical project path");
        let moved = move_session_project(&db, &session.id, &target.to_string_lossy()).unwrap();
        let MoveSessionProjectResult::Moved(summary) = moved else {
            panic!("an idle session must move to the requested project");
        };
        assert_eq!(summary.project_path.as_deref(), Some(target_path.as_str()));
        // Title, provider, model, and message count stay with the session.
        assert_eq!(summary.title, "Move me");
        assert_eq!(summary.provider_id.as_deref(), Some("provider"));
        assert_eq!(summary.model_id.as_deref(), Some("model"));
        assert_eq!(summary.message_count, 0);

        // A running turn blocks the move so the live agent cannot switch
        // instruction roots mid-turn.
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(matches!(
            move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::Busy
        ));
        end_turn(&db, &turn, "aborted", None, None, false).unwrap();
        assert!(matches!(
            move_session_project(&db, &session.id, &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::Moved(_)
        ));

        assert!(matches!(
            move_session_project(&db, "missing-session", &source.to_string_lossy()).unwrap(),
            MoveSessionProjectResult::NotFound
        ));
        assert!(move_session_project(&db, &session.id, "   ").is_err());
    }

    #[test]
    fn aborted_turn_does_not_create_notification() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let ended = end_turn(&db, &turn, "aborted", None, None, true).unwrap();

        assert!(ended.updated);
        assert!(ended.notification.is_none());
        let notification_count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap();
        assert_eq!(notification_count, 0);
    }

    #[test]
    fn visible_turn_does_not_create_notification() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let ended = end_turn(&db, &turn, "completed", None, None, false).unwrap();

        assert!(ended.updated);
        assert!(ended.notification.is_none());
        let (status, notification_count): (String, i64) = db
            .conn()
            .query_row(
                "SELECT t.status, COUNT(n.id)
                 FROM turns t
                 LEFT JOIN notifications n ON n.turn_id = t.id
                 WHERE t.id = ?1
                 GROUP BY t.status",
                params![turn],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, "completed");
        assert_eq!(notification_count, 0);
    }

    #[test]
    fn search_finds_cjk_and_short_queries() {
        let db = test_db();
        let session = create_session(&db, Some("重构".into()), None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("m1", "帮我重构数据库结构", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let hits = search_messages(&db, "数据库", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, session.id);
        // 2-char query falls back to LIKE.
        let hits = search_messages(&db, "重构", 10).unwrap();
        assert_eq!(hits.len(), 1);
        // Deleting the session clears the index (cascade + FTS trigger).
        delete_session(&db, &session.id).unwrap();
        assert!(search_messages(&db, "数据库", 10).unwrap().is_empty());
    }

    #[test]
    fn save_and_activate_message_revision() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let user = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        let mut a1 = user_msg("a1", "first", "2025-05-01T00:00:01Z");
        a1.role = "assistant".into();
        let mut a2 = user_msg("a2", "second", "2025-05-01T00:00:02Z");
        a2.role = "assistant".into();
        let branch1 = vec![user.clone(), a1.clone()];
        let branch2 = vec![user.clone(), a2.clone()];
        let r1 = save_message_revision(&db, &session.id, "u1", &branch1, true).unwrap();
        assert_eq!(r1.revision_index, 1);
        let r2 = save_message_revision(&db, &session.id, "u1", &branch2, true).unwrap();
        assert_eq!(r2.revision_index, 2);
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|r| r.revision_index == 1 && !r.is_active));
        assert!(listed.iter().any(|r| r.revision_index == 2 && r.is_active));
        let activated = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(activated.len(), 2);
        assert_eq!(activated[1].content, "first");
        assert_eq!(activated[0].revision_root_id.as_deref(), Some("u1"));
        assert_eq!(activated[0].active_revision, Some(1));
        assert_eq!(activated[0].revision_count, Some(2));
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages[1].content, "first");
        assert_eq!(detail.messages[0].active_revision, Some(1));
        assert_eq!(detail.messages[0].revision_count, Some(2));

        // Switching forward restores the second branch and keeps the family key.
        let activated2 = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(activated2[1].content, "second");
        assert_eq!(activated2[0].active_revision, Some(2));
        assert_eq!(activated2[0].revision_root_id.as_deref(), Some("u1"));
    }

    #[test]
    fn save_active_branch_revision_keeps_a_message_appended_after_its_read() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        // Regenerate archived the discarded original branch as revision 1 and
        // stamped the rewritten prompt as revision 2 of the same family.
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        let mut discarded_answer = user_msg("a1", "the discarded answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        discarded.revision_root_id = Some("u1".into());
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut tool = user_msg("t1", "ran a command", "2025-05-01T00:00:01Z");
        tool.role = "assistant".into();
        append_message(&db, &session.id, &tool, Some(&turn)).unwrap();

        // The turn's final assistant message lands while the archive is already
        // in flight — the case that used to lose it to a stale rewrite.
        let mut answer = user_msg("a9", "the finished answer", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .expect("a revision-bearing root is archived");
        assert!(saved.archived);
        assert_eq!(saved.root_user_id, "u1");
        assert_eq!(saved.active_revision, 2);

        // Nothing was dropped, and the pager stamp landed on the root.
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u2", "t1", "a9"],
        );
        assert_eq!(detail.messages[0].revision_count, Some(2));
        assert_eq!(detail.messages[0].active_revision, Some(2));
        assert_eq!(detail.messages[0].revision_root_id.as_deref(), Some("u1"));

        // The archived branch carries the final answer, so switching back to it
        // later restores a complete turn.
        let branch = transcripts::read_revision(db.data_dir(), &session.id, "u1", 2)
            .unwrap()
            .expect("branch payload");
        assert_eq!(branch.messages.last().unwrap().id, "a9");

        // A one-line stamp must not reseat the index: seq order and the owning
        // turn stay intact.
        let rows: Vec<(String, i64, Option<String>)> = {
            let conn = db.conn();
            let mut stmt = conn
                .prepare("SELECT id, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq")
                .unwrap();
            let mapped = stmt
                .query_map(params![session.id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .unwrap();
            mapped.map(|row| row.unwrap()).collect()
        };
        assert_eq!(
            rows,
            vec![
                ("u2".to_string(), 0, Some(turn.clone())),
                ("t1".to_string(), 1, Some(turn.clone())),
                ("a9".to_string(), 2, Some(turn.clone())),
            ],
        );
    }

    #[test]
    fn save_active_branch_revision_is_none_without_regenerate_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.set((0, 0)));
        assert!(save_active_branch_revision(&db, &session.id)
            .unwrap()
            .is_none());
        assert_eq!(
            transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.get()),
            (0, 0)
        );
        assert!(list_message_revisions(&db, &session.id, "u1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn save_active_branch_revision_restamps_an_already_archived_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(!saved.archived, "revision 1 is already on disk");
        assert_eq!(saved.revision_count, 1);
        assert_eq!(
            list_message_revisions(&db, &session.id, "u1")
                .unwrap()
                .len(),
            1,
        );
    }

    #[test]
    fn save_active_branch_revision_refreshes_an_already_archived_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, None).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root.clone()], true).unwrap();

        // A later prompt on the same branch: the archived copy is now short.
        append_message(
            &db,
            &session.id,
            &user_msg("u2", "and then", "2025-05-01T00:01:00Z"),
            None,
        )
        .unwrap();
        let mut answer = user_msg("a2", "done", "2025-05-01T00:01:01Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, None).unwrap();

        let saved = save_active_branch_revision(&db, &session.id)
            .unwrap()
            .unwrap();
        assert!(!saved.archived, "no new index is minted");
        assert_eq!(saved.revision_count, 1);
        let branch = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        assert_eq!(
            branch
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "u2", "a2"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed[0].message_count, 3);
        assert!(listed[0].is_active);
    }

    /// The incident shape: a branch archived on agent_end kept growing (later
    /// prompts, an error-ended turn that never re-archived it). Paging away and
    /// back must restore all of it, not the copy taken at the first archive.
    #[test]
    fn activate_message_revision_archives_the_grown_live_branch_first() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let prefix_msg = user_msg("u0", "earlier", "2025-04-29T00:00:00Z");
        append_message(&db, &session.id, &prefix_msg, Some(&turn)).unwrap();
        // Regenerate archived the original tail as revision 1 ...
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        discarded.revision_root_id = Some("u1".into());
        let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        // ... and the rewritten prompt finished and was archived as revision 2.
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a2", "new answer", "2025-05-01T00:00:01Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();
        save_message_revision(&db, &session.id, "u1", &[root, answer], true).unwrap();
        // The conversation went on; this turn ended in an error, so nothing
        // re-archived the branch.
        append_message(
            &db,
            &session.id,
            &user_msg("u3", "continue", "2025-05-01T00:05:00Z"),
            Some(&turn),
        )
        .unwrap();
        let mut failed = user_msg("a3", "", "2025-05-01T00:05:01Z");
        failed.role = "assistant".into();
        failed.status = Some("error".into());
        append_message(&db, &session.id, &failed, Some(&turn)).unwrap();

        // Page back to the original, with a deliberately wrong renderer prefix:
        // the durable transcript decides what stays in front of the branch.
        let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u0", "u1", "a1"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2, "no extra variant was minted");
        assert_eq!(
            listed[1].message_count, 4,
            "revision 2 now holds the grown branch"
        );

        // Page forward again: the whole grown branch is back, including the
        // failed turn, and the prefix kept its owning turn.
        let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(
            forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u0", "u2", "a2", "u3", "a3"],
        );
        assert_eq!(forward[1].active_revision, Some(2));
        assert_eq!(forward[1].revision_count, Some(2));
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 5);
        let prefix_turn: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(prefix_turn.as_deref(), Some(turn.as_str()));
        let restored_with_turn: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM messages
                 WHERE session_id = ?1 AND turn_id = ?2 AND id IN ('u2', 'a2', 'u3', 'a3')",
                params![session.id, turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            restored_with_turn, 4,
            "rows that left the index with the branch get their turn back"
        );
    }

    /// A regenerate stamped the new prompt as variant 2, then its turn failed
    /// before agent_end archived it. Paging away must store that tail as its
    /// own variant instead of writing it over variant 1.
    #[test]
    fn activate_message_revision_keeps_a_stamped_unarchived_branch_as_its_own_variant() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut discarded = user_msg("u1", "do it", "2025-04-30T00:00:00Z");
        discarded.revision_root_id = Some("u1".into());
        let mut discarded_answer = user_msg("a1", "old answer", "2025-04-30T00:00:01Z");
        discarded_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[discarded, discarded_answer],
            false,
        )
        .unwrap();
        let mut root = user_msg("u2", "redo it", "2025-05-01T00:00:00Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(2);
        root.active_revision = Some(2);
        append_message(&db, &session.id, &root, None).unwrap();
        let mut failed = user_msg("a2", "", "2025-05-01T00:00:01Z");
        failed.role = "assistant".into();
        failed.status = Some("error".into());
        append_message(&db, &session.id, &failed, None).unwrap();

        let back = activate_message_revision(&db, &session.id, "u1", 1, &[]).unwrap();
        assert_eq!(
            back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u1", "a1"],
        );
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 2);
        let original = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        assert_eq!(
            original.messages.last().unwrap().id,
            "a1",
            "variant 1 is intact"
        );
        let forward = activate_message_revision(&db, &session.id, "u1", 2, &[]).unwrap();
        assert_eq!(
            forward.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["u2", "a2"],
        );
    }

    #[test]
    fn refresh_message_revision_rejects_an_unknown_index() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let root = user_msg("u1", "hello", "2025-05-01T00:00:00Z");
        assert!(refresh_message_revision(&db, &session.id, "u1", 1, &[root]).is_err());
    }

    #[test]
    fn replace_messages_preserves_owning_turn_ids() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        let kept = user_msg("a", "one", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &kept, Some(&turn)).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("b", "two", "2025-05-01T00:00:01Z"),
            Some(&turn),
        )
        .unwrap();

        replace_messages(&db, &session.id, &[kept]).unwrap();
        let owning: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'a'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
    }

    #[test]
    fn truncate_from_drops_the_tail_and_archives_the_discarded_branch() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u0", "earlier", "2025-05-01T00:00:00Z"),
            Some(&turn),
        )
        .unwrap();
        let mut root = user_msg("u1", "do it", "2025-05-01T00:00:01Z");
        root.revision_root_id = Some("u1".into());
        root.revision_count = Some(1);
        root.active_revision = Some(1);
        append_message(&db, &session.id, &root, Some(&turn)).unwrap();
        let mut answer = user_msg("a1", "old answer", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        append_message(&db, &session.id, &answer, Some(&turn)).unwrap();

        let result = truncate_from(&db, &session.id, Some("u1"), None).unwrap();
        assert_eq!(result.kept_count, 1);
        assert_eq!(result.discarded_count, 2);
        assert_eq!(result.aborted_turn_id.as_deref(), Some(turn.as_str()));
        let revision = result.revision.unwrap();
        assert_eq!(revision.root_user_id, "u1");
        assert_eq!(revision.revision_count, 2);
        assert_eq!(revision.active_revision, 2);

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u0"]
        );
        let status: String = db
            .conn()
            .query_row(
                "SELECT status FROM turns WHERE id = ?1",
                params![turn],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "aborted");
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 2);
        assert!(!listed[0].is_active);
        let owning: Option<String> = db
            .conn()
            .query_row(
                "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = 'u0'",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
    }

    #[test]
    fn delete_message_preserves_neighbors_and_rejects_stale_ids() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, role) in [
            ("u0", "user"),
            ("u1", "user"),
            ("a1", "assistant"),
            ("u2", "user"),
            ("a2", "assistant"),
        ] {
            let mut message = user_msg(id, id, "2025-05-01T00:00:00Z");
            message.role = role.into();
            append_message(&db, &session.id, &message, None).unwrap();
        }
        assert_eq!(delete_message(&db, &session.id, "u1").unwrap(), 2);
        assert_eq!(delete_message(&db, &session.id, "a2").unwrap(), 1);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(
            detail
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u0", "u2"]
        );
        assert!(delete_message(&db, &session.id, "u1")
            .unwrap_err()
            .to_string()
            .contains("NOT_FOUND"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            2
        );
    }

    #[test]
    fn delete_message_rejects_running_turn_without_changing_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "keep", "2025-05-01T00:00:00Z"),
            Some(&turn),
        )
        .unwrap();
        assert!(delete_message(&db, &session.id, "u1")
            .unwrap_err()
            .to_string()
            .contains("CONFLICT"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn delete_message_handles_history_larger_than_rpc_limit() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let body = "x".repeat(1024 * 1024);
        for i in 0..66 {
            append_message(
                &db,
                &session.id,
                &user_msg(&format!("u{i}"), &body, "2025-05-01T00:00:00Z"),
                None,
            )
            .unwrap();
        }
        assert_eq!(delete_message(&db, &session.id, "u33").unwrap(), 1);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 65);
        assert!(!detail.messages.iter().any(|m| m.id == "u33"));
        assert!(detail.messages.iter().all(|m| m.content == body));
    }

    fn role_msg(id: &str, role: &str, content: &str) -> UiMessage {
        let mut message = user_msg(id, content, "2025-05-01T00:00:00Z");
        message.role = role.into();
        message
    }

    fn transcript_lines(db: &Database, session_id: &str) -> Vec<String> {
        std::fs::read_to_string(transcripts::transcript_path(db.data_dir(), session_id).unwrap())
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    fn session_ids(detail: &SessionDetail) -> Vec<&str> {
        detail
            .messages
            .iter()
            .map(|message| message.id.as_str())
            .collect()
    }

    #[test]
    fn delete_message_copies_surviving_bytes_and_keeps_valid_checkpoints() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "first"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "one"), None).unwrap();
        let early = checkpoint("u1", "a1");
        append_compaction(&db, &session.id, &early).unwrap();
        append_message(&db, &session.id, &role_msg("t1", "tool", "output"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "second"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a2", "assistant", "two"), None).unwrap();
        let middle = checkpoint("u2", "a2");
        append_compaction(&db, &session.id, &middle).unwrap();
        append_message(&db, &session.id, &role_msg("u3", "user", "third"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a3", "assistant", "three"),
            None,
        )
        .unwrap();
        let tail = checkpoint("u3", "a3");
        append_compaction(&db, &session.id, &tail).unwrap();

        let before = transcript_lines(&db, &session.id);
        let kept: Vec<String> = before
            .iter()
            .filter(|line| {
                ["\"u1\"", "\"a1\"", "\"t1\"", "\"u3\"", "\"a3\""]
                    .iter()
                    .any(|id| line.contains(id))
                    || line.contains(&early.id)
                    || line.contains(&tail.id)
            })
            .cloned()
            .collect();
        assert_eq!(kept.len(), 7);

        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 2);

        // Every surviving line, including the checkpoint bytes, is carried over
        // verbatim; only the orphaned checkpoint disappears with its round.
        let after = transcript_lines(&db, &session.id);
        assert_eq!(after.len(), kept.len() + 1);
        assert!(after[0].contains("\"type\":\"session\""));
        assert_eq!(after[1..].to_vec(), kept);

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["u1", "a1", "t1", "u3", "a3"]);
        assert_eq!(
            detail
                .compactions
                .iter()
                .map(|record| record.id.as_str())
                .collect::<Vec<_>>(),
            vec![early.id.as_str(), tail.id.as_str()]
        );
        assert_eq!(detail.compaction.unwrap().id, tail.id);

        // The display page reads checkpoints from the layout's cached previews,
        // so their byte offsets have to move with the rewritten file.
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(10),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(session_ids(&page), vec!["u1", "a1", "t1", "u3", "a3"]);
        assert_eq!(
            page.compactions
                .iter()
                .map(|record| record.id.as_str())
                .collect::<Vec<_>>(),
            vec![early.id.as_str(), tail.id.as_str()]
        );
    }

    #[test]
    fn delete_message_removes_a_tail_round_and_reopens_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pi.sqlite");
        let db = Database::open(&db_path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "keep me"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a1", "assistant", "kept reply"),
            None,
        )
        .unwrap();
        let anchor = checkpoint("u1", "a1");
        append_compaction(&db, &session.id, &anchor).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "drop me"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a2", "assistant", "dropped reply"),
            None,
        )
        .unwrap();

        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 2);
        assert_eq!(transcript_lines(&db, &session.id).len(), 4);
        assert!(search_messages(&db, "dropped", 10).unwrap().is_empty());

        drop(db);
        let reopened = Database::open(&db_path).unwrap();
        let detail = get_session(&reopened, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["u1", "a1"]);
        assert_eq!(detail.compactions.len(), 1);
        assert_eq!(detail.compactions[0].id, anchor.id);
        assert_eq!(search_messages(&reopened, "kept", 10).unwrap().len(), 1);
    }

    #[test]
    fn delete_message_shortens_a_tail_round_without_copying_the_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "keep"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "kept"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "drop"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a2", "assistant", "dropped"),
            None,
        )
        .unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert_eq!(session_layout(&db, &session.id).unwrap().message_count(), 4);
        transcripts::REWRITE_COPY_IO.with(|io| io.set(0));

        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 2);

        // Nothing survives past the deleted range, so the file is shortened in
        // place instead of copying the history in front of it.
        assert_eq!(transcripts::REWRITE_COPY_IO.with(|io| io.get()), 0);
        let after = std::fs::read(&path).unwrap();
        assert!(after.len() < before.len());
        assert!(before.starts_with(&after));
        assert_eq!(
            session_ids(&get_session(&db, &session.id).unwrap().unwrap()),
            vec!["u1", "a1"]
        );
        assert_eq!(
            session_layout(&db, &session.id).unwrap().file_len,
            after.len() as u64
        );
    }

    #[test]
    fn delete_message_copies_a_tail_round_when_a_checkpoint_stays_inside_it() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "keep"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "kept"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "drop"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a2", "assistant", "dropped"),
            None,
        )
        .unwrap();
        // The checkpoint line sits after the deleted round but anchors on the
        // earlier one, so it has to be kept and the tail cannot be truncated.
        let anchor = checkpoint("u1", "a1");
        append_compaction(&db, &session.id, &anchor).unwrap();
        let before = transcript_lines(&db, &session.id);
        let anchor_line = before
            .iter()
            .find(|line| line.contains(&anchor.id))
            .cloned()
            .unwrap();
        let _ = session_layout(&db, &session.id).unwrap();
        transcripts::REWRITE_COPY_IO.with(|io| io.set(0));

        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 2);

        assert!(transcripts::REWRITE_COPY_IO.with(|io| io.get()) > 0);
        let after = transcript_lines(&db, &session.id);
        assert_eq!(after.len(), 4);
        assert_eq!(after.last().unwrap(), &anchor_line);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["u1", "a1"]);
        assert_eq!(detail.compactions.len(), 1);
        assert_eq!(detail.compactions[0].id, anchor.id);
    }

    #[test]
    fn delete_message_touches_only_the_deleted_index_rows() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, Some("p1"), Some("m1")).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("u1", "user", "alpha request"),
            Some(&turn),
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a1", "assistant", "charlie reply"),
            Some(&turn),
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("u2", "user", "delta request"),
            Some(&turn),
        )
        .unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a2", "assistant", "echo reply"),
            Some(&turn),
        )
        .unwrap();
        let rows = |db: &Database, session_id: &str| -> Vec<(String, i64, i64, Option<String>)> {
            let conn = db.conn();
            let mut stmt = conn
                .prepare(
                    "SELECT id, mid, seq, turn_id FROM messages WHERE session_id = ?1 ORDER BY seq",
                )
                .unwrap();
            let rows = stmt
                .query_map(params![session_id], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };
        let before = rows(&db, &session.id);
        assert_eq!(before.len(), 4);
        // Deletion is only allowed while no turn owns the transcript; the rows
        // keep the turn id that produced them.
        end_turn(&db, &turn, "completed", None, None, false).unwrap();

        assert_eq!(delete_message(&db, &session.id, "a1").unwrap(), 1);

        let after = rows(&db, &session.id);
        assert_eq!(
            after
                .iter()
                .map(|(id, _, seq, _)| (id.as_str(), *seq))
                .collect::<Vec<_>>(),
            vec![("u1", 0), ("u2", 1), ("a2", 2)]
        );
        // Surviving rows keep their rowid and owning turn: a rewrite would have
        // re-inserted every one of them and lost the turn attribution.
        for (id, mid, _, turn_id) in &after {
            let previous = before
                .iter()
                .find(|(before_id, _, _, _)| before_id == id)
                .unwrap();
            assert_eq!(previous.1, *mid);
            assert_eq!(turn_id.as_deref(), Some(turn.as_str()));
        }
        let last_seq: i64 = db
            .conn()
            .query_row(
                "SELECT last_seq FROM sessions WHERE id = ?1",
                params![session.id.as_str()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(last_seq, 3);
        assert!(search_messages(&db, "charlie", 10).unwrap().is_empty());
        assert_eq!(search_messages(&db, "alpha", 10).unwrap().len(), 1);
    }

    #[test]
    fn delete_message_reads_one_round_instead_of_the_whole_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for index in 0..40 {
            let id = format!("u{index}");
            append_message(
                &db,
                &session.id,
                &role_msg(&id, "user", &format!("request {index}")),
                None,
            )
            .unwrap();
            if index == 20 {
                append_message(
                    &db,
                    &session.id,
                    &role_msg("a20", "assistant", "reply"),
                    None,
                )
                .unwrap();
                append_message(&db, &session.id, &role_msg("t20", "tool", "output"), None).unwrap();
            }
        }
        // A warm derived layout is the state a real delete runs in.
        assert_eq!(
            session_layout(&db, &session.id).unwrap().message_count(),
            42
        );
        transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.set((0, 0)));
        transcripts::INDEXED_MESSAGE_READS.with(|count| count.set(0));
        transcripts::LAYOUT_READ_IO.with(|io| io.set((0, 0)));

        assert_eq!(delete_message(&db, &session.id, "u20").unwrap(), 3);

        // No canonical pass, no message decode, and only the identity lines of
        // the deleted round plus the request that terminates it are read.
        assert_eq!(
            transcripts::FULL_TRANSCRIPT_READ_IO.with(|io| io.get()),
            (0, 0)
        );
        assert_eq!(
            transcripts::INDEXED_MESSAGE_READS.with(|count| count.get()),
            0
        );
        assert_eq!(transcripts::LAYOUT_READ_IO.with(|io| io.get().0), 4);
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            39
        );
    }

    #[test]
    fn delete_message_installs_a_layout_that_matches_a_fresh_scan() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "first"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "one"), None).unwrap();
        let early = checkpoint("u1", "a1");
        append_compaction(&db, &session.id, &early).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "second"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a2", "assistant", "two"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u3", "user", "third"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a3", "assistant", "three"),
            None,
        )
        .unwrap();
        let tail = checkpoint("u3", "a3");
        append_compaction(&db, &session.id, &tail).unwrap();

        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 2);

        // The rewrite carries the derived index forward, so the next session
        // open seeks instead of rescanning the untouched history.
        transcripts::LAYOUT_READ_IO.with(|io| io.set((0, 0)));
        let cached = session_layout(&db, &session.id).unwrap();
        assert_eq!(transcripts::LAYOUT_READ_IO.with(|io| io.get().0), 0);
        let fresh = transcripts::refresh_layout_for_read(
            db.data_dir(),
            &session.id,
            transcripts::TranscriptLayout::default(),
            true,
        )
        .unwrap();
        assert_eq!(cached.message_offsets, fresh.message_offsets);
        assert_eq!(cached.file_len, fresh.file_len);
        assert_eq!(cached.request_boundaries, fresh.request_boundaries);
        assert_eq!(cached.compaction_offsets, fresh.compaction_offsets);
        assert_eq!(cached.last_revision_user, fresh.last_revision_user);
        for id in ["u1", "a1", "u3", "a3"] {
            let position =
                transcripts::find_message_position(db.data_dir(), &session.id, &cached, id)
                    .unwrap();
            assert!(position.is_some());
            assert_eq!(
                position,
                transcripts::find_message_position(db.data_dir(), &session.id, &fresh, id).unwrap()
            );
        }
        assert!(
            transcripts::find_message_position(db.data_dir(), &session.id, &cached, "u2")
                .unwrap()
                .is_none()
        );
        let window = transcripts::read_transcript_messages_with_layout(
            db.data_dir(),
            &session.id,
            &cached,
            0,
            None,
        )
        .unwrap();
        assert_eq!(
            window
                .messages
                .iter()
                .map(|record| record.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1", "u3", "a3"]
        );
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(session_ids(&page), vec!["u3", "a3"]);
    }

    #[test]
    fn delete_message_clears_compaction_progress_only_with_its_anchor() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "first"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "one"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "second"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a2", "assistant", "two"), None).unwrap();
        let progress = |through: &str| -> compaction_progress::CompactionProgress {
            serde_json::from_value(json!({
                "version": 1, "id": "slot", "throughMessageId": through,
                "phase": "failed", "attempt": 1
            }))
            .unwrap()
        };

        compaction_progress::write(&db, &session.id, progress("a1")).unwrap();
        drop_message_index_rows(
            &db,
            &session.id,
            &[transcripts::MessageIdentity {
                id: "unrelated".into(),
                role: "user".into(),
            }],
        )
        .unwrap();
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_some());

        assert_eq!(delete_message(&db, &session.id, "a1").unwrap(), 1);
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_none());

        compaction_progress::write(&db, &session.id, progress("a2")).unwrap();
        assert_eq!(delete_message(&db, &session.id, "u1").unwrap(), 1);
        assert!(compaction_progress::read(&db, &session.id)
            .unwrap()
            .is_some());
    }

    #[test]
    fn delete_message_tolerates_a_missing_index_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "first"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a1", "assistant", "one"), None).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "second"), None).unwrap();
        append_message(&db, &session.id, &role_msg("a2", "assistant", "two"), None).unwrap();
        // An append whose index commit never landed leaves the file ahead of the
        // index; deleting its round must not depend on that row existing.
        db.conn()
            .execute(
                "DELETE FROM messages WHERE session_id = ?1 AND id = 'a1'",
                params![session.id.as_str()],
            )
            .unwrap();

        assert_eq!(delete_message(&db, &session.id, "u1").unwrap(), 2);

        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["u2", "a2"]);
        let conn = db.conn();
        let mut stmt = conn
            .prepare("SELECT id FROM messages WHERE session_id = ?1 ORDER BY seq")
            .unwrap();
        let ordered = stmt
            .query_map(params![session.id.as_str()], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(ordered, vec!["u2", "a2"]);
    }

    #[test]
    fn delete_message_keeps_surviving_collaboration_provenance() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut received = role_msg("m1", "user", "delegated request");
        received.session_message = Some(json!({
            "messageId": "delivery-1",
            "sourceSessionId": "parent"
        }));
        let (record, _) = ui_to_record(&received);
        let created = session_created_at(&db, &session.id).unwrap();
        transcripts::append_message(db.data_dir(), &session.id, &created, &record).unwrap();
        append_message(
            &db,
            &session.id,
            &role_msg("a1", "assistant", "delegated answer"),
            None,
        )
        .unwrap();

        let before = transcript_lines(&db, &session.id);
        assert_eq!(delete_message(&db, &session.id, "a1").unwrap(), 1);

        // The human row is copied byte for byte, so its provenance cannot be
        // stripped by deleting the answer around it.
        let after = transcript_lines(&db, &session.id);
        assert_eq!(
            after,
            before
                .iter()
                .filter(|line| !line.contains("\"a1\""))
                .cloned()
                .collect::<Vec<_>>()
        );
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["m1"]);
        assert_eq!(
            detail.messages[0]
                .session_message
                .as_ref()
                .and_then(|origin| origin.get("messageId"))
                .and_then(Value::as_str),
            Some("delivery-1")
        );
    }

    #[test]
    fn delete_message_restores_file_index_and_inflight_after_sql_failure() {
        for target in ["u1", "u2"] {
            let db = test_db();
            let session = create_session(&db, None, None, None, None, None).unwrap();
            for (id, role) in [
                ("u1", "user"),
                ("a1", "assistant"),
                ("u2", "user"),
                ("a2", "assistant"),
            ] {
                append_message(&db, &session.id, &role_msg(id, role, id), None).unwrap();
            }
            let inflight = transcripts::InflightRecord {
                schema: 1,
                session_id: session.id.clone(),
                turn_id: None,
                saved_at: "2025-05-01T00:00:00Z".into(),
                message: ui_to_record(&role_msg("a2", "assistant", "checkpoint")).0,
            };
            transcripts::write_inflight(db.data_dir(), &session.id, &inflight).unwrap();
            let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
            let before = std::fs::read(&path).unwrap();
            db.conn().execute_batch("CREATE TEMP TRIGGER reject_message_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;").unwrap();
            assert!(delete_message(&db, &session.id, target).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            let rows: i64 = db
                .conn()
                .query_row(
                    "SELECT COUNT(*) FROM messages WHERE session_id = ?1",
                    params![session.id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(rows, 4);
            assert_eq!(
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages
                    .len(),
                4
            );
            assert!(transcripts::read_inflight(db.data_dir(), &session.id)
                .unwrap()
                .is_some());
            db.conn()
                .execute_batch("DROP TRIGGER reject_message_delete;")
                .unwrap();
            assert_eq!(delete_message(&db, &session.id, target).unwrap(), 2);
            invalidate_transcript_layout(&session.id);
            assert_eq!(
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages
                    .len(),
                2
            );
            assert_eq!(
                transcripts::read_inflight(db.data_dir(), &session.id)
                    .unwrap()
                    .is_some(),
                target == "u1"
            );
        }
    }

    #[test]
    fn delete_message_removes_every_physical_copy_of_a_duplicate_id() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "request"), None).unwrap();
        let reply = role_msg("a1", "assistant", "answer");
        append_message(&db, &session.id, &reply, None).unwrap();
        transcripts::append_message(
            db.data_dir(),
            &session.id,
            "2025-05-01T00:00:00Z",
            &ui_to_record(&reply).0,
        )
        .unwrap();
        invalidate_transcript_layout(&session.id);
        assert_eq!(delete_message(&db, &session.id, "a1").unwrap(), 1);
        assert_eq!(
            session_ids(&get_session(&db, &session.id).unwrap().unwrap()),
            vec!["u1"]
        );
        assert!(search_messages(&db, "answer", 10).unwrap().is_empty());
        assert!(!transcript_lines(&db, &session.id)
            .iter()
            .any(|line| line.contains("\"a1\"")));
    }

    #[test]
    fn delete_message_tail_prunes_a_dangling_checkpoint_before_the_cut() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &role_msg("u1", "user", "first"), None).unwrap();
        append_compaction(&db, &session.id, &checkpoint("u1", "missing")).unwrap();
        append_message(&db, &session.id, &role_msg("u2", "user", "second"), None).unwrap();
        assert_eq!(delete_message(&db, &session.id, "u2").unwrap(), 1);
        invalidate_transcript_layout(&session.id);
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(session_ids(&detail), vec!["u1"]);
        assert!(detail.compactions.is_empty());
    }

    #[test]
    fn truncate_from_rejects_an_unknown_message() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let error = truncate_from(&db, &session.id, Some("gone"), None).unwrap_err();
        assert!(error.to_string().contains("NOT_FOUND"));
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn truncate_from_refreshes_the_stamped_revision() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut original = user_msg("u1", "do it", "2025-05-01T00:00:00Z");
        original.revision_root_id = Some("u1".into());
        original.active_revision = Some(1);
        let mut original_answer = user_msg("a0", "stale", "2025-05-01T00:00:01Z");
        original_answer.role = "assistant".into();
        save_message_revision(
            &db,
            &session.id,
            "u1",
            &[original.clone(), original_answer],
            true,
        )
        .unwrap();
        append_message(&db, &session.id, &original, None).unwrap();
        let mut grown = user_msg("a1", "grown answer", "2025-05-01T00:00:02Z");
        grown.role = "assistant".into();
        append_message(&db, &session.id, &grown, None).unwrap();

        truncate_from(&db, &session.id, Some("u1"), None).unwrap();
        let listed = list_message_revisions(&db, &session.id, "u1").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].message_count, 2);
        let payload = transcripts::read_revision(db.data_dir(), &session.id, "u1", 1)
            .unwrap()
            .unwrap();
        assert_eq!(
            payload
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            vec!["u1", "a1"]
        );
    }

    fn streaming_assistant(id: &str, content: &str) -> UiMessage {
        let mut message = user_msg(id, content, "2025-05-01T00:00:01Z");
        message.role = "assistant".into();
        message.status = Some("streaming".into());
        message.thinking = Some("still thinking".into());
        message
    }

    #[test]
    fn inflight_checkpoint_is_promoted_as_aborted_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("u1", "hello", "2025-05-01T00:00:00Z"),
            Some(&turn),
        )
        .unwrap();

        // Two checkpoints of the same reply: the file is replaced, not appended.
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "par")
        )
        .unwrap());
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        drop(db);

        // A new process: the boot sweep aborts the turn, then the checkpoint
        // becomes the aborted tail of the transcript.
        let db = Database::open(&path).unwrap();
        let recovered = recover_inflight_messages(&db, false).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].0, session.id);
        assert_eq!(recovered[0].1.content, "partial");
        assert_eq!(recovered[0].1.status.as_deref(), Some("aborted"));
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].id, "a1");
        assert_eq!(messages[1].thinking.as_deref(), Some("still thinking"));
        assert_eq!(messages[1].status.as_deref(), Some("aborted"));
        let owning: Option<String> = db
            .conn()
            .query_row("SELECT turn_id FROM messages WHERE id = 'a1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(owning.as_deref(), Some(turn.as_str()));
        // Running it again finds nothing to do.
        assert!(recover_inflight_messages(&db, false).unwrap().is_empty());
    }

    #[test]
    fn final_row_supersedes_checkpoint_and_late_checkpoint_cannot_resurrect_it() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let mut final_row = streaming_assistant("a1", "partial and complete");
        final_row.status = Some("complete".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        // A checkpoint call that was already in flight when the final row landed.
        assert!(!save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert!(recover_inflight_message(&db, &session.id, true)
            .unwrap()
            .is_none());

        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial and complete");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn checkpoint_for_a_newer_fragment_survives_an_older_final_row() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a2", "second")
        )
        .unwrap());

        let mut earlier = streaming_assistant("a1", "first");
        earlier.status = Some("complete".into());
        append_message(&db, &session.id, &earlier, Some(&turn)).unwrap();
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
    }

    #[test]
    fn empty_streaming_message_is_not_checkpointed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut empty = streaming_assistant("a1", "   ");
        empty.thinking = None;
        assert!(!save_inflight_message(&db, &session.id, None, &empty).unwrap());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &user_msg("u1", "x", "2025-05-01T00:00:00Z")
        )
        .is_err());
    }

    #[test]
    fn completed_turn_end_keeps_an_unindexed_checkpoint() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(
            transcripts::inflight_path(db.data_dir(), &session.id)
                .unwrap()
                .exists(),
            "outbox may still be draining; do not drop the only copy (D327)"
        );
        assert!(get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());

        assert!(
            recover_inflight_messages(&db, false).unwrap().is_empty(),
            "boot leaves a completed leftover for the outbox"
        );
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let recovered = recover_inflight_messages(&db, true).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].1.content, "partial");
        assert_eq!(recovered[0].1.status.as_deref(), Some("complete"));
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, "a1");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn completed_turn_end_drops_checkpoint_once_the_final_row_landed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        let mut final_row = streaming_assistant("a1", "partial and complete");
        final_row.status = Some("complete".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();

        let ended = end_turn_settling(&db, &turn, "completed", None, None, false, false).unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial and complete");
        assert_eq!(messages[0].status.as_deref(), Some("complete"));
    }

    #[test]
    fn sidecar_loss_recovers_the_checkpoint_at_turn_end() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(
            &db,
            &turn,
            "aborted",
            Some("TURN_ABORTED"),
            None,
            false,
            true,
        )
        .unwrap();
        assert!(ended.updated);
        let recovered = ended.recovered.expect("checkpoint promoted");
        assert_eq!(recovered.id, "a1");
        assert_eq!(recovered.status.as_deref(), Some("aborted"));
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        let messages = get_session(&db, &session.id).unwrap().unwrap().messages;
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].content, "partial");

        // The final row for the same id, should it still arrive, is a no-op.
        let mut late = streaming_assistant("a1", "partial");
        late.status = Some("aborted".into());
        append_message(&db, &session.id, &late, Some(&turn)).unwrap();
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn user_stop_keeps_the_checkpoint_until_the_final_row_lands() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            Some(&turn),
            &streaming_assistant("a1", "partial")
        )
        .unwrap());

        let ended = end_turn_settling(
            &db,
            &turn,
            "aborted",
            Some("TURN_ABORTED"),
            None,
            false,
            false,
        )
        .unwrap();
        assert!(ended.updated);
        assert!(ended.recovered.is_none());
        assert!(transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());

        let mut final_row = streaming_assistant("a1", "partial");
        final_row.status = Some("aborted".into());
        append_message(&db, &session.id, &final_row, Some(&turn)).unwrap();
        assert!(!transcripts::inflight_path(db.data_dir(), &session.id)
            .unwrap()
            .exists());
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
    }

    #[test]
    fn delete_session_removes_the_checkpoint_file() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        assert!(save_inflight_message(
            &db,
            &session.id,
            None,
            &streaming_assistant("a1", "partial")
        )
        .unwrap());
        let path = transcripts::inflight_path(db.data_dir(), &session.id).unwrap();
        assert!(path.exists());
        assert!(delete_session(&db, &session.id).unwrap());
        assert!(!path.exists());
        assert!(recover_inflight_messages(&db, true).unwrap().is_empty());
    }

    #[test]
    fn token_usage_history_aggregation() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();

        let usage = json!({
            "inputTokens": 120,
            "outputTokens": 80,
            "cacheReadTokens": 40,
            "cacheWriteTokens": 10,
            "reasoningTokens": 20
        });

        let ended =
            end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
        assert!(ended.updated);
        let ended_at: i64 = db
            .conn()
            .query_row(
                "SELECT ended_at FROM turns WHERE id = ?1",
                params![turn],
                |r| r.get(0),
            )
            .unwrap();

        let history =
            get_token_usage_history(&db, Some(ended_at - 1_000), Some(ended_at + 1_000), "day")
                .unwrap();
        let totals = history.get("totals").unwrap();
        assert_eq!(totals.get("inputTokens").unwrap().as_i64(), Some(120));
        assert_eq!(totals.get("outputTokens").unwrap().as_i64(), Some(80));
        assert_eq!(totals.get("totalTokens").unwrap().as_i64(), Some(250));
        assert_eq!(totals.get("cacheReadTokens").unwrap().as_i64(), Some(40));
        assert_eq!(totals.get("turnCount").unwrap().as_i64(), Some(1));

        let items = history.get("items").unwrap().as_array().unwrap();
        assert!(!items.is_empty());
        let active = items
            .iter()
            .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
            .expect("active day");
        assert_eq!(active.get("totalTokens").unwrap().as_i64(), Some(250));
    }

    #[test]
    fn token_usage_history_uses_iso_week_year() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        let usage = json!({ "inputTokens": 1, "outputTokens": 1 });
        end_turn_settling(&db, &turn, "completed", None, Some(&usage), false, false).unwrap();
        // Monday 2025-12-29 is ISO week 1 of 2026.
        let ended_at = chrono::TimeZone::with_ymd_and_hms(&chrono::Utc, 2025, 12, 29, 12, 0, 0)
            .unwrap()
            .timestamp_millis();
        db.conn()
            .execute(
                "UPDATE turns SET ended_at = ?1 WHERE id = ?2",
                params![ended_at, turn],
            )
            .unwrap();

        let history = get_token_usage_history(
            &db,
            Some(ended_at - 86_400_000),
            Some(ended_at + 86_400_000),
            "week",
        )
        .unwrap();
        let items = history.get("items").unwrap().as_array().unwrap();
        let active = items
            .iter()
            .find(|item| item.get("turnCount").and_then(|v| v.as_i64()) == Some(1))
            .expect("iso week");
        assert_eq!(
            active.get("date").and_then(|v| v.as_str()),
            Some("2026-W01")
        );
    }

    #[test]
    fn token_usage_history_defaults_to_a_bounded_window() {
        let db = test_db();
        let history = get_token_usage_history(&db, None, None, "day").unwrap();
        let items = history.get("items").unwrap().as_array().unwrap();
        assert!(items.len() >= 365);
        assert!(items.len() <= 53 * 7 + 1);
        assert_eq!(
            history
                .get("totals")
                .unwrap()
                .get("turnCount")
                .unwrap()
                .as_i64(),
            Some(0)
        );
    }

    #[test]
    fn conversation_pages_keep_steering_tools_and_nested_messages_together() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = Vec::new();
        for group in 0..23 {
            messages.push(user_msg(
                &format!("user-{group}"),
                "request",
                "2025-05-01T00:00:00Z",
            ));
            for index in 0..8 {
                let mut message = user_msg(
                    &format!("part-{group}-{index}"),
                    "body",
                    "2025-05-01T00:00:00Z",
                );
                match index {
                    1 | 4 => {
                        message.steering = Some(true);
                    }
                    3 => {
                        message.parent_tool_call_id = Some(format!("task-{group}"));
                    }
                    2 | 5 => {
                        message.role = "tool".into();
                        message.tool_name = Some("Read".into());
                    }
                    _ => {
                        message.role = "assistant".into();
                    }
                }
                messages.push(message);
            }
        }
        replace_messages(&db, &session.id, &messages).unwrap();
        let mut before = None;
        let mut all = Vec::new();
        for (first, expected_groups) in [(13, 10), (3, 10), (0, 3)] {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    conversation_limit: Some(10),
                    message_before: before,
                    ..Default::default()
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(page.messages[0].id, format!("user-{first}"));
            assert_eq!(page.messages.len(), expected_groups * 9);
            assert_eq!(
                page.messages
                    .iter()
                    .filter(|m| m.steering == Some(true))
                    .count(),
                expected_groups * 2
            );
            before = page.message_start;
            let mut ids: Vec<_> = page.messages.into_iter().map(|m| m.id).collect();
            ids.append(&mut all);
            all = ids;
        }
        assert_eq!(
            all,
            messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>()
        );
        // The model's canonical read remains uncapped.
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            messages.len()
        );
    }

    #[test]
    fn conversation_page_never_splits_a_group_larger_than_message_limit() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = vec![user_msg("request", "large turn", "2025-05-01T00:00:00Z")];
        for index in 0..1100 {
            let mut tool = user_msg(&format!("tool-{index}"), "output", "2025-05-01T00:00:00Z");
            tool.role = "tool".into();
            tool.tool_name = Some("Read".into());
            messages.push(tool);
        }
        replace_messages(&db, &session.id, &messages).unwrap();
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.messages.len(), 1101);
        assert_eq!(page.has_more_before, Some(false));
        // The index also extends when a new request is appended.
        append_message(
            &db,
            &session.id,
            &user_msg("next", "next", "2025-05-01T00:00:00Z"),
            None,
        )
        .unwrap();
        let tail = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(tail.messages.len(), 1);
        assert_eq!(tail.messages[0].id, "next");
        assert_eq!(tail.message_start, Some(1101));
    }

    #[test]
    fn conversation_page_uses_turn_ownership_for_unmarked_guidance() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        for id in ["request", "guidance-a", "guidance-b"] {
            append_message(
                &db,
                &session.id,
                &user_msg(id, id, "2025-05-01T00:00:00Z"),
                Some(&turn),
            )
            .unwrap();
        }
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.messages.len(), 3);
        assert_eq!(page.has_more_before, Some(false));
    }

    fn budget_messages(tool_sizes: &[usize]) -> Vec<UiMessage> {
        let mut messages = Vec::new();
        for (group, size) in tool_sizes.iter().enumerate() {
            for role in ["user", "tool", "assistant"] {
                let mut message = user_msg(
                    &format!("{role}-{group}"),
                    &"x".repeat(if role == "tool" { *size } else { 8 }),
                    "2025-05-01T00:00:00Z",
                );
                message.role = role.into();
                if role == "tool" {
                    message.tool_name = Some("Read".into());
                }
                messages.push(message);
            }
        }
        messages
    }

    fn ui_history_options() -> SessionReadOptions {
        SessionReadOptions {
            conversation_limit: Some(10),
            history_byte_budget: Some(512 * 1024),
            history_record_budget: Some(256),
            content_limit: Some(128),
            ..Default::default()
        }
    }

    #[test]
    fn history_budget_small_turns_keep_ten_and_unbudgeted_reads_stay_lossless() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = budget_messages(&[16; 23]);
        replace_messages(&db, &session.id, &messages).unwrap();
        for limit in [10, 50] {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    conversation_limit: Some(limit),
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(page.message_start, Some(39));
            assert_eq!(page.message_end, Some(69));
            assert_eq!(page.messages.len(), 30);
        }
        let legacy = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(50),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(legacy.messages.len(), messages.len());
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            messages.len()
        );
        assert_eq!(
            get_session_context(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            messages.len()
        );
    }

    #[test]
    fn history_budget_mixed_large_tools_selects_before_reading_and_pages_without_gaps() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let sizes: Vec<_> = (0..23)
            .map(|i| if i % 3 == 0 { 300 * 1024 } else { 16 })
            .collect();
        let messages = budget_messages(&sizes);
        replace_messages(&db, &session.id, &messages).unwrap();
        let mut before = None;
        let mut all = Vec::new();
        loop {
            transcripts::INDEXED_MESSAGE_READS.with(|count| count.set(0));
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_before: before,
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            let start = page.message_start.unwrap();
            let end = page.message_end.unwrap();
            assert_eq!(end, before.unwrap_or(messages.len() as i64));
            assert!(start < end);
            assert_eq!(start % 3, 0);
            assert_eq!(end % 3, 0);
            assert!(page.messages.len() < 30);
            // Counts full MessageRecord decodes, not the lightweight cold index scan.
            transcripts::INDEXED_MESSAGE_READS
                .with(|count| assert_eq!(count.get(), (end - start) as usize));
            assert_eq!(page.has_more_before, Some(start > 0));
            assert_eq!(page.has_more_after, Some(end < messages.len() as i64));
            let mut ids: Vec<_> = page.messages.into_iter().map(|m| m.id).collect();
            ids.append(&mut all);
            all = ids;
            if start == 0 {
                break;
            }
            before = Some(start);
        }
        let unique: std::collections::HashSet<_> = all.iter().collect();
        assert_eq!(unique.len(), messages.len());
        assert_eq!(
            all,
            messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>()
        );
        let full = get_session_context(&db, &session.id).unwrap().unwrap();
        assert_eq!(full.messages[1].content.len(), 300 * 1024);
        let legacy = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                conversation_limit: Some(10),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(legacy.messages.len(), 30);
        assert!(legacy
            .messages
            .iter()
            .any(|m| m.content.len() == 300 * 1024));
    }

    #[test]
    fn history_budget_records_and_exact_source_byte_boundary() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        replace_messages(&db, &session.id, &budget_messages(&[16; 12])).unwrap();
        for budget in [6, 7] {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    history_byte_budget: Some(u64::MAX),
                    history_record_budget: Some(budget),
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(page.messages.len(), 6);
            assert_eq!(page.message_start, Some(30));
        }
        let layout = session_layout(&db, &session.id).unwrap();
        let exact = layout.message_source_bytes(30, 36);
        for (budget, expected) in [(exact, 6), (exact - 1, 3)] {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    history_byte_budget: Some(budget),
                    history_record_budget: None,
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            assert_eq!(page.messages.len(), expected);
        }
    }

    #[test]
    fn history_budget_one_giant_turn_is_complete_nonempty_and_previewed() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        replace_messages(&db, &session.id, &budget_messages(&[1024 * 1024])).unwrap();
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                history_record_budget: Some(1),
                ..ui_history_options()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(page.messages.len(), 3);
        assert_eq!(page.message_start, Some(0));
        assert_eq!(page.message_end, Some(3));
        assert_eq!(page.has_more_before, Some(false));
        assert!(page.messages[1].content.contains("truncated for display"));
        assert!(page.messages[1].content.len() < 256);
        let full = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(full.messages[1].content.len(), 1024 * 1024);
        let context = get_session_context(&db, &session.id).unwrap().unwrap();
        assert_eq!(context.messages[1].content.len(), 1024 * 1024);
        let empty = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_before: Some(0),
                ..ui_history_options()
            },
        )
        .unwrap()
        .unwrap();
        assert!(empty.messages.is_empty());
        assert_eq!(empty.message_end, Some(0));
    }

    #[test]
    fn history_budget_keeps_shared_turn_steering_nested_and_retry_boundaries() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        for id in ["request", "guidance"] {
            append_message(
                &db,
                &session.id,
                &user_msg(id, id, "2025-05-01T00:00:00Z"),
                Some(&turn),
            )
            .unwrap();
        }
        for id in ["steering", "nested"] {
            let mut message = user_msg(id, id, "2025-05-01T00:00:00Z");
            if id == "steering" {
                message.steering = Some(true);
            } else {
                message.parent_tool_call_id = Some("task".into());
            }
            append_message(&db, &session.id, &message, None).unwrap();
        }
        let (retry, _) = ui_to_record(&user_msg("request", "last write", "2025-05-01T00:00:01Z"));
        transcripts::append_message(db.data_dir(), &session.id, "2025-05-01T00:00:00Z", &retry)
            .unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("next", "next", "2025-05-01T00:00:02Z"),
            None,
        )
        .unwrap();
        let options = SessionReadOptions {
            history_byte_budget: Some(1),
            history_record_budget: Some(1),
            ..ui_history_options()
        };
        let tail = get_session_with_options(&db, &session.id, options.clone())
            .unwrap()
            .unwrap();
        assert_eq!(tail.message_start, Some(5));
        assert_eq!(tail.messages[0].id, "next");
        let older = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_before: tail.message_start,
                ..options
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(older.message_start, Some(0));
        assert_eq!(older.message_end, Some(5));
        assert_eq!(older.messages.len(), 4);
        assert_eq!(
            older
                .messages
                .iter()
                .find(|m| m.id == "request")
                .unwrap()
                .content,
            "last write"
        );
        assert!(older.messages.iter().any(|m| m.steering == Some(true)));
        assert!(older
            .messages
            .iter()
            .any(|m| m.parent_tool_call_id.is_some()));
    }

    #[test]
    fn task_preview_shows_compaction_before_detail_load() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = budget_messages(&[100_000]);
        messages[1].tool_name = Some("Task".into());
        let result = json!({"content":[{"text":"report".repeat(2000)}],"details":{
            "delegationId":"child","status":"completed",
            "delegateContext":{"version":1,"delegateSessionId":"child","checkpoint":{
                "id":"cp","throughMessageId":"call:tool:read","summary":"private".repeat(3000),
                "retainedTail":[{"text":"private"}],"details":{"generation":5}
            }}
        }});
        messages[1].tool_result = Some(result.clone());
        replace_messages(&db, &session.id, &messages).unwrap();
        for _ in 0..2 {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    folded_tool_details: true,
                    tool_content_limit: Some(4096),
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            let row = &page.messages[1];
            assert!(row.display_truncated);
            let details = &row.tool_result.as_ref().unwrap()["details"];
            assert_eq!(
                details["delegateCompactions"][0],
                json!({
                    "id":"cp","throughMessageId":"call:tool:read","generation":5,
                    "summarized":true,"summaryTokens":5250
                })
            );
            assert!(details.get("delegateContext").is_none());
        }
        let full = get_session_message(&db, &session.id, &messages[1].id)
            .unwrap()
            .unwrap();
        assert_eq!(full.tool_result, Some(result));
    }

    #[test]
    fn task_preview_prefers_recent_complete_marks_within_budget() {
        let marks: Vec<_> = (1..=128)
            .map(|generation| {
                json!({
                    "id": format!("mark-{generation}"),"throughMessageId":"call:tool:read",
                    "generation":generation,"summaryTokens":8,"summarized":true,"summary":"private"
                })
            })
            .collect();
        let result = json!({"details":{"delegationId":"child","status":"completed",
            "delegateCompactions":marks,"delegateContext":{"version":1,"checkpoint":{"summary":"private".repeat(2000)}}}});
        let (preview, clipped) = preview_tool_result(result, 4096);
        assert!(clipped);
        let details = &preview["details"];
        assert_eq!(details["status"], "completed");
        let marks = details["delegateCompactions"].as_array().unwrap();
        assert!(marks.len() > 1 && marks.len() < 128);
        assert_eq!(marks.last().unwrap()["generation"], 128);
        assert!(marks.iter().all(|mark| mark.get("summary").is_none()));
        assert!(details.get("delegateContext").is_none());
        assert!(serde_json::to_vec(&preview).unwrap().len() < 4600);
    }

    #[test]
    fn tool_content_preview_preserves_delegation_lifecycle() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let report = "Long subagent report. ".repeat(3000);
        for name in ["Task", "TaskWait", "TaskList", "TaskStop"] {
            let summary = json!({"delegationId":"delegate-1", "agent":"explorer",
                "status":"completed", "startedAt":1000, "completedAt":2000,
                "modelId":"model", "thinkingLevel":"high", "turns":96, "toolCalls":108,
                "reportKind":"final", "report":report, "error":{"code":"TEST", "message":"Failure details"}});
            let details = match name {
                "Task" => summary.clone(),
                "TaskStop" => json!({"stopped":[summary], "status":"completed"}),
                _ => json!({"delegations":[summary], "status":"completed"}),
            };
            let result = json!({"content":[{"type":"text","text":report}], "details":details});
            let mut messages = budget_messages(&[100_000]);
            messages[1].tool_name = Some(name.into());
            messages[1].tool_result = Some(result.clone());
            replace_messages(&db, &session.id, &messages).unwrap();
            for _ in 0..2 {
                let page = get_session_with_options(
                    &db,
                    &session.id,
                    SessionReadOptions {
                        folded_tool_details: true,
                        tool_content_limit: Some(4096),
                        ..ui_history_options()
                    },
                )
                .unwrap()
                .unwrap();
                let tool = &page.messages[1];
                assert!(tool.display_truncated);
                let preview = tool.tool_result.as_ref().unwrap();
                let item = match name {
                    "Task" => &preview["details"],
                    "TaskStop" => &preview["details"]["stopped"][0],
                    _ => &preview["details"]["delegations"][0],
                };
                assert_eq!(
                    item["status"], "completed",
                    "{name} loses settlement on reload"
                );
                assert_eq!(item["delegationId"], "delegate-1");
                assert_eq!(item["completedAt"], 2000);
                assert_eq!(item["reportKind"], "final");
                assert_eq!(item["error"]["code"], "TEST");
                assert!(item.get("report").is_none());
                assert!(serde_json::to_vec(preview).unwrap().len() < 4600);
            }
            let detail = get_session_message(&db, &session.id, &messages[1].id)
                .unwrap()
                .unwrap();
            assert_eq!(detail.tool_result, Some(result));
        }
    }

    #[test]
    fn tool_content_file_changes_survive_page_reload_without_mutating_history() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = budget_messages(&[100_000]);
        messages[1].tool_name = Some("PatchEdit".into());
        let stats = json!({"version":1,"additions":47,"deletions":2,"complete":true});
        let review = json!({"version":1,"snapshotId":"snapshot","messageId":"call",
            "path":"src/main.py","operation":"edit","status":"modified","state":"active",
            "additions":47,"deletions":2,"reversible":true});
        let mut result = json!({"content":[{"type":"text","text":"body".repeat(30000)}],
            "details":{"changeStats":stats,"path":"src/main.py","root":"workspace","review":review},"isError":false});
        result["details"]["review"]["hunks"] =
            json!([{"header":"@@","lines":"diff".repeat(30000)}]);
        messages[1].tool_result = Some(result.clone());
        replace_messages(&db, &session.id, &messages).unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let original = std::fs::read(&path).unwrap();
        for _ in 0..2 {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    tool_content_limit: Some(4096),
                    ..ui_history_options()
                },
            )
            .unwrap()
            .unwrap();
            let tool = &page.messages[1];
            let preview = tool.tool_result.as_ref().unwrap();
            assert!(tool.display_truncated);
            assert_eq!(preview["details"]["changeStats"], stats);
            assert_eq!(preview["details"]["review"], review);
            assert_eq!(preview["details"]["path"], "src/main.py");
            assert_eq!(preview["details"]["root"], "workspace");
            assert!(serde_json::to_vec(preview).unwrap().len() < 4600);
        }
        let detail = get_session_message(&db, &session.id, &messages[1].id)
            .unwrap()
            .unwrap();
        assert_eq!(detail.tool_result, Some(result));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[test]
    fn tool_content_file_change_preview_preserves_small_multi_path_and_rollback_results() {
        let details = json!({"root":"workspace","path":"old.txt",
        "changeStats":{"version":1,"complete":false,"binary":true},
        "review":{"version":1,"snapshotId":"s","messageId":"c","path":"old.txt",
            "operation":"delete","status":"deleted","state":"rolledBack","additions":0,
            "deletions":4,"binary":true,"truncated":true,"reversible":false},
        "fileChanges":[
            {"path":"old.txt","root":"workspace","changeStats":{"version":1,"complete":true,"additions":0,"deletions":4}},
            {"path":"new.txt","root":"external","changeStats":{"version":1,"complete":true,"additions":4,"deletions":0}}
        ]});
        let small = json!({"details":details,"isError":false});
        let (preview, clipped) = preview_tool_result(small.clone(), 4096);
        assert!(!clipped);
        assert_eq!(preview, small);
        let mut large = small;
        large["content"] = json!("x".repeat(100000));
        let (preview, clipped) = preview_tool_result(large, 4096);
        assert!(clipped);
        assert_eq!(preview["details"], details);
        // Unrelated tool data keeps the original structural budget behavior.
        let unrelated = json!({"content":"x".repeat(10000),"details":{"path":"file","other":true}});
        assert_eq!(
            preview_tool_result(unrelated.clone(), 4096),
            preview_value(unrelated, 4096)
        );
    }

    #[test]
    fn tool_content_preview_preserves_file_change_metadata() {
        for root in ["workspace", "scratch", "external"] {
            for is_error in [false, true] {
                let result = json!({"content":[{"type":"text","text":"body".repeat(30000)}],
                    "details":{"changeStats":{"additions":47,"deletions":2,"complete":true,"version":1},
                        "ops":"large operation".repeat(10000),"path":"backend/domain_api.py","root":root,
                        "review":{"path":"backend/domain_api.py","root":root,
                            "before":{"exists":true,"hash":"old"},"after":{"exists":true,"hash":"new"},
                            "additions":47,"deletions":2,"reversible":true,
                            "hunks":[{"header":"@@","lines":"diff".repeat(10000)}]}},"isError":is_error});
                let (preview, truncated) = preview_tool_result(result.clone(), 4096);
                assert!(truncated);
                assert_eq!(
                    preview["details"]["changeStats"],
                    result["details"]["changeStats"]
                );
                assert_eq!(preview["details"]["path"], "backend/domain_api.py");
                assert_eq!(preview["details"]["root"], root);
                assert_eq!(preview["isError"], is_error);
                assert_eq!(preview["details"]["review"]["reversible"], true);
                assert!(preview["details"]["review"].get("hunks").is_none());
                assert!(serde_json::to_vec(&preview).unwrap().len() < 4600);
                let (again, _) = preview_tool_result(preview.clone(), 4096);
                assert_eq!(
                    again["details"]["changeStats"],
                    preview["details"]["changeStats"]
                );
            }
        }
    }

    #[test]
    fn tool_content_preview_caps_blocks_and_detail_is_lossless_without_persisting_marker() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = budget_messages(&[100_000]);
        messages[1].tool_args = Some(json!({"input": "a".repeat(100_000)}));
        messages[1].tool_result =
            Some(json!({"content": [{"type":"text", "text":"r".repeat(100_000)}]}));
        messages[2].content = "ordinary answer".repeat(1000);
        replace_messages(&db, &session.id, &messages).unwrap();
        let path = transcripts::transcript_path(db.data_dir(), &session.id).unwrap();
        let original = std::fs::read(&path).unwrap();
        let options = SessionReadOptions {
            content_limit: Some(65536),
            tool_content_limit: Some(4096),
            ..ui_history_options()
        };
        let page = get_session_with_options(&db, &session.id, options)
            .unwrap()
            .unwrap();
        let preview = &page.messages[1];
        assert_eq!(preview.content.chars().count(), 4096);
        assert!(preview.display_truncated);
        assert_eq!(
            serde_json::to_value(preview).unwrap()["displayTruncated"],
            true
        );
        assert!(
            preview.tool_args.as_ref().unwrap()["input"]
                .as_str()
                .unwrap()
                .len()
                <= 4096
        );
        assert!(
            preview.tool_result.as_ref().unwrap()["content"][0]["text"]
                .as_str()
                .unwrap()
                .len()
                <= 4096
        );
        assert_eq!(page.messages[2].content, messages[2].content);
        assert!(!page.messages[2].display_truncated);
        let mut record = ui_to_record(&messages[1]).0;
        assert!(cap_record_blocks_for_display(&mut record, 4096));
        assert!(record.blocks[0]["text"].as_str().unwrap().len() <= 4096);
        assert!(record.blocks[0]["args"]["input"].as_str().unwrap().len() <= 4096);
        assert!(
            record.blocks[0]["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .len()
                <= 4096
        );
        transcripts::INDEXED_MESSAGE_READS.with(|count| count.set(0));
        let detail = get_session_message(&db, &session.id, &messages[1].id)
            .unwrap()
            .unwrap();
        transcripts::INDEXED_MESSAGE_READS.with(|count| assert_eq!(count.get(), 1));
        assert_eq!(detail.content, messages[1].content);
        assert_eq!(detail.tool_args, messages[1].tool_args);
        assert_eq!(detail.tool_result, messages[1].tool_result);
        assert!(!detail.display_truncated);
        assert!(serde_json::to_value(&detail)
            .unwrap()
            .get("displayTruncated")
            .is_none());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(ui_to_record(preview)
            .0
            .meta
            .as_ref()
            .and_then(|meta| meta.get("displayTruncated"))
            .is_none());
        for full in [
            get_session(&db, &session.id),
            get_session_context(&db, &session.id),
        ] {
            let full = full.unwrap().unwrap();
            assert_eq!(full.messages[1].tool_result, messages[1].tool_result);
            assert!(!full.messages[1].display_truncated);
        }
        let tool_only = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                tool_content_limit: Some(4096),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert!(tool_only.messages[1].display_truncated);
        assert_eq!(tool_only.messages[2].content, messages[2].content);
    }

    #[test]
    fn folded_page_defers_command_output_but_retains_the_header_and_exact_detail() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = budget_messages(&[10_000]);
        let tool = &mut messages[1];
        tool.tool_name = Some("Bash".into());
        tool.tool_args = Some(json!({"command":"echo hi"}));
        tool.tool_result = Some(json!({"content":[{"type":"text","text":"output"}],
            "details":{"stdout":"output","stderr":"failure","exitCode":2,"truncated":true}}));
        replace_messages(&db, &session.id, &messages).unwrap();
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                folded_tool_details: true,
                tool_content_limit: Some(4096),
                ..ui_history_options()
            },
        )
        .unwrap()
        .unwrap();
        let head = &page.messages[1];
        assert!(head.display_truncated && head.content.is_empty());
        assert_eq!(head.tool_args, messages[1].tool_args);
        assert_eq!(
            head.tool_result,
            Some(json!({"details":{"exitCode":2,"truncated":true}}))
        );
        assert_eq!(page.messages[2].content, messages[2].content);
        let full = get_session_message(&db, &session.id, &head.id)
            .unwrap()
            .unwrap();
        assert_eq!(full.tool_result, messages[1].tool_result);
        assert_eq!(full.content, messages[1].content);

        // Generated images are visible even with the tool disclosure closed.
        messages[1].tool_result =
            Some(json!({"content":[{"type":"image","data":"abc"}],"details":{}}));
        let mut record = ui_to_record(&messages[1]).0;
        assert!(!defer_folded_output(&mut record));
        assert_eq!(record_to_ui(record).tool_result, messages[1].tool_result);
    }

    #[test]
    fn tool_content_detail_is_session_scoped_and_uses_last_physical_write() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let other = create_session(&db, None, None, None, None, None).unwrap();
        let message = user_msg("one", "original", "2025-05-01T00:00:00Z");
        append_message(&db, &first.id, &message, None).unwrap();
        assert!(get_session_message(&db, &other.id, "one")
            .unwrap()
            .is_none());
        assert!(get_session_message(&db, "missing", "one")
            .unwrap()
            .is_none());
        assert!(get_session_message(&db, &first.id, "unknown")
            .unwrap()
            .is_none());
        let mut record = ui_to_record(&message).0;
        record.blocks = json!([{"type":"text", "text":"last write"}]);
        transcripts::append_message(db.data_dir(), &first.id, &message.created_at, &record)
            .unwrap();
        let detail = get_session_message(&db, &first.id, "one").unwrap().unwrap();
        assert_eq!(detail.content, "last write");
        assert!(!detail.display_truncated);
        assert_eq!(session_layout(&db, &first.id).unwrap().message_count(), 2);
    }

    #[test]
    fn message_position_cache_tracks_rewrite_delete_truncate_and_session_scope() {
        let db = test_db();
        let first = create_session(&db, None, None, None, None, None).unwrap();
        let other = create_session(&db, None, None, None, None, None).unwrap();
        let message = user_msg("shared", "original", "2025-05-01T00:00:00Z");
        replace_messages(&db, &first.id, &[message.clone()]).unwrap();
        // Imported/legacy transcripts can carry the same physical ID in two sessions.
        let mut other_record = ui_to_record(&message).0;
        other_record.blocks = json!([{"type":"text", "text":"other session"}]);
        transcripts::append_message(db.data_dir(), &other.id, &message.created_at, &other_record)
            .unwrap();
        assert_eq!(
            get_session_message(&db, &first.id, "shared")
                .unwrap()
                .unwrap()
                .content,
            "original"
        );
        assert_eq!(
            get_session_message(&db, &other.id, "shared")
                .unwrap()
                .unwrap()
                .content,
            "other session"
        );
        let path = transcripts::transcript_path(db.data_dir(), &first.id).unwrap();
        let before = std::fs::read(&path).unwrap();
        for id in ["shared", "missing"] {
            transcripts::LAYOUT_READ_IO.with(|io| io.set((0, 0)));
            let selected = get_session_message(&db, &first.id, id).unwrap();
            transcripts::LAYOUT_READ_IO
                .with(|io| assert_eq!(io.get().0, usize::from(selected.is_some())));
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);

        // Equal-length replacement defeats file-length-only freshness checks.
        let replacement = user_msg("change", "replaced", &message.created_at);
        replace_messages(&db, &first.id, &[replacement.clone()]).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before.len() as u64);
        assert!(get_session_message(&db, &first.id, "shared")
            .unwrap()
            .is_none());
        assert_eq!(
            get_session_message(&db, &first.id, "change")
                .unwrap()
                .unwrap()
                .content,
            "replaced"
        );
        let mut edited = replacement.clone();
        edited.content = "same id new body".into();
        replace_messages(&db, &first.id, &[edited.clone()]).unwrap();
        assert_eq!(
            get_session_message(&db, &first.id, "change")
                .unwrap()
                .unwrap()
                .content,
            edited.content
        );
        append_message(
            &db,
            &first.id,
            &user_msg("tail", "tail", &message.created_at),
            None,
        )
        .unwrap();
        assert!(get_session_message(&db, &first.id, "tail")
            .unwrap()
            .is_some());
        let unchanged = std::fs::read(&path).unwrap();
        assert!(delete_message(&db, &first.id, "shared").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), unchanged);
        assert_eq!(delete_message(&db, &first.id, "change").unwrap(), 1);
        assert!(get_session_message(&db, &first.id, "change")
            .unwrap()
            .is_none());
        assert!(get_session_message(&db, &first.id, "tail")
            .unwrap()
            .is_some());
        assert_eq!(
            truncate_from(&db, &first.id, Some("tail"), None)
                .unwrap()
                .kept_count,
            0
        );
        assert!(get_session_message(&db, &first.id, "tail")
            .unwrap()
            .is_none());
        assert_eq!(
            get_session_message(&db, &other.id, "shared")
                .unwrap()
                .unwrap()
                .content,
            "other session"
        );
        assert!(delete_session(&db, &first.id).unwrap());
        assert!(get_session_message(&db, &first.id, "shared")
            .unwrap()
            .is_none());
        assert_eq!(
            get_session_message(&db, &other.id, "shared")
                .unwrap()
                .unwrap()
                .content,
            "other session"
        );
    }

    #[test]
    fn tool_content_marker_tracks_actual_clipping_and_assistant_block_arguments() {
        let mut message = user_msg("small", "small", "2025-05-01T00:00:00Z");
        message.role = "tool".into();
        message.tool_result = Some(json!({"ok":true}));
        let record = ui_to_record(&message).0;
        assert!(!record_to_ui_for_display(record.clone(), 4096).display_truncated);
        let mut assistant = record;
        assistant.role = "assistant".into();
        assistant.blocks = json!([
            {"type":"text", "text":"normal answer"},
            {"type":"tool_call", "args":{"input":"x".repeat(100_000)}}
        ]);
        let options = SessionReadOptions {
            tool_content_limit: Some(1),
            content_limit: Some(65536),
            ..Default::default()
        };
        let preview = record_to_ui_with_options(assistant.clone(), &options);
        assert_eq!(preview.content, "normal answer");
        assert!(preview.display_truncated);
        assert!(!record_to_ui(assistant).display_truncated);
        let focused = record_to_ui_with_options(
            ui_to_record(&user_msg("focus", &"x".repeat(10000), "now")).0,
            &SessionReadOptions {
                content_limit: Some(128),
                message_around: Some("focus".into()),
                ..Default::default()
            },
        );
        assert_eq!(focused.content.len(), 10000);
        assert!(!focused.display_truncated);
    }

    #[test]
    fn tool_content_structural_budget_bounds_numeric_arrays_and_detail_stays_full() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let numbers = json!(vec![vec![1; 256]; 256]);
        let mut tool = user_msg("numeric-tool", "small", "2025-05-01T00:00:00Z");
        tool.role = "tool".into();
        tool.tool_result = Some(numbers.clone());
        tool.tool_args = Some(numbers.clone());
        append_message(&db, &session.id, &tool, None).unwrap();
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                tool_content_limit: Some(4096),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        let preview = &page.messages[0];
        assert!(preview.display_truncated);
        assert_eq!(preview.content, "small");
        for value in [&preview.tool_result, &preview.tool_args] {
            let value = value.as_ref().unwrap();
            assert!(value.as_array().unwrap().len() < 16);
            // Marker overhead is intentionally outside the soft source budget.
            assert!(serde_json::to_vec(value).unwrap().len() < 4608);
        }
        let detail = get_session_message(&db, &session.id, "numeric-tool")
            .unwrap()
            .unwrap();
        assert!(!detail.display_truncated);
        assert_eq!(detail.tool_result, Some(numbers.clone()));
        assert_eq!(detail.tool_args, Some(numbers));
    }

    #[test]
    fn tool_content_structural_budget_counts_keys_booleans_and_escaped_strings() {
        let long_key = "k".repeat(100_000);
        let mut object = serde_json::Map::new();
        object.insert(long_key.clone(), json!(true));
        let (preview, clipped) = preview_value(Value::Object(object), 4096);
        assert!(clipped);
        assert!(preview.get(&long_key).is_none());
        assert_eq!(preview, json!({"_truncated":true}));

        let flags: serde_json::Map<String, Value> = (0..256)
            .map(|i| (format!("flags-{i:03}"), json!(vec![true; 256])))
            .collect();
        let (preview, clipped) = preview_value(Value::Object(flags), 4096);
        assert!(clipped);
        assert!(preview.as_object().unwrap().len() < 8);
        assert_eq!(preview["_truncated"], true);
        assert!(serde_json::to_vec(&preview).unwrap().len() < 4608);

        for text in [
            "\u{0001}".repeat(4096),
            "界".repeat(4096),
            "\"".repeat(4096),
        ] {
            let (preview, clipped) = preview_value(json!(text), 4096);
            assert!(clipped);
            assert!(serde_json::to_vec(&preview).unwrap().len() <= 4096);
        }
    }

    #[test]
    fn tool_content_structural_budget_keeps_small_values_and_caps_depth() {
        let small = json!({
            "ok": true, "false": false, "none": null,
            "numbers": [0, -1, 1.25, 1e100],
            "text": "a\\b\n界", "nested": [{"key": "value"}],
            "empty": [{}, [], ""]
        });
        let (preview, clipped) = preview_value(small.clone(), 4096);
        assert_eq!(preview, small);
        assert!(!clipped);

        let mut deep = json!(true);
        for _ in 0..80 {
            deep = Value::Array(vec![deep, json!(false)]);
        }
        let (preview, clipped) = preview_value(deep, 1_000_000);
        assert!(clipped);
        let mut node = &preview;
        let mut depth = 0;
        while let Some(array) = node.as_array() {
            depth += 1;
            node = &array[0];
        }
        assert_eq!(depth, 32);
        assert_eq!(node, "[truncated for display]");
        assert!(serde_json::to_vec(&preview).unwrap().len() < 2048);
    }

    fn strict_options(limit: i64, byte_budget: Option<u64>) -> SessionReadOptions {
        SessionReadOptions {
            strict_history: true,
            message_limit: Some(limit),
            history_byte_budget: byte_budget,
            ..Default::default()
        }
    }

    #[test]
    fn assistant_identity_follows_registration_in_list_and_summary() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let identity = || {
            serde_json::to_value(get_session_summary(&db, &session.id).unwrap().unwrap()).unwrap()
                ["personalAssistant"]
                .clone()
        };
        assert!(identity().is_null());
        crate::assistant_identity::register(&db, &session.id).unwrap();
        assert_eq!(identity(), true);
        assert_eq!(
            serde_json::to_value(list_sessions(&db).unwrap()).unwrap()[0]["personalAssistant"],
            true
        );
    }

    #[test]
    fn strict_history_long_turn_page_is_bounded_and_reports_the_request_anchor() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = vec![user_msg(
            "request",
            "open the long turn",
            "2025-05-01T00:00:00Z",
        )];
        for index in 0..40 {
            let mut tool = user_msg(
                &format!("tool-{index}"),
                &"x".repeat(64),
                "2025-05-01T00:00:00Z",
            );
            tool.role = "tool".into();
            tool.tool_name = Some("Read".into());
            tool.tool_duration_ms = Some(2);
            messages.push(tool);
        }
        replace_messages(&db, &session.id, &messages).unwrap();
        let page = get_session_with_options(&db, &session.id, strict_options(5, Some(16 * 1024)))
            .unwrap()
            .unwrap();
        // Five physical rows, never the whole 41-row turn.
        assert_eq!(page.messages.len(), 5);
        assert_eq!(page.message_start, Some(36));
        assert_eq!(page.message_end, Some(41));
        assert_eq!(page.has_more_before, Some(true));
        assert_eq!(page.has_more_after, Some(false));
        assert!(serde_json::to_vec(&page.messages).unwrap().len() <= 16 * 1024);
        // Every row names the persisted turn it belongs to.
        for message in &page.messages {
            assert_eq!(message.turn_id.as_deref(), Some("request"));
        }
        // The request that opened the turn lies 36 rows before the page and is
        // still reported as a bounded anchor, without moving the page cursor.
        assert_eq!(page.history_turns.len(), 1);
        let turn = &page.history_turns[0];
        assert_eq!(turn.turn_id, "request");
        assert!(turn.partial_before);
        assert!(!turn.partial_after);
        assert_eq!(turn.request.as_ref().unwrap().id, "request");
        assert_eq!(turn.request.as_ref().unwrap().content, "open the long turn");
        assert_eq!(turn.steps, Some(40));
        assert_eq!(turn.duration_ms, Some(2));
        let mut older = strict_options(5, None);
        older.message_before = page.message_start;
        let previous = get_session_with_options(&db, &session.id, older)
            .unwrap()
            .unwrap();
        assert_eq!(previous.history_turns[0].steps, Some(40));
        assert!(previous.history_turns[0].partial_after);
    }

    #[test]
    fn strict_history_reports_whole_turn_tool_actions_on_partial_pages() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = vec![user_msg("request", "start", "2025-05-01T00:00:00Z")];
        for (index, name) in [
            "Bash",
            "ReadContext",
            "Read",
            "Grep",
            "private-tool",
            "PatchEdit",
        ]
        .iter()
        .enumerate()
        {
            let mut tool = user_msg(&format!("tool-{index}"), "", "2025-05-01T00:00:01Z");
            tool.role = "tool".into();
            tool.tool_name = Some((*name).into());
            tool.tool_args = Some(json!({"key": "private-arg"}));
            tool.tool_result = Some(json!("private-output"));
            if *name == "Grep" {
                tool.parent_tool_call_id = Some("parent".into());
            }
            messages.push(tool);
        }
        let mut answer = user_msg("answer", "done", "2025-05-01T00:00:02Z");
        answer.role = "assistant".into();
        messages.push(answer);
        replace_messages(&db, &session.id, &messages).unwrap();

        // Even an answer-only tail and a single older row agree on the full turn.
        for before in [None, Some(3)] {
            let mut options = strict_options(1, Some(16 * 1024));
            options.message_before = before;
            let page = get_session_with_options(&db, &session.id, options)
                .unwrap()
                .unwrap();
            assert_eq!(page.messages.len(), 1);
            assert_eq!(page.message_end, before.or(Some(8)));
            assert!(serde_json::to_vec(&page).unwrap().len() <= 16 * 1024);
            let turn = serde_json::to_value(&page.history_turns[0]).unwrap();
            assert_eq!(turn["steps"], 5);
            assert_eq!(turn["durationMs"], 2000);
            assert_eq!(turn["toolActions"], json!(["run", "read", "use", "edit"]));
            assert!(!turn.to_string().contains("private-"));
        }
    }

    #[test]
    fn strict_history_huge_rows_fit_the_budget_and_chunks_reconstruct_losslessly() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let unicode = "界🙂\n\"\\".repeat(20_000);
        let mut tool = user_msg("tool-huge", &unicode, "2025-05-01T00:00:00Z");
        tool.role = "tool".into();
        tool.tool_name = Some("Bash".into());
        tool.tool_result = Some(json!({"stdout": "y".repeat(200_000)}));
        let mut user = user_msg("request", &"z".repeat(100_000), "2025-05-01T00:00:00Z");
        user.thinking = Some("t".repeat(80_000));
        replace_messages(&db, &session.id, &[user, tool]).unwrap();

        let budget = 8 * 1024;
        let page = get_session_with_options(&db, &session.id, strict_options(4, Some(budget)))
            .unwrap()
            .unwrap();
        assert!(!page.messages.is_empty() && page.messages.len() < 2);
        assert!(serde_json::to_vec(&page.messages).unwrap().len() <= budget as usize);
        for message in &page.messages {
            assert!(message.display_truncated);
            assert!(serde_json::to_vec(message).unwrap().len() <= 4096);
        }
        // One huge turn still ships its request anchor inside the same budget.
        assert_eq!(page.history_turns.len(), 1);
        let anchor = page.history_turns[0].request.as_ref().unwrap();
        assert_eq!(anchor.id, "request");
        assert!(anchor.display_truncated);
        assert!(anchor.content.chars().count() < 100_000);
        assert_eq!(
            page.history_turns[0].partial_before,
            page.messages.first().map(|message| message.id.as_str()) != Some("request")
        );
        assert!(serde_json::to_vec(&page.history_turns).unwrap().len() <= budget as usize);

        // The canonical row is untouched; detail paging rebuilds it exactly.
        let detail = get_session_message(&db, &session.id, "tool-huge")
            .unwrap()
            .unwrap();
        assert_eq!(detail.content, unicode);
        let full = serde_json::to_string(&detail).unwrap();
        assert!(full.len() > 200_000);
        let mut rebuilt = String::new();
        let mut offset = 0usize;
        loop {
            let chunk = get_session_message_chunk(&db, &session.id, "tool-huge", offset, 1000)
                .unwrap()
                .unwrap();
            assert!(chunk.text.chars().count() <= 1000);
            rebuilt.push_str(&chunk.text);
            let Some(next) = chunk.next_offset else {
                break;
            };
            assert_eq!(next, offset + chunk.text.chars().count());
            offset = next;
        }
        assert_eq!(rebuilt, full);
        // Offsets are characters, so a multi-byte tail is addressable.
        let tail = get_session_message_chunk(
            &db,
            &session.id,
            "tool-huge",
            full.chars().count() + 5,
            1000,
        )
        .unwrap()
        .unwrap();
        assert!(tail.text.is_empty());
        assert!(tail.next_offset.is_none());
        assert!(
            get_session_message_chunk(&db, &session.id, "missing", 0, 1000)
                .unwrap()
                .is_none()
        );
        assert!(
            get_session_message_chunk(&db, "missing", "tool-huge", 0, 1000)
                .unwrap()
                .is_none()
        );
        // Default details and the uncapped model context are unchanged.
        assert_eq!(
            detail.tool_result.as_ref().unwrap()["stdout"]
                .as_str()
                .unwrap()
                .len(),
            200_000
        );
        assert_eq!(
            get_session(&db, &session.id).unwrap().unwrap().messages[1]
                .content
                .chars()
                .count(),
            100_000
        );
    }

    #[test]
    fn display_message_chunks_exclude_metadata_and_preserve_unicode() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let body = "正文🙂\n第二行".repeat(4000);
        let mut assistant = user_msg("answer", &body, "2025-05-01T00:00:00Z");
        assistant.role = "assistant".into();
        assistant.thinking = Some("internal reasoning".into());
        assistant.usage = Some(MessageUsage {
            input_tokens: 123,
            output_tokens: 4,
            total_tokens: 127,
            cache_read_tokens: None,
            cache_write_tokens: None,
            reasoning_tokens: None,
        });
        assistant.hosted_search = Some(json!({"replay": [{"wire": "internal search"}]}));
        append_message(&db, &session.id, &assistant, None).unwrap();
        let mut rebuilt = String::new();
        let mut offset = 0;
        loop {
            let chunk = get_session_message_display_chunk(&db, &session.id, "answer", offset, 997)
                .unwrap()
                .unwrap();
            assert!(chunk.text.chars().count() <= 997);
            rebuilt.push_str(&chunk.text);
            match chunk.next_offset {
                Some(next) => {
                    assert_eq!(next, offset + chunk.text.chars().count());
                    offset = next;
                }
                None => break,
            }
        }
        assert_eq!(rebuilt, body);
        let capped = get_session_message_display_chunk(&db, &session.id, "answer", 0, usize::MAX)
            .unwrap()
            .unwrap();
        assert_eq!(capped.text.chars().count(), MESSAGE_CHUNK_MAX_CHARS);
        assert_eq!(capped.next_offset, Some(MESSAGE_CHUNK_MAX_CHARS));
        let end = get_session_message_display_chunk(
            &db,
            &session.id,
            "answer",
            body.chars().count(),
            1000,
        )
        .unwrap()
        .unwrap();
        assert!(end.text.is_empty() && end.next_offset.is_none());
        assert!(
            get_session_message_display_chunk(&db, &session.id, "missing", 0, 1000)
                .unwrap()
                .is_none()
        );
        // Raw reads remain available for callers that explicitly need the record.
        let raw = get_session_message_chunk(&db, &session.id, "answer", 0, MESSAGE_CHUNK_MAX_CHARS)
            .unwrap()
            .unwrap();
        assert!(raw.text.starts_with("{\"id\":"));
    }

    #[test]
    fn display_tool_chunks_preserve_result_without_the_message_envelope() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        for (id, result, expected) in [
            (
                "object",
                Some(json!({"stdout": "实际工具结果🙂"})),
                "{\n  \"stdout\": \"实际工具结果🙂\"\n}",
            ),
            (
                "string",
                Some(json!("实际工具结果🙂\n第二行")),
                "实际工具结果🙂\n第二行",
            ),
            ("fallback", None, "tool content"),
        ] {
            let mut tool = user_msg(id, "tool content", "2025-05-01T00:00:01Z");
            tool.role = "tool".into();
            tool.tool_args = Some(json!({"command": "internal args"}));
            tool.tool_result = result;
            append_message(&db, &session.id, &tool, None).unwrap();
            let chunk = get_session_message_display_chunk(&db, &session.id, id, 0, 1000)
                .unwrap()
                .unwrap();
            assert_eq!(chunk.text, expected);
            assert!(chunk.next_offset.is_none());
        }
    }
    #[test]
    fn strict_history_counts_progress_search_and_errors_across_incremental_reads() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let request = user_msg("u", "check", "2025-05-01T00:00:00Z");
        let mut progress = user_msg("a", "reading", "2025-05-01T00:00:01Z");
        progress.role = "assistant".into();
        progress.hosted_search = Some(json!({"rounds":[{"id":"r1"},{"id":"r2"}]}));
        replace_messages(&db, &session.id, &[request, progress]).unwrap();
        let read = || {
            get_session_with_options(&db, &session.id, strict_options(1, None))
                .unwrap()
                .unwrap()
                .history_turns
                .remove(0)
        };
        let initial = read();
        assert_eq!(initial.steps, Some(2));
        assert_eq!(
            serde_json::to_value(initial).unwrap()["toolActions"],
            json!([])
        );
        let mut nested = user_msg("nested", "child", "2025-05-01T00:00:02Z");
        nested.role = "tool".into();
        nested.parent_tool_call_id = Some("parent".into());
        append_message(&db, &session.id, &nested, None).unwrap();
        let mut error = user_msg("error", "", "2025-05-01T00:00:03Z");
        error.role = "assistant".into();
        error.status = Some("error".into());
        append_message(&db, &session.id, &error, None).unwrap();
        let turn = read();
        assert_eq!(turn.steps, Some(3));
        assert_eq!(turn.duration_ms, Some(3000));
    }

    #[test]
    fn strict_history_turn_ownership_ignores_system_steering_and_nested_rows() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let turn = begin_turn(&db, &session.id, None, None).unwrap();
        let request = user_msg("request", "first", "2025-05-01T00:00:00Z");
        append_message(&db, &session.id, &request, Some(&turn)).unwrap();
        let mut notice = user_msg("system-notice", "context notice", "2025-05-01T00:00:00Z");
        notice.role = "system".into();
        append_message(&db, &session.id, &notice, None).unwrap();
        let mut steering = user_msg("steering", "keep going", "2025-05-01T00:00:01Z");
        steering.steering = Some(true);
        append_message(&db, &session.id, &steering, None).unwrap();
        let mut nested = user_msg("nested", "child report", "2025-05-01T00:00:02Z");
        nested.parent_tool_call_id = Some("task".into());
        append_message(&db, &session.id, &nested, None).unwrap();
        let mut assistant = user_msg("assistant-1", "answer", "2025-05-01T00:00:03Z");
        assistant.role = "assistant".into();
        assistant.response_duration_ms = Some(7);
        append_message(&db, &session.id, &assistant, None).unwrap();
        append_message(
            &db,
            &session.id,
            &user_msg("request-2", "second", "2025-05-01T00:00:04Z"),
            None,
        )
        .unwrap();
        let mut assistant = user_msg("assistant-2", "answer", "2025-05-01T00:00:05Z");
        assistant.role = "assistant".into();
        append_message(&db, &session.id, &assistant, None).unwrap();

        let page = get_session_with_options(&db, &session.id, strict_options(5, None))
            .unwrap()
            .unwrap();
        assert_eq!(page.message_start, Some(2));
        assert_eq!(page.message_end, Some(7));
        assert_eq!(page.messages.len(), 5);
        // Steering, nested subagent and system rows stay inside the request's
        // turn instead of starting one of their own.
        let turn_id = turn.clone();
        for message in &page.messages[..3] {
            assert_eq!(message.turn_id.as_deref(), Some(turn_id.as_str()));
        }
        for message in &page.messages[3..] {
            assert_eq!(message.turn_id.as_deref(), Some("request-2"));
        }
        assert_eq!(page.history_turns.len(), 2);
        assert_eq!(page.history_turns[0].turn_id, turn);
        assert_eq!(
            page.history_turns[0].request.as_ref().unwrap().id,
            "request"
        );
        assert!(page.history_turns[0].partial_before);
        assert!(!page.history_turns[0].partial_after);
        assert_eq!(page.history_turns[0].steps, Some(0));
        assert_eq!(page.history_turns[0].duration_ms, Some(3007));
        assert_eq!(page.history_turns[1].turn_id, "request-2");
        assert_eq!(
            page.history_turns[1].request.as_ref().unwrap().id,
            "request-2"
        );
        assert!(!page.history_turns[1].partial_before);
        assert!(!page.history_turns[1].partial_after);
    }

    #[test]
    fn strict_history_duplicates_keep_the_newest_write_and_pages_advance() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = vec![user_msg("request", "start", "2025-05-01T00:00:00Z")];
        for index in 0..6 {
            let mut tool = user_msg(
                &format!("tool-{index}"),
                &"x".repeat(8192),
                "2025-05-01T00:00:00Z",
            );
            tool.role = "tool".into();
            tool.tool_name = Some("Read".into());
            messages.push(tool);
        }
        replace_messages(&db, &session.id, &messages).unwrap();
        // Simulate a historical duplicate physical write. The public append
        // API is idempotent and deliberately cannot create this fixture.
        let mut retried = messages[6].clone();
        retried.content = "newest".into();
        let (record, _) = ui_to_record(&retried);
        transcripts::append_message(db.data_dir(), &session.id, &session.created_at, &record)
            .unwrap();
        invalidate_transcript_layout(&session.id);

        // A page wide enough for the window keeps only the newest write.
        let page = get_session_with_options(&db, &session.id, strict_options(8, Some(512 * 1024)))
            .unwrap()
            .unwrap();
        assert_eq!(page.messages.len(), 7);
        assert_eq!(
            page.messages
                .iter()
                .filter(|message| message.id == "tool-5")
                .count(),
            1
        );
        assert_eq!(page.messages.last().unwrap().id, "tool-5");
        assert_eq!(page.messages.last().unwrap().content, "newest");
        let header = serde_json::to_value(&page.history_turns[0]).unwrap();
        assert!(header.get("toolActions").is_none());
        assert_eq!(
            get_session_message(&db, &session.id, "tool-5")
                .unwrap()
                .unwrap()
                .content,
            "newest"
        );

        // Undersized pages still advance the physical cursor and never loop.
        let mut before = None;
        let mut reached = std::collections::HashSet::new();
        let mut pages = 0;
        loop {
            let page = get_session_with_options(
                &db,
                &session.id,
                SessionReadOptions {
                    message_before: before,
                    ..strict_options(3, Some(4096))
                },
            )
            .unwrap()
            .unwrap();
            pages += 1;
            assert!(pages < 20, "cursor must advance");
            let start = page.message_start.unwrap();
            let end = page.message_end.unwrap();
            assert!(start < end);
            assert_eq!(end, before.unwrap_or(8));
            assert_eq!(page.has_more_before, Some(start > 0));
            for message in page.messages {
                reached.insert(message.id);
            }
            if start == 0 {
                break;
            }
            before = Some(start);
        }
        assert_eq!(reached.len(), 7);
    }

    #[test]
    fn strict_history_off_keeps_legacy_whole_turn_pages_and_uncapped_reads() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let mut messages = vec![user_msg("request", "start", "2025-05-01T00:00:00Z")];
        for index in 0..5 {
            let mut tool = user_msg(&format!("tool-{index}"), "output", "2025-05-01T00:00:00Z");
            tool.role = "tool".into();
            tool.tool_name = Some("Read".into());
            messages.push(tool);
        }
        replace_messages(&db, &session.id, &messages).unwrap();
        let legacy = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_limit: Some(2),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        // The legacy page still extends backwards to the turn boundary.
        assert_eq!(legacy.messages.len(), 6);
        assert_eq!(legacy.message_start, Some(0));
        assert!(legacy.history_turns.is_empty());
        assert!(legacy
            .messages
            .iter()
            .all(|message| message.turn_id.is_none()));

        let strict = get_session_with_options(&db, &session.id, strict_options(2, None))
            .unwrap()
            .unwrap();
        // The strict page never reaches past its physical window.
        assert_eq!(strict.messages.len(), 2);
        assert_eq!(strict.message_start, Some(4));
        assert_eq!(strict.messages[0].id, "tool-3");
        assert_eq!(strict.history_turns.len(), 1);
        assert!(strict
            .messages
            .iter()
            .all(|message| message.turn_id.as_deref() == Some("request")));

        // Model context and default reads remain uncapped and unchanged.
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            6
        );
        assert_eq!(
            get_session_context(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            6
        );
    }

    #[test]
    fn strict_history_whole_response_budget_includes_many_headers_and_navigation_parent() {
        let db = test_db();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let messages = (0..200)
            .map(|i| {
                user_msg(
                    &format!("request-{i}"),
                    &"界\"\\".repeat(2000),
                    "2025-05-01T00:00:00Z",
                )
            })
            .collect::<Vec<_>>();
        replace_messages(&db, &session.id, &messages).unwrap();
        for budget in [8 * 1024, 32 * 1024, 512 * 1024] {
            let page =
                get_session_with_options(&db, &session.id, strict_options(200, Some(budget)))
                    .unwrap()
                    .unwrap();
            assert!(!page.messages.is_empty());
            assert!(serde_json::to_vec(&page).unwrap().len() <= budget as usize);
            assert_eq!(page.message_end, Some(200));
        }

        let call_id = "call-".repeat(100);
        let mut parent = user_msg("task", &"x".repeat(2_000_000), "2025-05-01T00:00:01Z");
        parent.role = "tool".into();
        parent.tool_call_id = Some(call_id.clone());
        parent.tool_name = Some("Task".into());
        parent.tool_result = Some(json!({"output": "y".repeat(2_000_000)}));
        let mut child = user_msg("child", "nested output", "2025-05-01T00:00:02Z");
        child.role = "assistant".into();
        child.parent_tool_call_id = Some(call_id.clone());
        replace_messages(&db, &session.id, &[messages[0].clone(), parent, child]).unwrap();
        let page = get_session_with_options(
            &db,
            &session.id,
            SessionReadOptions {
                message_around: Some("child".into()),
                ..strict_options(1, Some(32 * 1024))
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            page.messages[0].parent_tool_call_id.as_deref(),
            Some(call_id.as_str())
        );
        let navigation = page.navigation_parent.as_ref().unwrap();
        assert_eq!(navigation.id, "task");
        assert_eq!(navigation.tool_call_id.as_deref(), Some(call_id.as_str()));
        assert!(navigation.display_truncated);
        assert!(serde_json::to_vec(&page).unwrap().len() <= 32 * 1024);
        assert_eq!(
            get_session_message(&db, &session.id, "task")
                .unwrap()
                .unwrap()
                .content
                .len(),
            2_000_000
        );
    }
}
