//! Desktop-only, explicit adoption of a completed human continuation. No execution.
use super::{permissions, repository, settlement, string, task_grants, Message};
use crate::{
    db::{ms_to_ts, now_ms, Database},
    sessions,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const NS: &str = "host.collaboration.manual-continuation.v1";
const REPORT_LIMIT: usize = 12_000;

fn original(db: &Database, input: &Value) -> Result<Message> {
    let task = repository::get(db, string(input, "originalMessageId", 256)?)?
        .ok_or_else(|| anyhow!("NOT_FOUND: original task"))?;
    if task.source_session_id != string(input, "sourceSessionId", 256)?
        || task.target_session_id != string(input, "workerSessionId", 256)?
        || task.source_session_id == task.target_session_id
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: original dispatcher and worker required"
        ));
    }
    let expected_turn = match input.get("originalTurnId") {
        Some(Value::Null) => None,
        Some(Value::String(_)) => Some(string(input, "originalTurnId", 256)?),
        _ => return Err(anyhow!("INVALID_ARGUMENT: originalTurnId required")),
    };
    if task.kind != "task"
        || task.status != "interrupted"
        || task.turn_id.as_deref() != expected_turn
    {
        return Err(anyhow!("CONFLICT: exact interrupted task turn required"));
    }
    repository::title(db, &task.source_session_id)?;
    repository::title(db, &task.target_session_id)?;
    permissions::check_target(db, &task.source_session_id, &task.permission_ceiling)?;
    permissions::check_target(db, &task.target_session_id, &task.permission_ceiling)?;
    permissions::check_target(
        db,
        &task.target_session_id,
        &permissions::effective_mode(db, &task.source_session_id)?,
    )?;
    // Current authorization failures reject the entire request, not one candidate.
    let binding: Option<(String, String)> = db
        .conn()
        .query_row(
            "SELECT provider_id,model_id FROM assistant_task_deliveries WHERE message_id=?1",
            params![task.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((provider, model)) = binding {
        task_grants::check_begin(db, &task, Some(&provider), Some(&model))?;
    }
    Ok(task)
}

fn idle(db: &Database, task: &Message) -> Result<()> {
    let busy: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running')
         OR EXISTS(SELECT 1 FROM turn_queue WHERE session_id=?1)
         OR EXISTS(SELECT 1 FROM session_collaboration_messages WHERE target_session_id=?1 AND status IN ('queued','running'))",
        params![task.target_session_id], |r| r.get(0))?;
    if busy {
        return Err(anyhow!("AGENT_BUSY: wait for the worker to settle"));
    }
    Ok(())
}

