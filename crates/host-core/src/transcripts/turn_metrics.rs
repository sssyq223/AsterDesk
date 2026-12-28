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
            let call = blocks.find(|block| block["type"] == "tool_call");
            if let Some(call) = call {
                result.time_ms = call["completedAt"]
                    .as_str()
                    .and_then(timestamp)
                    .unwrap_or_else(|| {
                        created.saturating_add(call["durationMs"].as_i64().unwrap_or(0).max(0))
                    });
            }
            if !is_excluded_task_progress_tool(row, call) {
                result.steps = 1;
                result.tool_action = Some(ToolAction::from_name(
                    row.tool_name.as_deref().unwrap_or_default(),
                ));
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

const TASK_PROGRESS_TOOL_NAME: &str = "UpdateProgress";

fn valid_trimmed_len(value: &Value, max_chars: usize) -> Option<&str> {
    let text = value.as_str()?.trim();
    if text.is_empty() || text.chars().count() > max_chars {
        return None;
    }
    Some(text)
}

fn valid_task_progress_snapshot(candidate: &Value) -> bool {
    let owned;
    let data = if let Some(raw) = candidate.as_str() {
        let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
            return false;
        };
        owned = parsed;
        &owned
    } else {
        candidate
    };
    let Some(obj) = data.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) != Some("task_progress")
        || obj.get("version").and_then(Value::as_i64) != Some(1)
    {
        return false;
    }
    let Some(status) = obj.get("status").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(status, "active" | "blocked" | "completed" | "cancelled") {
        return false;
    }
    if obj
        .get("updatedAt")
        .and_then(Value::as_str)
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .is_none()
    {
        return false;
    }
    if obj
        .get("taskId")
        .and_then(|value| valid_trimmed_len(value, 100))
        .is_none()
        || obj
            .get("title")
            .and_then(|value| valid_trimmed_len(value, 200))
            .is_none()
    {
        return false;
    }
    if let Some(reason) = obj.get("reason") {
        if valid_trimmed_len(reason, 1000).is_none() {
            return false;
        }
    }
    let Some(steps) = obj.get("steps").and_then(Value::as_array) else {
        return false;
    };
    if steps.is_empty() || steps.len() > 16 {
        return false;
    }
    let mut seen = std::collections::HashSet::with_capacity(steps.len());
    let mut in_progress = 0usize;
    let mut blocked = false;
    let mut all_completed = true;
    for step in steps {
        let Some(entry) = step.as_object() else {
            return false;
        };
        let Some(step_status) = entry.get("status").and_then(Value::as_str) else {
            return false;
        };
        if !matches!(
            step_status,
            "pending" | "in_progress" | "completed" | "blocked"
        ) {
            return false;
        }
        let Some(id) = entry
            .get("id")
            .and_then(|value| valid_trimmed_len(value, 100))
        else {
            return false;
        };
        if !seen.insert(id) {
            return false;
        }
        if entry
            .get("label")
            .and_then(|value| valid_trimmed_len(value, 200))
            .is_none()
        {
            return false;
        }
        if step_status == "in_progress" {
            in_progress += 1;
        }
        if step_status == "blocked" {
            blocked = true;
        }
        if step_status != "completed" {
            all_completed = false;
        }
    }
    if in_progress > 1 {
        return false;
    }
    if status == "completed" && !all_completed {
        return false;
    }
    if matches!(status, "blocked" | "cancelled") && !obj.contains_key("reason") {
        return false;
    }
    if status == "active" && blocked {
        return false;
    }
    true
}

fn has_valid_task_progress_snapshot(value: &Value) -> bool {
    if let Some(obj) = value.as_object() {
        if obj.get("details").is_some_and(valid_task_progress_snapshot)
            || valid_task_progress_snapshot(value)
        {
            return true;
        }
        return obj
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    part.as_object().is_some_and(|p| {
                        p.get("type").and_then(Value::as_str) == Some("text")
                            && p.get("text").is_some_and(has_valid_task_progress_snapshot)
                    })
                })
            });
    }
    valid_task_progress_snapshot(value)
}

/// Mirror desktop's `withoutProgressTools` / shared `isHiddenTaskProgressTool`:
/// running and valid successful `UpdateProgress` receipts belong to dedicated
/// progress UI rather than turn process step counts, while failures remain steps.
fn is_excluded_task_progress_tool(row: &MessageRecord, call: Option<&Value>) -> bool {
    if row.tool_name.as_deref() != Some(TASK_PROGRESS_TOOL_NAME) || row.is_error {
        return false;
    }
    let meta = row.meta.as_ref();
    if meta.is_some_and(|m| m.get("error").is_some_and(|v| !v.is_null())) {
        return false;
    }
    if matches!(
        meta.and_then(|m| m.get("status")).and_then(Value::as_str),
        Some("error" | "aborted" | "streaming")
    ) {
        return false;
    }
    let Some(call) = call else {
        return false;
    };
    if call.get("isError").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    match call.get("status").and_then(Value::as_str) {
        Some("running") => true,
        Some("success") => call
            .get("result")
            .is_some_and(has_valid_task_progress_snapshot),
        _ => false,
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

    fn tool_record(tool_name: &str, call_block: Value, meta: Option<Value>) -> MessageRecord {
        MessageRecord {
            id: "m1".to_string(),
            role: "tool".to_string(),
            tool_name: Some(tool_name.to_string()),
            is_error: call_block
                .get("isError")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            blocks: serde_json::json!([call_block]),
            meta,
            created_at: "2026-12-27T08:00:00Z".to_string(),
        }
    }

    #[test]
    fn excludes_valid_and_running_update_progress_from_steps_and_tool_actions() {
        let valid_snapshot = serde_json::json!({
            "kind": "task_progress",
            "version": 1,
            "taskId": "task-1",
            "title": "Sync mobile",
            "status": "active",
            "steps": [{ "id": "s1", "label": "Inspect", "status": "in_progress" }],
            "updatedAt": "2026-12-27T08:00:05Z"
        });
        let success = RowMetric::from_record(&tool_record(
            "UpdateProgress",
            serde_json::json!({
                "type": "tool_call",
                "name": "UpdateProgress",
                "status": "success",
                "completedAt": "2026-12-27T08:00:05Z",
                "result": { "details": valid_snapshot }
            }),
            None,
        ));
        assert_eq!(success.steps, 0);
        assert_eq!(success.tool_action, None);
        assert!(success.time_ms > 0);

        let running = RowMetric::from_record(&tool_record(
            "UpdateProgress",
            serde_json::json!({
                "type": "tool_call",
                "name": "UpdateProgress",
                "status": "running"
            }),
            None,
        ));
        assert_eq!(running.steps, 0);
        assert_eq!(running.tool_action, None);

        let failed = RowMetric::from_record(&tool_record(
            "UpdateProgress",
            serde_json::json!({
                "type": "tool_call",
                "name": "UpdateProgress",
                "status": "error",
                "isError": true
            }),
            None,
        ));
        assert_eq!(failed.steps, 1);
        assert_eq!(failed.tool_action, Some(ToolAction::Use));

        let malformed = RowMetric::from_record(&tool_record(
            "UpdateProgress",
            serde_json::json!({
                "type": "tool_call",
                "name": "UpdateProgress",
                "status": "success",
                "result": "not json"
            }),
            None,
        ));
        assert_eq!(malformed.steps, 1);
        assert_eq!(malformed.tool_action, Some(ToolAction::Use));
    }
}
