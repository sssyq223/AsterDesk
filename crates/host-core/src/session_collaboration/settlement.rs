use super::{
    repository::{self, Message},
    string,
};
use crate::{
    db::{ms_to_ts, now_ms, Database},
    sessions,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

/// Claim the delivery and create its actual turn in the same transaction.
pub fn begin_turn(
    db: &Database,
    session_id: &str,
    message_id: &str,
    provider: Option<&str>,
    model: Option<&str>,
) -> Result<String> {
    let tx = db.conn().unchecked_transaction()?;
    let message =
        super::get(db, message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
    if message.target_session_id != session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: message belongs to another session"
        ));
    }
    if message.status != "queued" {
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    crate::team_conversations::plan::check_notification(db, &message.id, session_id)?;
    crate::team_conversations::wake::claim(db, &message)?;
    super::permissions::check_target(db, session_id, &message.permission_ceiling)?;
    super::task_grants::check_begin(db, &message, provider, model)?;
    let turn = sessions::begin_turn(db, session_id, provider, model)?;
    let claimed = db.conn().execute("UPDATE session_collaboration_messages SET status='running',turn_id=?2,updated_at=?3 WHERE id=?1 AND status='queued'",
        params![message_id,turn,now_ms()])?;
    if claimed == 0 {
        // Another claim won the race; dropping the transaction rolls the turn back.
        return Err(anyhow!(
            "CONFLICT: session message already claimed or settled"
        ));
    }
    crate::team_conversations::executions::claimed(db, &message, &turn)?;
    tx.commit()?;
    Ok(turn)
}

pub(super) fn callback(db: &Database, message: &Message) -> Result<Option<Message>> {
    if !message.notify_on_completion || message.kind == "completion" {
        return Ok(None);
    }
    // Member exchanges belong to the room. Legacy queued messages may still
    // request acknowledgements; do not restart their member senders.
    let member_exchange: bool = db.conn().query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM ({}) WHERE message_id=?1)",
            crate::team_conversations::wake::MEMBER_EXCHANGES_SQL
        ),
        [&message.id],
        |r| r.get(0),
    )?;
    if member_exchange {
        return Ok(None);
    }
    let key = format!("completion:{}", message.id);
    if let Some(existing) =
        repository::existing(db, &message.plugin_id, &message.target_session_id, &key)?
    {
        return Ok(Some(existing));
    }
    // Assistant task reports require the Host completion receipt. An earlier
    // consumed message cannot prove final worker success at its own turn end;
    // substituting it here could silently lose the report notification. Keep
    // ordinary-session substitution unchanged, without consulting inbox state.
    let assistant_task = message.kind == "task"
        && crate::assistant_identity::is_assistant(db, &message.source_session_id)?;
    // Never swallow errors or an undelivered report.
    if !assistant_task && message.status == "completed" && message.error.is_none() {
        if let Some(result) = message.result.as_deref().filter(|text| !text.is_empty()) {
            let delivered: bool = db.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM session_collaboration_messages WHERE reply_to_message_id=?1 AND plugin_id=?2 AND source_session_id=?3 AND target_session_id=?4 AND kind='message' AND status='completed' AND content=?5)",
                params![message.id, message.plugin_id, message.target_session_id, message.source_session_id, result],
                |row| row.get(0),
            )?;
            if delivered {
                return Ok(None);
            }
        }
    }
    // A removed sender cannot receive a callback. The original result stays queryable.
    let target_title: Option<String> = db
        .conn()
        .query_row(
            "SELECT title FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            params![message.source_session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(target_title) = target_title else {
        return Ok(None);
    };
    let content = json!({"sessionId":message.target_session_id,"messageId":message.id,
        "turnId":message.turn_id,"status":message.status,"result":message.result,"error":message.error}).to_string();
    let at = ms_to_ts(now_ms());
    let receipt = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: message.plugin_id.clone(),
        source_session_id: message.target_session_id.clone(),
        source_title: message.target_title.clone(),
        target_session_id: message.source_session_id.clone(),
        target_title,
        task_outcome: None,
        kind: "completion".into(),
        content,
        status: "queued".into(),
        notify_on_completion: false,
        turn_id: None,
        reply_to_message_id: Some(message.id.clone()),
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: message.remaining_hops.saturating_sub(1),
        permission_ceiling: message.permission_ceiling.clone(),
        team_context: None,
    };
    repository::insert(db, &receipt, &key)?;
    Ok(Some(receipt))
}