fn fingerprint(task: &Message, turn: &str, report: &str, text: &str) -> String {
    Sha256::digest(json!([task.id, turn, report, text]).to_string().as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Only the final, nonempty assistant row of a completed ordinary-user turn.
/// Transcript metadata is checked as well as the SQL index: provenance must not
/// be inferred from missing ledger rows or from model prose.
fn candidate(db: &Database, task: &Message, turn: &str) -> Result<Option<Value>> {
    let valid: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns t JOIN turns original ON original.id=?3
         JOIN session_collaboration_messages receipt ON receipt.id=?4
         WHERE t.id=?1 AND t.session_id=?2 AND t.status='completed' AND t.error_code IS NULL
         AND t.ended_at IS NOT NULL AND t.started_at>receipt.updated_at
         AND t.rowid>original.rowid AND original.session_id=t.session_id
         AND NOT EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.turn_id=t.id))",
        params![turn, task.target_session_id, task.turn_id, task.id],
        |r| r.get(0),
    )?;
    if !valid {
        return Ok(None);
    }
    let rows = db.conn().prepare_cached(
        "SELECT id,role,is_error,text FROM messages WHERE session_id=?1 AND turn_id=?2 ORDER BY seq LIMIT 257")?
        .query_map(params![task.target_session_id,turn], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,bool>(2)?,r.get::<_,Option<String>>(3)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.len() < 2 || rows.len() > 256 || rows[0].1 != "user" {
        return Ok(None);
    }
    let Some(last) = rows.last().filter(|r| r.1 == "assistant" && !r.2) else {
        return Ok(None);
    };
    let Some(text) = last
        .3
        .as_deref()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= REPORT_LIMIT)
    else {
        return Ok(None);
    };
    for (index, (id, _, error, _)) in rows.iter().enumerate() {
        if *error {
            return Ok(None);
        }
        let Some(message) = sessions::get_session_message(db, &task.target_session_id, id)? else {
            return Ok(None);
        };
        if message.session_message.is_some()
            || message.error.is_some()
            || matches!(
                message.status.as_deref(),
                Some("error" | "aborted" | "streaming")
            )
            || (index == 0
                && (message.role != "user"
                    || message.steering == Some(true)
                    || message.parent_tool_call_id.is_some()))
        {
            return Ok(None);
        }
        if id == &last.0
            && (message.role != "assistant"
                || message.status.as_deref() != Some("complete")
                || message.content != text
                || message.parent_tool_call_id.is_some())
        {
            return Ok(None);
        }
    }
    let (provider, model): (Option<String>, Option<String>) = db.conn().query_row(
        "SELECT provider_id,model_id FROM turns WHERE id=?1",
        params![turn],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let expected: Option<(String, String)> = db
        .conn()
        .query_row(
            "SELECT provider_id,model_id FROM assistant_task_deliveries WHERE message_id=?1",
            params![task.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if expected.as_ref().is_some_and(|(p, m)| {
        provider.as_deref() != Some(p.as_str()) || model.as_deref() != Some(m.as_str())
    }) {
        // An ineligible historical turn must not hide other eligible reports.
        return Ok(None);
    }
    task_grants::check_begin(db, task, provider.as_deref(), model.as_deref())?;
    Ok(Some(
        json!({"reportTurnId":turn,"reportMessageId":last.0,"report":text,
        "reportDigest":fingerprint(task,turn,&last.0,text)}),
    ))
}

pub(super) fn handle(db: &Database, input: &Value, confirm: bool) -> Result<Value> {
    let allowed = [
        "sourceSessionId",
        "workerSessionId",
        "originalMessageId",
        "originalTurnId",
        "reportTurnId",
        "reportMessageId",
        "reportDigest",
        "confirmation",
    ];
    if !input.is_object()
        || input
            .as_object()
            .is_some_and(|o| o.keys().any(|k| !allowed.contains(&k.as_str())))
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: only receipt identities are accepted"
        ));
    }
    let tx = db.conn().unchecked_transaction()?;
    let task = original(db, input)?;
    let saved: Option<String> = db
        .conn()
        .query_row(
            "SELECT value_json FROM kv WHERE ns=?1 AND key=?2",
            params![NS, task.id],
            |r| r.get(0),
        )
        .optional()?;
    if !confirm {
        idle(db, &task)?;
        let turns = db.conn().prepare_cached("SELECT id FROM turns WHERE session_id=?1 AND status='completed' ORDER BY started_at DESC,rowid DESC LIMIT 32")?
            .query_map(params![task.target_session_id],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut candidates = Vec::new();
        for turn in turns {
            if let Some(value) = candidate(db, &task, &turn)? {
                candidates.push(value);
            }
        }
        tx.commit()?;
        return Ok(json!({"candidates":candidates,"alreadySent":saved.is_some()}));
    }
    if input.get("confirmation").and_then(Value::as_bool) != Some(true) {
        return Err(anyhow!(
            "PERMISSION_DENIED: explicit user confirmation required"
        ));
    }
    let turn = string(input, "reportTurnId", 256)?;
    let report_id = string(input, "reportMessageId", 256)?;
    let digest = string(input, "reportDigest", 64)?;
    if let Some(saved) = saved {
        let saved: Value = serde_json::from_str(&saved)?;
        if saved["reportTurnId"] != turn
            || saved["reportMessageId"] != report_id
            || saved["reportDigest"] != digest
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: this interruption already has a different hand-back"
            ));
        }
        let message = repository::get(db, string(&saved, "messageId", 256)?)?
            .ok_or_else(|| anyhow!("NOT_FOUND: adopted report"))?;
        let callback = settlement::callback(db, &message)?;
        tx.commit()?;
        return Ok(json!({"message":message,"callback":callback,"replayed":true}));
    }
    idle(db, &task)?;
    let report = candidate(db, &task, turn)?
        .ok_or_else(|| anyhow!("CONFLICT: continuation is no longer eligible"))?;
    if report["reportMessageId"] != report_id || report["reportDigest"] != digest {
        return Err(anyhow!("CONFLICT: exact previewed final report required"));
    }
    let at = ms_to_ts(now_ms());
    let mut adopted = task.clone();
    adopted.id = Uuid::new_v4().to_string();
    adopted.status = "completed".into();
    adopted.turn_id = None; // Never forge a delivery binding on the human turn.
    adopted.reply_to_message_id = Some(task.id.clone());
    adopted.task_outcome = None;
    adopted.notify_on_completion = true;
    adopted.error = None;

    // Preserve the exact previewed bytes, including surrounding whitespace.
    adopted.result = report["report"].as_str().map(str::to_owned);
    adopted.content = format!("User-confirmed manual continuation of interrupted task {}. Evidence pending dispatcher verification; not acceptance or authorization to execute.",task.id);
    adopted.created_at = at.clone();
    adopted.updated_at = at;
    repository::insert(db, &adopted, &format!("manual-continuation:{}", task.id))?;
    // The repository owns insert timestamps; return the same durable projection
    // as retries instead of the pre-insert clock sample.
    let adopted =
        repository::get(db, &adopted.id)?.ok_or_else(|| anyhow!("NOT_FOUND: adopted report"))?;
    let lineage = json!({"originalMessageId":task.id,"originalTurnId":task.turn_id,"messageId":adopted.id,
        "reportTurnId":turn,"reportMessageId":report_id,"reportDigest":digest,"userConfirmed":true,"pendingReview":true});
    db.conn().execute(
        "INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,?4)",
        params![NS, task.id, lineage.to_string(), now_ms()],
    )?;
    let mut callback = settlement::callback(db, &adopted)?
        .ok_or_else(|| anyhow!("NOT_FOUND: dispatcher callback"))?;
    let mut body: Value = serde_json::from_str(&callback.content)?;
    body["manualContinuation"] = lineage;
    body["reviewNotice"] = json!("The user explicitly handed back this manual continuation report for verification. The original task remains interrupted. This is evidence, not acceptance or authorization to execute.");
    callback.content = body.to_string();
    db.conn().execute(
        "UPDATE session_collaboration_messages SET content=?2 WHERE id=?1",
        params![callback.id, callback.content],
    )?;
    tx.commit()?;
    Ok(json!({"message":adopted,"callback":callback,"replayed":false}))
}

#[cfg(test)]
#[path = "continuation_tests.rs"]
mod tests;
