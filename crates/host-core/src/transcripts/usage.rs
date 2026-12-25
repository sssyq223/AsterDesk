//! Shared usage projection for full messages and the payload-free history index.
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageUsage {
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<i64>,
    pub total_tokens: i64,
}

impl MessageUsage {
    pub(crate) fn from_meta(meta: &Value) -> Option<Self> {
        let value = meta.get("usage")?;
        let input_tokens = value.get("inputTokens").and_then(|v| v.as_i64())?;
        let output_tokens = value.get("outputTokens").and_then(|v| v.as_i64())?;
        let total_tokens = value
            .get("totalTokens")
            .and_then(|v| v.as_i64())
            .unwrap_or(input_tokens.saturating_add(output_tokens));
        Some(MessageUsage {
            input_tokens,
            output_tokens,
            cache_read_tokens: value.get("cacheReadTokens").and_then(|v| v.as_i64()),
            cache_write_tokens: value.get("cacheWriteTokens").and_then(|v| v.as_i64()),
            reasoning_tokens: value.get("reasoningTokens").and_then(|v| v.as_i64()),
            total_tokens,
        })
    }

    pub(crate) fn occupied(&self) -> i64 {
        let occupied = [
            self.input_tokens,
            self.output_tokens,
            self.reasoning_tokens.unwrap_or(0),
            self.cache_read_tokens.unwrap_or(0),
            self.cache_write_tokens.unwrap_or(0),
        ]
        .into_iter()
        .fold(0_i64, |total, value| total.saturating_add(value.max(0)));
        if occupied > 0 {
            occupied
        } else {
            self.total_tokens.max(0)
        }
    }
}
