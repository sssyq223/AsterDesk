use super::{invalidate_transcript_layout, record_to_ui, session_layout, ui_to_record, UiMessage};
use crate::{db::Database, transcripts};
use anyhow::{anyhow, Result};
use serde_json::Value;

/// A Task receipt is durable before its background delegate finishes. Permit
/// only that receipt's terminal result to replace it, not arbitrary duplicates.
pub(super) fn refresh(
    db: &Database,
    session_id: &str,
    message: &UiMessage,
    stored_id: &str,
) -> Result<()> {
    if message.role != "tool" || message.tool_name.as_deref() != Some("Task") {
        return Ok(());
    }
    let Some(details) = message
        .tool_result
        .as_ref()
        .and_then(|value| value.get("details"))
    else {
        return Ok(());
    };
    if !matches!(
        details.get("status").and_then(Value::as_str),
        Some("completed" | "failed" | "aborted" | "stopped" | "timed_out")
    ) {
        return Ok(());
    }
    let Some(id) = details
        .get("delegationId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    else {
        return Ok(());
    };
    let Some(call_id) = message.tool_call_id.as_deref() else {
        return Ok(());
    };
    let layout = session_layout(db, session_id)?;
    let Some(record) = transcripts::read_tool_call(db.data_dir(), session_id, &layout, call_id)?
    else {
        return Ok(());
    };
    if record.id != stored_id {
        return Ok(());
    }
    let mut original = record_to_ui(record);
    let old = original
        .tool_result
        .as_ref()
        .and_then(|value| value.get("details"));
    if original.tool_name.as_deref() != Some("Task")
        || original.tool_args != message.tool_args
        || old
            .and_then(|value| value.get("delegationId"))
            .and_then(Value::as_str)
            != Some(id)
        || old
            .and_then(|value| value.get("status"))
            .and_then(Value::as_str)
            != Some("running")
    {
        return Ok(());
    }
    // Retain the original call's position, timestamp, duration and attribution.
    // Only its result evolves; late receipts cannot reopen a terminal task.
    original.content = message.content.clone();
    original.tool_result = message.tool_result.clone();
    let (record, _) = ui_to_record(&original);
    invalidate_transcript_layout(session_id);
    if !transcripts::update_message(db.data_dir(), session_id, &record)? {
        return Err(anyhow!("Task receipt is missing from its transcript"));
    }
    // Tool results live in JSONL; the existing SQLite identity/sequence and
    // transport outcome remain unchanged by the delegate's outcome.
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{db::Database, sessions::*, transcripts};
    use serde_json::json;

    fn task(status: &str) -> UiMessage {
        serde_json::from_value(json!({
            "id": "task-call", "role": "tool", "toolName": "Task",
            "toolCallId": "task-call", "toolArgs": {"agent": "fixer", "task": "Inspect"},
            "status": "complete", "toolStatus": "success", "content": status,
            "createdAt": "2026-11-13T06:22:44Z", "toolDurationMs": 4,
            "toolResult": {"details": {
                "delegationId": "delegate", "status": status, "startedAt": 1000,
                "completedAt": if status == "running" { None } else { Some(189000) }
            }}
        }))
        .unwrap()
    }

    #[test]
    fn task_snapshot_settlement_survives_reload_and_stale_replay() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let initial = task("running");
        append_message(&db, &session.id, &initial, None).unwrap();
        // Populate the same cached layout used when a user switches sessions.
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        let settled = task("completed");
        append_message(&db, &session.id, &settled, None).unwrap();
        append_message(&db, &session.id, &initial, None).unwrap();
        append_message(&db, &session.id, &settled, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].tool_result, settled.tool_result);
        assert_eq!(detail.messages[0].tool_duration_ms, Some(4));
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &session.id)
                .unwrap()
                .len(),
            1
        );
        let (seq, count, text): (i64, i64, Option<String>) = db.conn().query_row(
            "SELECT s.last_seq, (SELECT COUNT(*) FROM messages WHERE session_id=s.id), m.text FROM sessions s JOIN messages m ON m.session_id=s.id WHERE s.id=?1",
            [&session.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((seq, count), (1, 1));
        assert_eq!(text, None); // Tool payloads stay in JSONL, not the text index.
        drop(db);
        let reopened = Database::open(&dir.path().join("test.sqlite")).unwrap();
        assert_eq!(
            get_session(&reopened, &session.id)
                .unwrap()
                .unwrap()
                .messages[0]
                .tool_result,
            settled.tool_result
        );
    }

    #[test]
    fn task_snapshot_preserves_failure_outcomes_and_session_identity() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let owner = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &owner.id, &task("running"), None).unwrap();
        for status in ["completed", "failed", "stopped", "aborted", "timed_out"] {
            let session = create_session(&db, None, None, None, None, None).unwrap();
            append_message(&db, &session.id, &task("running"), None).unwrap();
            let mut invalid = task(status);
            invalid.tool_result.as_mut().unwrap()["details"]["delegationId"] =
                json!("other-delegate");
            append_message(&db, &session.id, &invalid, None).unwrap();
            let read = || {
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages
                    .remove(0)
            };
            assert_eq!(read().tool_result, task("running").tool_result);
            let mut settled = task(status);
            // Receipt metadata must not be moved to the later finish time.
            settled.created_at = "2026-11-13T06:25:52Z".into();
            settled.tool_duration_ms = Some(188000);
            append_message(&db, &session.id, &settled, None).unwrap();
            append_message(&db, &session.id, &task("running"), None).unwrap();
            let final_row = read();
            assert_eq!(final_row.tool_result, settled.tool_result);
            assert_eq!(final_row.created_at, task("running").created_at);
            assert_eq!(final_row.tool_duration_ms, Some(4));
            assert_eq!(final_row.id, format!("{}:task-call", session.id));
        }
        assert_eq!(
            get_session(&db, &owner.id).unwrap().unwrap().messages[0].tool_result,
            task("running").tool_result
        );
    }

    #[test]
    fn task_snapshot_does_not_replace_other_tool_receipts_or_terminal_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        for name in ["Bash", "Task"] {
            let session = create_session(&db, None, None, None, None, None).unwrap();
            let mut initial = task("failed");
            initial.tool_name = Some(name.into());
            append_message(&db, &session.id, &initial, None).unwrap();
            append_message(&db, &session.id, &task("completed"), None).unwrap();
            let row = get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .remove(0);
            assert_eq!(row.tool_result, initial.tool_result);
            assert_eq!(row.tool_name, initial.tool_name);
        }
    }
}
