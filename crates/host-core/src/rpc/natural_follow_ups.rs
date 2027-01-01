//! Minimal deterministic owner-intention processing. Private pi-host transport only.
use super::{rpc_err, JsonRpcError};
use crate::{
    db::{
        follow_up_authorizations as auth, follow_up_cursors as cursors,
        natural_follow_ups as store, Database,
    },
    sessions,
};
use anyhow::{ensure, Result};
use store::schedule;
#[path = "natural_follow_up_processing.rs"]
mod processing;
use rusqlite::{params, Transaction, TransactionBehavior};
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
struct Act {
    session_id: String,
    id: String,
    operation: Operation,
    expected_revision: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Complete,
    Cancel,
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
/// Closed vocabulary: no free-form object, continuation or semantic guessing.
#[cfg(test)]
pub(super) fn parse(text: &str) -> Option<&str> {
    parse_plan(text).map(|p| p.0)
}
fn parse_plan(text: &str) -> Option<(&str, u64)> {
    let chinese = [
        ("我明天准备", 1),
        ("我明天打算", 1),
        ("我准备明天", 1),
        ("我打算明天", 1),
        ("我准备", 0),
        ("我打算", 0),
    ]
    .into_iter()
    .find_map(|(prefix, days)| text.strip_prefix(prefix).map(|action| (action, days)));
    if let Some((action, days)) = chinese {
        let action = action.strip_suffix('。').unwrap_or(action);
        return matches!(
            action,
            "读书"
                | "读一会儿书"
                | "看书"
                | "整理书桌"
                | "收拾书桌"
                | "整理房间"
                | "收拾房间"
                | "练字"
                | "练钢琴"
                | "练习钢琴"
                | "画画"
        )
        .then_some((action, days));
    }
    let action = text.strip_prefix("I plan to ")?;
    let action = action.strip_suffix('.').unwrap_or(action);
    let (action, days) = if let Some(a) = action.strip_suffix(" tomorrow") {
        (a, 1)
    } else {
        (action, 0)
    };
    matches!(
        action,
        "read a book"
            | "read for a while"
            | "tidy my desk"
            | "tidy my room"
            | "practice piano"
            | "practice drawing"
            | "draw a picture"
            | "practice handwriting"
    )
    .then_some((action, days))
}

pub(super) fn snapshot(db: &Database, session: &str) -> Result<Value> {
    checked(db, session)?;
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    let a = auth::get(&tx, session)?;
    let mut items = if a.enabled {
        store::items(&tx, session, a.revision)?
    } else {
        vec![]
    };
    let mut verified = Vec::new();
    for item in items.drain(..) {
        if sessions::natural_follow_ups::valid_evidence(db, session, &item)? {
            verified.push(item);
        }
    }
    items = verified;
    let now = crate::db::now_ms();
    let rate = store::rate_limit(&tx, now)?;
    let mut next = None;
    if a.enabled && auth::get(&tx, session)?.enabled {
        let cursor = cursors::get(&tx, session, a.revision)?;
        if cursor.pending_until_seq > cursor.last_processed_seq {
            next = cursor.next_run_at.map(|d| d.max(now.saturating_add(1_000)));
        } else {
            next = items
                .iter()
                .filter(|i| i.status == "waiting")
                .filter_map(|i| schedule::next_check(i, now, &rate))
                .min();
        }
    }
    let a = auth::get(&tx, session)?;
    if !a.enabled {
        items.clear();
        next = None;
    }
    tx.commit()?;
    let items = items
        .iter()
        .map(serialize_item)
        .collect::<Result<Vec<_>>>()?;
    Ok(
        json!({"sessionId":session,"enabled":a.enabled,"revision":a.revision,"nextCheckAt":next,"items":items,"rateLimit":rate}),
    )
}
// The wire representation is not the authoritative scheduling/evidence record.
fn serialize_item(item: &store::Item) -> Result<Value> {
    let mut value = serde_json::to_value(item)?;
    if let Some(zone) = schedule::display_zone(item) {
        value["timeZone"] = json!(zone);
    }
    Ok(value)
}
fn act(db: &Database, p: Act) -> Result<Value> {
    checked(db, &p.session_id)?;
    ensure!(
        p.expected_revision >= 0 && !p.id.is_empty() && p.id.len() <= 128,
        "INVALID_PARAMS: invalid action"
    );
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    let a = auth::get(&tx, &p.session_id)?;
    ensure!(
        a.enabled,
        "Natural follow-up authorization revision conflict"
    );
    let item = store::items(&tx, &p.session_id, a.revision)?
        .into_iter()
        .find(|i| i.id == p.id)
        .ok_or_else(|| anyhow::anyhow!("NOT_FOUND: natural follow-up not found"))?;
    ensure!(
        item.revision == p.expected_revision,
        "Natural follow-up item revision conflict"
    );
    if !sessions::natural_follow_ups::valid_evidence(db, &p.session_id, &item)? {
        tx.commit()?;
        return Err(anyhow::anyhow!(
            "Natural follow-up source revision conflict"
        ));
    }
    let status = match p.operation {
        Operation::Complete => "completed",
        Operation::Cancel => "cancelled",
    };
    // Every terminal status is final; correct-revision repeats are harmless.
    if item.status == "waiting" {
        tx.execute("UPDATE assistant_natural_follow_ups SET status=?2,revision=revision+1 WHERE id=?1 AND revision=?3",params![p.id,status,p.expected_revision])?;
    }
    tx.commit()?;
    snapshot(db, &p.session_id)
}
fn tick(db: &Database, p: Tick) -> std::result::Result<Value, JsonRpcError> {
    tick_at(db, p, crate::db::now_ms())
}
fn tick_at(db: &Database, p: Tick, now: i64) -> std::result::Result<Value, JsonRpcError> {
    checked(db, &p.session_id).map_err(failure)?;
    if p.question_text.is_empty()
        || p.question_text.len() > 200
        || p.question_text.trim() != p.question_text
        || p.question_text.chars().any(char::is_control)
    {
        return Err(invalid("Invalid generic questionText"));
    }
    let a = auth::get(db.conn(), &p.session_id).map_err(failure)?;
    let mut messages = vec![];
    if a.enabled {
        processing::process(db, &p.session_id, &a).map_err(failure)?;
        let live = auth::get(db.conn(), &p.session_id).map_err(failure)?;
        let reconciled = if live.enabled && live.revision == a.revision {
            let cursor = cursors::get(db.conn(), &p.session_id, a.revision).map_err(failure)?;
            cursor.pending_until_seq <= cursor.last_processed_seq
        } else {
            false
        };
        for item in store::items(db.conn(), &p.session_id, a.revision)
            .map_err(failure)?
            .into_iter()
            // Timely controls in later pages must run before expiry or delivery.
            .filter(|i| i.status == "waiting" && reconciled)
        {
            if now >= item.window_ends_at {
                db.conn().execute("UPDATE assistant_natural_follow_ups SET status='expired',revision=revision+1 WHERE id=?1 AND status='waiting'",[&item.id]).map_err(|e|failure(e.into()))?;
            } else if schedule::eligible(&item, now) {
                if let Some(message) = sessions::natural_follow_ups::deliver(
                    db,
                    &p.session_id,
                    a.revision,
                    &item,
                    &p.question_text,
                )
                .map_err(failure)?
                {
                    messages.push(message);
                }
            }
        }
    }
    let mut result = snapshot(db, &p.session_id).map_err(failure)?;
    result["messages"] = serde_json::to_value(messages).map_err(invalid)?;
    Ok(result)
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
            auth::set(db.conn(), &p.session_id, p.expected_revision, p.enabled).map_err(failure)?;
            snapshot(db, &p.session_id).map_err(failure)
        }
        "session.actNaturalFollowUp" => {
            act(db, serde_json::from_value(params).map_err(invalid)?).map_err(failure)
        }
        "session.tickNaturalFollowUps" => {
            tick(db, serde_json::from_value(params).map_err(invalid)?)
        }
        _ => Err(invalid("Unknown natural follow-up method")),
    }
}
#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;
