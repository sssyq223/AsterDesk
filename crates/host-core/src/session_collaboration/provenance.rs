use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use std::collections::HashMap;

use super::repository;
use crate::{db::Database, sessions::UiMessage, transcripts};

/// The ledger supplies provenance even when a runtime forgets the metadata.
/// Conversely, a caller cannot attach provenance to arbitrary transcript text.
pub fn prepare_append(
    db: &Database,
    session_id: &str,
    input: &UiMessage,
    turn_id: Option<&str>,
) -> Result<UiMessage> {
    // A collaborative correction is distinct from an ordinary human steering row.
    if input.role == "user" && input.steering == Some(true) && input.session_message.is_some() {
        let turn = turn_id
            .ok_or_else(|| anyhow!("PERMISSION_DENIED: steering requires its owning turn"))?;
        let id = input
            .session_message
            .as_ref()
            .and_then(|origin| origin.get("messageId"))
            .and_then(|value| value.as_str())
            .ok_or_else(|| anyhow!("PERMISSION_DENIED: missing steering receipt"))?;
        let delivery = validate_steering(db, session_id, id, turn)?;
        if input.id != id
            || input.content != delivery.content
            || input
                .attachments
                .as_ref()
                .is_some_and(|items| !items.is_empty())
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: steering content does not match its receipt"
            ));
        }
        db.conn().execute("UPDATE session_collaboration_messages SET status='running',turn_id=?2,updated_at=?3 WHERE id=?1 AND status='queued'",
            params![id, turn, crate::db::now_ms()])?;
        let mut message = input.clone();
        message.session_message = Some(repository::origin(&delivery));
        return Ok(message);
    }
    let delivery = match turn_id {
        Some(turn) => db
            .conn()
            .prepare_cached(&format!(
                "{} WHERE turn_id=?1 ORDER BY created_at,id LIMIT 1",
                repository::SELECT
            ))?
            .query_row(params![turn], repository::row)
            .optional()?,
        None => None,
    };
    let mut message = input.clone();
    if message.role == "user" && message.parent_tool_call_id.is_none() {
        if let Some(delivery) = delivery {
            // A steering input is additional human input to an already-claimed
            // delivery turn, not the delivery itself: it must land in the same
            // session but is exempt from the delivery's content/attachment
            // contract and must not inherit the delivery's agent origin.
            if message.steering == Some(true) {
                if delivery.target_session_id != session_id {
                    return Err(anyhow!(
                        "PERMISSION_DENIED: steering input does not target its delivery session"
                    ));
                }
                // Extra human input must not inherit or smuggle agent origin.
                message.session_message = None;
                return Ok(message);
            }
            if delivery.target_session_id != session_id
                || delivery.content != message.content
                || message
                    .attachments
                    .as_ref()
                    .is_some_and(|items| !items.is_empty())
            {
                return Err(anyhow!(
                    "PERMISSION_DENIED: transcript input does not match its session delivery"
                ));
            }
            message.session_message = Some(repository::origin(&delivery));
            return Ok(message);
        }
    }
    if message.session_message.is_some() {
        return Err(anyhow!(
            "PERMISSION_DENIED: session message provenance requires its owning turn"
        ));
    }
    Ok(message)
}

/// Rewrites may retain or remove a branch, but cannot turn agent input into
/// human input by stripping its origin or reuse its identity with new content.
pub fn validate_replacement(db: &Database, session_id: &str, messages: &[UiMessage]) -> Result<()> {
    let originals: HashMap<_, _> = transcripts::read_transcript(db.data_dir(), session_id)?
        .into_iter()
        .filter(|record| {
            record
                .meta
                .as_ref()
                .is_some_and(|meta| meta.get("sessionMessage").is_some())
        })
        .map(|record| {
            let message = crate::sessions::record_to_ui(record);
            (message.id.clone(), message)
        })
        .collect();
    for message in messages {
        match originals.get(&message.id) {
            Some(original)
                if original.role != message.role
                    || original.content != message.content
                    || original.session_message != message.session_message =>
            {
                return Err(anyhow!(
                    "PERMISSION_DENIED: session message provenance is immutable"
                ));
            }
            None if message.session_message.is_some() => {
                return Err(anyhow!(
                    "PERMISSION_DENIED: cannot forge a session message during transcript rewrite"
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Validate without claiming: an ended runtime must still be able to fall back to its queue.
pub(super) fn validate_steering(
    db: &Database,
    session_id: &str,
    message_id: &str,
    turn_id: &str,
) -> Result<repository::Message> {
    let message =
        repository::get(db, message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: session message"))?;
    if message.target_session_id != session_id || message.kind == "completion" {
        return Err(anyhow!(
            "PERMISSION_DENIED: invalid collaboration steering target"
        ));
    }
    if message.status != "queued"
        && !(message.status == "running" && message.turn_id.as_deref() == Some(turn_id))
    {
        return Err(anyhow!(
            "CONFLICT: steering receipt already settled or bound elsewhere"
        ));
    }
    let turn: Option<(String, String, Option<String>, Option<String>)> = db
        .conn()
        .query_row(
            "SELECT session_id,status,provider_id,model_id FROM turns WHERE id=?1",
            params![turn_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let (target, status, provider, model) =
        turn.ok_or_else(|| anyhow!("TURN_NOT_FOUND: steering turn missing"))?;
    if target != session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: steering turn belongs to another session"
        ));
    }
    if status != "running" {
        return Err(anyhow!("TURN_NOT_FOUND: steering turn ended"));
    }
    super::permissions::check_target(db, session_id, &message.permission_ceiling)?;
    super::task_grants::check_begin(db, &message, provider.as_deref(), model.as_deref())?;
    Ok(message)
}
