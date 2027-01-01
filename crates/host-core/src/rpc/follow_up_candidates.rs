//! Private bounded checkpoints of untrusted proposals, never action authority.
use super::{rpc_err, JsonRpcError};
use crate::{
    db::{
        follow_up_authorizations as auth, follow_up_candidates as store,
        follow_up_cursors as cursors, Database,
    },
    sessions::owner_inputs,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

// Includes worst-case JSON escaping for 32 * (2000 quote + 1000 summary) bytes.
const MAX_REQUEST_BYTES: usize = 640_000;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    session_id: String,
    authorization_revision: i64,
    #[serde(default = "default_limit")]
    limit: i64,
}
fn default_limit() -> i64 {
    100
}
fn invalid(message: impl ToString) -> JsonRpcError {
    rpc_err(1002, message.to_string(), "INVALID_PARAMS")
}
fn conflict(message: impl ToString) -> JsonRpcError {
    rpc_err(1008, message.to_string(), "CONFLICT")
}
fn failure(error: anyhow::Error) -> JsonRpcError {
    let message = format!("{error:#}");
    if message.contains("revision conflict") {
        conflict(message)
    } else if message.contains("NOT_FOUND") {
        rpc_err(1003, message, "NOT_FOUND")
    } else {
        rpc_err(1000, message, "INTERNAL")
    }
}
fn bounded_text(text: &str, max: usize) -> bool {
    !text.is_empty() && text == text.trim() && text.len() <= max
}
fn checked_session(db: &Database, id: &str, revision: i64) -> Result<(), JsonRpcError> {
    if !bounded_text(id, 128) || revision < 0 {
        return Err(invalid(
            "Invalid follow-up session or authorization revision",
        ));
    }
    crate::transcripts::transcript_path(db.data_dir(), id).map_err(invalid)?;
    Ok(())
}
fn active(
    conn: &rusqlite::Connection,
    id: &str,
    revision: i64,
) -> Result<auth::Authorization, JsonRpcError> {
    // This query checks availability and nonworker status before receipt lookup,
    // including retries after revocation has removed the cursor.
    let authorization = auth::get(conn, id).map_err(failure)?;
    if !authorization.enabled || authorization.revision != revision {
        return Err(conflict("Follow-up authorization revision conflict"));
    }
    Ok(authorization)
}
fn source_changes(conn: &rusqlite::Connection) -> Result<i64, JsonRpcError> {
    conn.query_row("SELECT total_changes()", [], |r| r.get(0))
        .map_err(|e| failure(e.into()))
}
pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    match method {
        "session.commitFollowUpBatch" => commit(db, params),
        "session.listFollowUpCandidates" => list(db, params),
        _ => Err(invalid("Unknown follow-up candidate method")),
    }
}
fn commit(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    commit_and(db, params, |_, _| Ok(()))
}
pub(super) fn commit_and(
    db: &Database,
    params: Value,
    promote: impl FnOnce(&rusqlite::Transaction<'_>, &Value) -> Result<(), JsonRpcError>,
) -> Result<Value, JsonRpcError> {
    let p: store::CommitArgs = serde_json::from_value(params).map_err(invalid)?;
    checked_session(db, &p.session_id, p.authorization_revision)?;
    if p.cursor_revision < 0 || !bounded_text(&p.commit_id, 128) || p.candidates.len() > 32 {
        return Err(invalid("Invalid follow-up commit bounds"));
    }
    let mut seen = HashSet::new();
    for candidate in &p.candidates {
        if candidate.source_seq <= 0
            || !bounded_text(&candidate.quote, 2000)
            || !bounded_text(&candidate.summary, 1000)
            || !seen.insert((candidate.source_seq, candidate.quote.as_str()))
        {
            return Err(invalid("Invalid or duplicate follow-up candidate"));
        }
    }
    let canonical = serde_json::to_string(&p).map_err(invalid)?;
    if canonical.len() > MAX_REQUEST_BYTES {
        return Err(invalid("Follow-up payload too large"));
    }
    let tx =
        rusqlite::Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| failure(e.into()))?;
    let authorization = active(&tx, &p.session_id, p.authorization_revision)?;
    if let Some((revision, after, previous, response)) =
        store::receipt(&tx, &p.session_id, &p.commit_id).map_err(failure)?
    {
        if revision != authorization.revision
            || after != authorization.enabled_after_seq
            || previous != canonical
        {
            return Err(conflict(
                "Follow-up commit identity or epoch revision conflict",
            ));
        }
        let response = serde_json::from_str(&response).map_err(|e| failure(e.into()))?;
        tx.commit().map_err(|e| failure(e.into()))?;
        return Ok(response);
    }
    let before = cursors::get(&tx, &p.session_id, authorization.revision).map_err(failure)?;
    if before.revision != p.cursor_revision {
        return Err(conflict("Follow-up cursor revision conflict"));
    }
    let now = chrono::Utc::now().timestamp_millis();
    if before.pending_until_seq <= before.last_processed_seq
        || before.next_run_at.is_none_or(|time| time > now)
    {
        return Err(conflict("Follow-up batch is empty or not due"));
    }
    // total_changes detects receipt retirement even if MAX(seq)/MAX(time) and
    // thus cursor revision are unchanged. No unbounded receipt COUNT scan.
    let changes = source_changes(&tx)?;
    let page = owner_inputs::list_through(
        db,
        &p.session_id,
        before.last_processed_seq,
        before.pending_until_seq,
        200,
    )
    .map_err(failure)?;
    if source_changes(&tx)? != changes {
        cursors::register_input(&tx, &p.session_id).map_err(failure)?;
    }
    // Retirement may revoke authorization and remove the cursor. Commit it before
    // any lookup requiring that now-invalid epoch, rather than rolling it back.
    if source_changes(&tx)? != changes
        || before != cursors::get(&tx, &p.session_id, authorization.revision).map_err(failure)?
    {
        tx.commit().map_err(|e| failure(e.into()))?;
        return Err(conflict("Follow-up source retirement revision conflict"));
    }
    let through = page["nextAfterSeq"]
        .as_i64()
        .ok_or_else(|| rpc_err(1000, "Invalid owner input boundary", "INTERNAL"))?;
    if through <= before.last_processed_seq || through > before.pending_until_seq {
        return Err(conflict("No validated follow-up progress"));
    }
    let sources: HashSet<i64> = page["inputs"]
        .as_array()
        .ok_or_else(|| rpc_err(1000, "Invalid owner input page", "INTERNAL"))?
        .iter()
        .filter_map(|input| input["seq"].as_i64())
        .collect();
    if p.candidates
        .iter()
        .any(|c| !sources.contains(&c.source_seq))
    {
        return Err(invalid(
            "Candidate source is outside the validated first page",
        ));
    }
    let requested = p.candidates.iter().map(|c| c.source_seq).collect();
    let evidence = owner_inputs::validated_texts(db, &p.session_id, &requested).map_err(failure)?;
    if source_changes(&tx)? != changes
        || before != cursors::get(&tx, &p.session_id, authorization.revision).map_err(failure)?
    {
        tx.commit().map_err(|e| failure(e.into()))?;
        return Err(conflict("Follow-up evidence retirement revision conflict"));
    }
    for candidate in &p.candidates {
        if !evidence
            .get(&candidate.source_seq)
            .is_some_and(|texts| texts.iter().any(|text| text.contains(&candidate.quote)))
        {
            return Err(invalid(
                "Candidate quote is not literal verified owner text",
            ));
        }
    }
    let response = store::persist(
        &tx,
        &p,
        &before,
        &authorization,
        through,
        through < before.pending_until_seq,
        &canonical,
    )
    .map_err(failure)?;
    promote(&tx, &response)?;
    tx.commit().map_err(|e| failure(e.into()))?;
    Ok(response)
}
fn list(db: &Database, params: Value) -> Result<Value, JsonRpcError> {
    let p: ListArgs = serde_json::from_value(params).map_err(invalid)?;
    checked_session(db, &p.session_id, p.authorization_revision)?;
    if !(1..=200).contains(&p.limit) {
        return Err(invalid("limit must be 1..200"));
    }
    let tx =
        rusqlite::Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| failure(e.into()))?;
    let authorization = active(&tx, &p.session_id, p.authorization_revision)?;
    let mut response = store::list(
        &tx,
        &p.session_id,
        authorization.revision,
        authorization.enabled_after_seq,
        p.limit,
    )
    .map_err(failure)?;
    let items = response["items"]
        .as_array_mut()
        .ok_or_else(|| rpc_err(1000, "Invalid candidate listing", "INTERNAL"))?;
    let requested = items
        .iter()
        .filter_map(|item| item["sourceSeq"].as_i64())
        .collect();
    let changes = source_changes(&tx)?;
    let evidence = owner_inputs::validated_texts(db, &p.session_id, &requested).map_err(failure)?;
    if source_changes(&tx)? != changes {
        tx.commit().map_err(|e| failure(e.into()))?;
        return Err(conflict("Follow-up source retirement revision conflict"));
    }
    items.retain(|item| {
        item["sourceSeq"]
            .as_i64()
            .zip(item["quote"].as_str())
            .is_some_and(|(seq, quote)| {
                evidence
                    .get(&seq)
                    .is_some_and(|texts| texts.iter().any(|text| text.contains(quote)))
            })
    });
    tx.commit().map_err(|e| failure(e.into()))?;
    Ok(response)
}
#[cfg(test)]
#[path = "follow_up_candidates_tests.rs"]
mod tests;
