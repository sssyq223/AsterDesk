//! Opaque provider replay metadata for assistant transcript rows.
//!
//! The agent runtime owns provider identity, original block shape and replay
//! validation. Host-core only preserves the exact JSON it was handed as one
//! additive `providerReplay` block, so reopening a transcript reproduces the
//! original provider blocks without a SQL schema migration.

use serde_json::{Map, Value};

pub(crate) const BLOCK_TYPE: &str = "providerReplay";

pub(crate) fn is_block(block: &Value) -> bool {
    block.get("type").and_then(Value::as_str) == Some(BLOCK_TYPE)
}

/// Canonical additive block for an assistant row. Replay metadata is never
/// stored on user, tool or other rows.
pub(crate) fn canonical_block(role: &str, metadata: Option<&Value>) -> Option<Value> {
    if role != "assistant" {
        return None;
    }
    let metadata = metadata?;
    let mut block = Map::new();
    block.insert("type".into(), Value::String(BLOCK_TYPE.into()));
    block.insert("replay".into(), metadata.clone());
    Some(Value::Object(block))
}

/// First replay payload in a canonical block, preserved verbatim. A block
/// without `replay`, or a record without the block, reads as absent.
pub(crate) fn metadata_from_blocks(blocks: &[Value]) -> Option<Value> {
    blocks
        .iter()
        .find(|block| is_block(block))
        .and_then(|block| block.get("replay"))
        .cloned()
}
