//! Retired legacy follow-ups. Compatibility reads never extract or send messages.
use super::{rpc_err, JsonRpcError};
use crate::db::{follow_up_authorizations as auth, natural_follow_ups as store, Database};
use anyhow::{ensure, Result};
use rusqlite::{Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    session_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Enable {
    session_id: String,
    enabled: bool,
    expected_revision: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Tick {
    session_id: String,
    question_text: String,
}
fn invalid(e: impl ToString) -> JsonRpcError {
    rpc_err(1002, e.to_string(), "INVALID_PARAMS")
}
pub(super) fn failure(e: anyhow::Error) -> JsonRpcError {
    let text = format!("{e:#}");
    let (code, kind) = if text.contains("revision conflict") {
        (1008, "CONFLICT")
    } else if text.contains("NOT_FOUND") {
        (1003, "NOT_FOUND")
    } else if text.contains("INVALID_PARAMS") {
        (1002, "INVALID_PARAMS")
    } else {
        (1000, "INTERNAL")
    };
    rpc_err(code, text, kind)
}
fn checked(db: &Database, id: &str) -> Result<()> {
    ensure!(
        !id.is_empty() && id.len() <= 128 && id.trim() == id && !id.chars().any(char::is_control),
        "INVALID_PARAMS: invalid session id"
    );
    crate::transcripts::transcript_path(db.data_dir(), id)?;
    Ok(())
}

/// Old consent is revoked, never translated into authorization for model calls.
pub(super) fn snapshot(db: &Database, session: &str) -> Result<Value> {
    checked(db, session)?;
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    // Also fence stale in-process callers; the startup migration alone is not a sender guard.
    store::retire(&tx, Some(session))?;
    let a = auth::get(&tx, session)?;
    let rate = store::rate_limit(&tx, crate::db::now_ms())?;
    tx.commit()?;
    Ok(
        json!({"sessionId":session,"enabled":false,"revision":a.revision,"nextCheckAt":null,"items":[],"rateLimit":rate}),
    )
}
pub(super) fn retired() -> JsonRpcError {
    rpc_err(
        1001,
        "Legacy natural follow-ups are retired",
        "UNAUTHORIZED",
    )
}
pub(super) fn handle(
    db: &Database,
    method: &str,
    params: Value,
) -> std::result::Result<Value, JsonRpcError> {
    match method {
        "session.naturalFollowUpSnapshot" => {
            let p: Session = serde_json::from_value(params).map_err(invalid)?;
            snapshot(db, &p.session_id).map_err(failure)
        }
        "session.setNaturalFollowUpEnabled" => {
            let p: Enable = serde_json::from_value(params).map_err(invalid)?;
            checked(db, &p.session_id).map_err(failure)?;
            if p.expected_revision < 0 {
                return Err(invalid("Invalid authorization revision"));
            }
            if p.enabled {
                return Err(retired());
            }
            auth::set(db.conn(), &p.session_id, p.expected_revision, false).map_err(failure)?;
            snapshot(db, &p.session_id).map_err(failure)
        }
        "session.actNaturalFollowUp" => Err(retired()),
        "session.tickNaturalFollowUps" => {
            let p: Tick = serde_json::from_value(params).map_err(invalid)?;
            if p.question_text.is_empty()
                || p.question_text.len() > 200
                || p.question_text.trim() != p.question_text
                || p.question_text.chars().any(char::is_control)
            {
                return Err(invalid("Invalid generic questionText"));
            }
            let mut result = snapshot(db, &p.session_id).map_err(failure)?;
            result["messages"] = json!([]);
            Ok(result)
        }
        _ => Err(invalid("Unknown natural follow-up method")),
    }
}
#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;