/// Must be called after the transcript outbox and durable turn have settled.
/// Repeated terminal notifications return the same receipt, never a new one.
pub fn settle_turn(db: &Database, turn_id: &str) -> Result<Option<Message>> {
    let tx = db.conn().unchecked_transaction()?;
    let mut originals = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE turn_id=?1 ORDER BY created_at,id",
            repository::SELECT
        ))?
        .query_map(params![turn_id], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // Startup interruption is terminal even if a stale turn/outbox event arrives.
    // Only return already-persisted receipts; never backfill historical interruptions.
    let mut receipt = None;
    for message in originals
        .iter()
        .filter(|message| message.status == "interrupted")
    {
        if receipt.is_none() && message.notify_on_completion && message.kind != "completion" {
            receipt = repository::existing(
                db,
                &message.plugin_id,
                &message.target_session_id,
                &format!("completion:{}", message.id),
            )?;
        }
    }
    originals.retain(|message| message.status != "interrupted");
    let (status, error): (String, Option<String>) = db.conn().query_row(
        "SELECT status,error_code FROM turns WHERE id=?1",
        params![turn_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let outcome = match status.as_str() {
        "completed" => "completed",
        "error" => "failed",
        "aborted" => "cancelled",
        _ => return Ok(receipt),
    };
    let report = if outcome == "completed" {
        db.conn().query_row("SELECT text FROM messages WHERE turn_id=?1 AND role='assistant' ORDER BY seq DESC LIMIT 1",
            params![turn_id],|row|row.get::<_,Option<String>>(0)).optional()?.flatten()
            .map(|text|repository::bounded(&text,12_000))
    } else {
        None
    };
    if outcome == "completed" {
        if let Some(text) = report.as_deref().filter(|text| !text.trim().is_empty()) {
            crate::team_conversations::project_leader_turn(db, turn_id, text)?;
        }
    }
    crate::team_conversations::executions::settle(db, turn_id)?;
    if originals.is_empty() {
        tx.commit()?;
        return Ok(receipt);
    }
    for message in originals {
        db.conn().execute("UPDATE session_collaboration_messages SET status=?2,result=?3,error=?4,updated_at=?5 WHERE id=?1",
            params![message.id,outcome,report,error,now_ms()])?;
        let updated = repository::get(db, &message.id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: settled message"))?;
        if outcome == "completed" {
            if let (Some(turn_id), Some(text)) = (updated.turn_id.as_deref(), report.as_deref()) {
                if !text.trim().is_empty() {
                    crate::team_conversations::project_collaboration_turn(
                        db, &updated, turn_id, text,
                    )?;
                }
            }
        }
        // Persist every callback; the existing outbox drains them individually.
        let next = callback(db, &updated)?;
        if receipt.is_none() {
            receipt = next;
        }
    }
    tx.commit()?;
    Ok(receipt)
}

pub(super) fn cancel(db: &Database, input: &Value) -> Result<Value> {
    let id = string(input, "sessionId", 256)?;
    repository::title(db, id)?;
    let selected = input.get("messageId").and_then(Value::as_str);
    if let Some(message_id) = selected {
        let message = repository::get(db, message_id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
        if message.target_session_id != id {
            return Err(anyhow!(
                "PERMISSION_DENIED: message belongs to another session"
            ));
        }
    }
    let plugin = input.get("pluginId").and_then(Value::as_str);
    let source = input.get("sourceSessionId").and_then(Value::as_str);
    let candidates = db
        .conn()
        .prepare_cached(&format!(
            "{} WHERE target_session_id=?1
        AND status IN ('queued','running') AND (?2 IS NULL OR id=?2)",
            repository::SELECT
        ))?
        .query_map(params![id, selected], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let tx = db.conn().unchecked_transaction()?;
    let mut message_ids = Vec::new();
    let mut turn_ids = Vec::new();
    for mut message in candidates {
        if plugin.is_some_and(|plugin| plugin != message.plugin_id)
            || source.is_some_and(|source| source != message.source_session_id)
        {
            if selected.is_some() {
                return Err(anyhow!(
                    "PERMISSION_DENIED: cannot cancel another sender's message"
                ));
            }
            continue;
        }
        if message.status == "running" {
            if let Some(turn) = message.turn_id {
                turn_ids.push(turn);
            }
        } else {
            db.conn().execute(
                "DELETE FROM turn_queue WHERE session_message_id=?1",
                params![message.id],
            )?;
            db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued'",
                params![message.id,now_ms()])?;
            message.status = "cancelled".into();
            callback(db, &message)?;
            message_ids.push(message.id);
        }
    }
    tx.commit()?;
    Ok(
        json!({"sessionId":id,"cancelled":true,"sessionRetained":true,
        "messageIds":message_ids,"runningTurnIds":turn_ids}),
    )
}

/// Fence original work without replay. Unclaimed Host completion receipts remain
/// queued for the existing outbox. Indexed unclaimed team plan notifications
/// also survive. Normal turn_queue rows remain held by Agent Host.
pub fn recover(db: &Database) -> Result<()> {
    let tx = db.conn().unchecked_transaction()?;
    // Consume unclaimed acknowledgements produced by older versions, retaining
    // the receipt and original result. Never interrupt a claimed execution.
    db.conn().execute(
        &format!(
            "UPDATE session_collaboration_messages AS receipt SET status='cancelled',updated_at=?1
         WHERE receipt.kind='completion' AND receipt.status='queued' AND receipt.turn_id IS NULL
           AND EXISTS(SELECT 1 FROM team_dispatches d
             JOIN session_collaboration_messages original ON original.id=d.message_id
             WHERE d.message_id=receipt.reply_to_message_id AND d.message_id IN ({})
               AND d.plugin_id=receipt.plugin_id AND original.plugin_id=d.plugin_id
               AND original.source_session_id=receipt.target_session_id
               AND original.target_session_id=receipt.source_session_id)",
            crate::team_conversations::wake::MEMBER_EXCHANGES_SQL
        ),
        [now_ms()],
    )?;
    // Snapshot only newly interrupted operations before inserting any callbacks.
    let interrupted = db.conn()
        .prepare_cached(&format!("{} WHERE status='running'
            OR (status='queued' AND (kind!='completion' OR turn_id IS NOT NULL)
                AND NOT EXISTS(SELECT 1 FROM kv task WHERE task.ns='team.execution.handoffs.v1' AND task.key=session_collaboration_messages.id)
                AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_message_id=session_collaboration_messages.id)
                AND NOT (turn_id IS NULL AND EXISTS(
                    SELECT 1 FROM kv notice JOIN team_dispatches d ON d.message_id=notice.key
                    WHERE notice.ns='team.plan.notifications.v1'
                    AND notice.key=session_collaboration_messages.id
                    AND d.source_session_id=d.team_session_id
                )))
            ORDER BY created_at,id", repository::SELECT))?
        .query_map([], repository::row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for mut message in interrupted {
        // Never derive success from a terminal turn whose transcript outbox did
        // not settle, nor promote intermediate assistant output as a result.
        db.conn().execute(
            "UPDATE session_collaboration_messages SET status='interrupted',result=NULL,
            error='Execution interrupted by application restart',updated_at=?2 WHERE id=?1",
            params![message.id, now_ms()],
        )?;
        message.status = "interrupted".into();
        message.result = None;
        message.error = Some("Execution interrupted by application restart".into());
        callback(db, &message)?;
    }
    crate::team_conversations::executions::recover(db)?;
    tx.commit()?;
    Ok(())
}
