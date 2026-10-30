//! Coordinator-confirmed business outcomes; never an execution-control operation.
use super::{repository, string};
use crate::db::{ms_to_ts, now_ms, Database};
use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

pub(super) fn record_pause(db: &Database, input: &Value) -> Result<Value> {
    let source = string(input, "sourceSessionId", 256)?;
    let plugin = string(input, "pluginId", 128)?;
    let target = string(input, "sessionId", 256)?;
    let id = string(input, "messageId", 256)?;
    let evidence_id = string(input, "evidenceMessageId", 256)?;
    let note = string(input, "note", 4096)?;
    if note.trim().is_empty() {
        return Err(anyhow!("INVALID_ARGUMENT: pause note is required"));
    }
    let tx = db.conn().unchecked_transaction()?;
    let task = repository::get(db, id)?.ok_or_else(|| anyhow!("NOT_FOUND: task receipt"))?;
    let evidence =
        repository::get(db, evidence_id)?.ok_or_else(|| anyhow!("NOT_FOUND: pause receipt"))?;
    for message in [&task, &evidence] {
        if message.source_session_id != source
            || message.plugin_id != plugin
            || message.target_session_id != target
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: pause outcome belongs to the original dispatcher"
            ));
        }
    }
    if task.kind != "task"
        || evidence.kind != "message"
        || task.id == evidence.id
        || task.status != "completed"
        || evidence.status != "completed"
        || task.turn_id.is_none()
        || task.turn_id != evidence.turn_id
        || evidence.result.as_deref().unwrap_or("").trim().is_empty()
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: require a completed task and completed same-turn pause confirmation"
        ));
    }
    // A continuation makes an older pause confirmation stale. The historical mark,
    // once recorded, remains valid for its own receipt.
    if task.task_outcome.is_none() {
        let newer: i64 = db.conn().query_row(
            "SELECT COUNT(*) FROM session_collaboration_messages WHERE target_session_id=?1 AND kind='task' AND rowid > (SELECT rowid FROM session_collaboration_messages WHERE id=?2)",
            params![target,id], |row| row.get(0))?;
        if newer != 0 {
            return Err(anyhow!("INVALID_ARGUMENT: task has a newer dispatch"));
        }
        let outcome = json!({"state":"paused","evidenceMessageId":evidence_id,"note":note,"recordedAt":ms_to_ts(now_ms()),"recordedBySessionId":source});
        db.conn().execute(
            "INSERT INTO session_collaboration_outcomes(message_id,outcome_json) VALUES(?2,?1)",
            params![outcome.to_string(), id],
        )?;
    } else if task
        .task_outcome
        .as_ref()
        .and_then(|v| v.get("evidenceMessageId"))
        .and_then(Value::as_str)
        != Some(evidence_id)
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: pause outcome already recorded with different evidence"
        ));
    }
    let message = repository::get(db, id)?.ok_or_else(|| anyhow!("NOT_FOUND: task receipt"))?;
    tx.commit()?;
    Ok(json!({"message":message}))
}
