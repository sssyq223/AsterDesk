//! Compact, payload-free facts collected while decoding the identity index.
use super::{MessageRecord, MessageUsage, TranscriptLayout};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Mirror chat-ui's getToolAction. Only the category survives indexing, not
/// the tool name, arguments or result. The optional enum fits RowMetric's padding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ToolAction {
    Read,
    ViewImage,
    List,
    Search,
    Write,
    Edit,
    Run,
    Script,
    Fetch,
    Fork,
    Delegate,
    Use,
}

impl ToolAction {
    fn from_name(name: &str) -> Self {
        let normalize = |text: &str| {
            text.chars()
                .flat_map(char::to_lowercase)
                .filter(char::is_ascii_alphanumeric)
                .collect::<String>()
        };
        let normalized = normalize(name);
        let suffix = |aliases: &[&str]| aliases.iter().any(|alias| normalized.ends_with(alias));
        match normalized.as_str() {
            "readcontext" => return Self::Read,
            "run" | "command" => return Self::Run,
            "exec" => return Self::Script,
            _ => {}
        }
        // Only a dot-delimited namespace may precede a delegation tool.
        let bare = name.rsplit_once('.').map(|(_, tail)| normalize(tail));
        match bare.as_deref().unwrap_or(&normalized) {
            "task" | "subagent" | "taskwait" | "tasklist" | "taskstop" => Self::Delegate,
            _ if suffix(&["viewimage"]) => Self::ViewImage,
            _ if suffix(&["websearch", "searchquery", "fetch", "http", "browser"]) => Self::Fetch,
            _ if suffix(&["read", "readfile", "fileread"]) => Self::Read,
            _ if suffix(&["glob", "list", "listfiles", "findfiles"]) => Self::List,
            _ if suffix(&["grep", "rg", "search", "searchfiles"]) => Self::Search,
            _ if suffix(&["write", "writefile", "createfile"]) => Self::Write,
            _ if suffix(&["edit", "editfile", "applypatch", "patch"]) => Self::Edit,
            _ if suffix(&["fork", "forkagent", "forktask", "forksession"]) => Self::Fork,
            _ if suffix(&[
                "bash",
                "shell",
                "exec",
                "execcommand",
                "runcommand",
                "terminal",
            ]) =>
            {
                Self::Run
            }
            _ => Self::Use,
        }
    }
}

pub(crate) struct TurnMetrics {
    pub steps: i64,
    pub duration_ms: Option<i64>,
    pub tool_actions: Vec<ToolAction>,
}

#[derive(Debug, Clone, Copy, Default)]
pub(super) struct RowMetric {
    time_ms: i64,
    context_tokens: i64,
    steps: u32,
    answer: bool,
    terminal: bool,
    tool_action: Option<ToolAction>,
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
            context_tokens: meta
                .and_then(MessageUsage::from_meta)
                .map_or(0, |usage| usage.occupied()),
            ..Self::default()
        };
        let mut blocks = row.blocks.as_array().into_iter().flatten();
        if row.role == "tool" {
            result.steps = 1;
            result.tool_action = Some(ToolAction::from_name(
                row.tool_name.as_deref().unwrap_or_default(),
            ));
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
            if row.role != "user" {
                result.time_ms = 0;
            }
            return result;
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
    /// Zero is an indexed session with no usage; None needs canonical recovery.
    pub(crate) fn indexed_context_tokens(&self) -> Option<i64> {
        if !self.has_unique_complete_positions() || self.metrics.len() != self.message_count() {
            return None;
        }
        let start = match self.compaction_previews.last() {
            Some((_, checkpoint)) => {
                self.message_positions
                    .as_ref()?
                    .get(&checkpoint.through_message_id)?
                    + 1
            }
            None => 0,
        };
        Some(
            self.metrics
                .get(start..)?
                .iter()
                .map(|row| row.context_tokens)
                .max()
                .unwrap_or(0),
        )
    }

    /// Do not claim totals for a torn or duplicate-ID transcript. An older
    /// physical row may have been superseded outside the current window.
    pub(crate) fn turn_metrics(&self, start: usize, end: usize) -> Option<TurnMetrics> {
        if !self.has_unique_complete_positions() {
            return None;
        }
        let rows = self.metrics.get(start..end)?;
        let begin = rows.first()?.time_ms;
        let mut finish = begin;
        let mut count = 0;
        let mut last_answer = false;
        let mut tool_actions = Vec::new();
        for row in rows {
            if let Some(action) = row.tool_action {
                if !tool_actions.contains(&action) {
                    tool_actions.push(action);
                }
            }
            finish = finish.max(row.time_ms);
            count += i64::from(row.steps) + i64::from(row.answer);
            if row.answer || row.terminal || row.steps > 0 {
                last_answer = row.answer;
            }
        }
        Some(TurnMetrics {
            steps: count - i64::from(last_answer),
            duration_ms: (begin > 0 && finish > begin).then(|| finish - begin),
            tool_actions,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_actions_follow_chat_ui_aliases_and_namespaces() {
        for (name, action) in [
            ("ReadContext", "read"),
            ("provider.read_file", "read"),
            ("view_image", "view-image"),
            ("Glob", "list"),
            ("provider.RG", "search"),
            ("CreateFile", "write"),
            ("PatchEdit", "edit"),
            ("Exec", "script"),
            ("provider.exec", "run"),
            ("command", "run"),
            ("WebSearch", "fetch"),
            ("plugin_pi_browser_Browser", "fetch"),
            ("ForkTask", "fork"),
            ("provider.TaskList", "delegate"),
            ("Task", "delegate"),
            ("CreateTask", "use"),
            ("", "use"),
        ] {
            let value = serde_json::to_value(ToolAction::from_name(name)).unwrap();
            assert_eq!(value, action, "{name}");
        }
    }
}
