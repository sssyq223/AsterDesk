//! Compact, payload-free facts collected while decoding the identity index.
use super::{MessageRecord, TranscriptLayout};
use serde_json::Value;

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct RowMetric {
    time_ms: i64,
    steps: u32,
    answer: bool,
    terminal: bool,
}

impl RowMetric {
    pub(super) fn from_record(row: &MessageRecord) -> Self {
        let meta = row.meta.as_ref();
        if meta
            .and_then(|m| m.get("parentToolCallId"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            return Self::default();
        }
        let timestamp = |value: &str| {
            chrono::DateTime::parse_from_rfc3339(value)
                .ok()
                .map(|time| time.timestamp_millis())
        };
        let created = timestamp(&row.created_at).unwrap_or(0);
        let mut result = Self {
            time_ms: created,
            ..Self::default()
        };
        let mut blocks = row.blocks.as_array().into_iter().flatten();
        if row.role == "tool" {
            result.steps = 1;
            if let Some(call) = blocks.find(|block| block["type"] == "tool_call") {
                result.time_ms = call["completedAt"]
                    .as_str()
                    .and_then(timestamp)
                    .unwrap_or_else(|| {
                        created.saturating_add(call["durationMs"].as_i64().unwrap_or(0).max(0))
                    });
            }
            return result;
        }
        if row.role != "assistant" {
            return if row.role == "user" {
                result
            } else {
                Self::default()
            };
        }
        let duration = meta
            .and_then(|m| m.get("responseDurationMs"))
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(0);
        result.time_ms = created.saturating_add(duration);
        let error = meta.is_some_and(|m| m.get("error").is_some_and(|v| !v.is_null()));
        result.terminal = error
            || matches!(
                meta.and_then(|m| m.get("status")).and_then(Value::as_str),
                Some("aborted" | "error")
            );
        for block in blocks {
            match block["type"].as_str() {
                Some("text") if block["text"].as_str().is_some_and(|s| !s.trim().is_empty()) => {
                    result.answer = true
                }
                Some("hostedSearch") if !error => {
                    result.steps += block["rounds"].as_array().map_or_else(
                        || {
                            u32::from(
                                ["sources", "queries"]
                                    .iter()
                                    .any(|k| block[*k].as_array().is_some_and(|v| !v.is_empty())),
                            )
                        },
                        |v| v.iter().filter(|r| r.is_object()).count() as u32,
                    );
                }
                _ => {}
            }
        }
        result
    }
}

impl TranscriptLayout {
    /// Do not claim totals for a torn or duplicate-ID transcript. An older
    /// physical row may have been superseded outside the current window.
    pub(crate) fn turn_metrics(&self, start: usize, end: usize) -> Option<(i64, Option<i64>)> {
        if !self.has_unique_complete_positions() {
            return None;
        }
        let rows = self.metrics.get(start..end)?;
        let begin = rows.first()?.time_ms;
        let mut finish = begin;
        let mut count = 0;
        let mut last_answer = false;
        for row in rows {
            finish = finish.max(row.time_ms);
            count += i64::from(row.steps) + i64::from(row.answer);
            if row.answer || row.terminal || row.steps > 0 {
                last_answer = row.answer;
            }
        }
        Some((
            count - i64::from(last_answer),
            (begin > 0 && finish > begin).then(|| finish - begin),
        ))
    }
}
