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
use chrono::Local;
use rusqlite::{params, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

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
pub(super) fn parse(text: &str) -> Option<&str> {
    let chinese = text
        .strip_prefix("我准备")
        .or_else(|| text.strip_prefix("我打算"));
    if let Some(action) = chinese {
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
        .then_some(action);
    }
    let action = text.strip_prefix("I plan to ")?;
    let action = action.strip_suffix('.').unwrap_or(action);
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
    .then_some(action)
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
    let seqs = items.iter().map(|i| i.source_seq).collect();
    let evidence = sessions::owner_inputs::validated_plain_texts(db, session, &seqs)?;
    items.retain(|item| {
        evidence
            .get(&item.source_seq)
            .is_some_and(|texts| texts.len() == 1 && texts[0] == item.quote)
    });
    let mut next = items
        .iter()
        .filter(|i| i.status == "waiting")
        .map(|i| i.due_at)
        .min();
    if a.enabled {
        let cursor = cursors::get(&tx, session, a.revision)?;
        if let Some(deadline) = cursor.next_run_at {
            next = Some(next.map_or(deadline, |n| n.min(deadline)));
        }
    }
    tx.commit()?;
    Ok(
        json!({"sessionId":session,"enabled":a.enabled,"revision":a.revision,"nextCheckAt":next,"items":items}),
    )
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
    let seqs = HashSet::from([item.source_seq]);
    let evidence = sessions::owner_inputs::validated_plain_texts(db, &p.session_id, &seqs)?;
    if !evidence
        .get(&item.source_seq)
        .is_some_and(|t| t.len() == 1 && t[0] == item.quote)
    {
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
fn process(
    db: &Database,
    session: &str,
    a: &auth::Authorization,
) -> std::result::Result<(), JsonRpcError> {
    let cursor = cursors::get(db.conn(), session, a.revision).map_err(failure)?;
    let now = crate::db::now_ms();
    if cursor.next_run_at.is_none_or(|d| d > now)
        || cursor.pending_until_seq <= cursor.last_processed_seq
    {
        return Ok(());
    }
    let batch = super::follow_up_cursors::handle(
        db,
        "session.readFollowUpBatch",
        json!({"sessionId":session,"authorizationRevision":a.revision,"cursorRevision":cursor.revision,"limit":200}),
    )?;
    let inputs = batch["page"]["inputs"]
        .as_array()
        .ok_or_else(|| invalid("Invalid input page"))?;
    let seqs = inputs.iter().filter_map(|v| v["seq"].as_i64()).collect();
    let texts =
        sessions::owner_inputs::validated_plain_texts(db, session, &seqs).map_err(failure)?;
    // Promote only the newest direct owner input, never an older surviving statement.
    let latest: i64 = db
        .conn()
        .query_row(
            "SELECT COALESCE(MAX(seq),0) FROM owner_inputs WHERE session_id=?1",
            [session],
            |r| r.get(0),
        )
        .map_err(|e| failure(e.into()))?;
    let selected = inputs.iter().find_map(|source| {
        let seq = source["seq"].as_i64()?;
        if seq != latest {
            return None;
        }
        let text = texts.get(&seq)?.as_slice();
        if text.len() != 1 {
            return None;
        }
        let summary = parse(&text[0])?;
        Some((
            seq,
            text[0].clone(),
            summary.to_owned(),
            source["createdAt"].as_i64()?,
        ))
    });
    let candidates = selected.as_ref().map_or_else(
        || json!([]),
        |(seq, quote, summary, _)| json!([{"sourceSeq":seq,"quote":quote,"summary":summary}]),
    );
    let through = batch["page"]["nextAfterSeq"]
        .as_i64()
        .ok_or_else(|| invalid("Invalid input boundary"))?;
    let commit_id = format!("natural:{}:{}:{through}", a.revision, cursor.revision);
    super::follow_up_candidates::commit_and(
        db,
        json!({"sessionId":session,"authorizationRevision":a.revision,"cursorRevision":cursor.revision,"commitId":commit_id,"candidates":candidates}),
        |tx, receipt| {
            if let Some((seq, quote, summary, created)) = &selected {
                let id = receipt["candidateIds"][0]
                    .as_str()
                    .ok_or_else(|| invalid("Missing candidate identity"))?;
                let due = created
                    .saturating_add(1_800_000)
                    .max(cursor.next_run_at.unwrap_or(i64::MAX));
                tx.execute("UPDATE assistant_natural_follow_ups SET status='superseded',revision=revision+1 WHERE session_id=?1 AND status='waiting'",[session]).map_err(|e|failure(e.into()))?;
                tx.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id) VALUES(?1,?2,?3,?4,?5,?6,'waiting',?7,?8,?9,?10)",params![id,session,a.revision,seq,quote,summary,created,due,created.saturating_add(7_200_000),format!("assistant-natural-followup:{id}")]).map_err(|e|failure(e.into()))?;
            }
            Ok(())
        },
    )?;
    Ok(())
}
fn tick(db: &Database, p: Tick) -> std::result::Result<Value, JsonRpcError> {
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
        process(db, &p.session_id, &a)?;
        let now = crate::db::now_ms();
        for item in store::items(db.conn(), &p.session_id, a.revision)
            .map_err(failure)?
            .into_iter()
            .filter(|i| i.status == "waiting")
        {
            let expires = item.created_at.saturating_add(7_200_000);
            let same_day = chrono::DateTime::from_timestamp_millis(item.created_at)
                .zip(chrono::DateTime::from_timestamp_millis(now))
                .is_some_and(|(s, n)| {
                    s.with_timezone(&Local).date_naive() == n.with_timezone(&Local).date_naive()
                });
            if now >= expires || !same_day {
                db.conn().execute("UPDATE assistant_natural_follow_ups SET status='expired',revision=revision+1 WHERE id=?1 AND status='waiting'",[&item.id]).map_err(|e|failure(e.into()))?;
            } else if sessions::natural_follow_ups::delivery_window(
                item.created_at,
                item.due_at,
                expires,
                now,
            ) {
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
