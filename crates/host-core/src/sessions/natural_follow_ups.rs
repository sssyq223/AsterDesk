//! One-shot follow-up append: provenance, consent, ledger and transcript under one writer lock.
use super::*;
use crate::db::{
    follow_up_authorizations as auth, follow_up_cursors as cursors,
    natural_follow_ups::{self as store, Item},
};
#[cfg(test)]
use chrono::{Local, Timelike};
use std::fs::OpenOptions;

/// Host-local daytime and source day; no caller-supplied clock or next-day catch-up.
#[cfg(test)]
pub(crate) fn delivery_window(created: i64, due: i64, expires: i64, now: i64) -> bool {
    let Some(source) = chrono::DateTime::from_timestamp_millis(created) else {
        return false;
    };
    let Some(current) = chrono::DateTime::from_timestamp_millis(now) else {
        return false;
    };
    let source = source.with_timezone(&Local);
    let current = current.with_timezone(&Local);
    now >= due
        && now < expires
        && source.date_naive() == current.date_naive()
        && (8..22).contains(&current.hour())
}
pub(crate) fn deliver(
    db: &Database,
    session: &str,
    epoch: i64,
    item: &Item,
    question: &str,
) -> Result<Option<UiMessage>> {
    deliver_at(db, session, epoch, item, question, now_ms())
}
fn deliver_at(
    db: &Database,
    session: &str,
    epoch: i64,
    item: &Item,
    question: &str,
    now: i64,
) -> Result<Option<UiMessage>> {
    anyhow::ensure!(
        question.len() <= 200 && !question.is_empty() && !question.contains(&item.quote),
        "INVALID_PARAMS: generic question required"
    );
    let tx =
        rusqlite::Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)?;
    let a = auth::get(&tx, session)?;
    if !a.enabled || a.revision != epoch {
        return Ok(None);
    }
    let cursor = cursors::get(&tx, session, epoch)?;
    let ready:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM assistant_natural_follow_ups n JOIN owner_inputs o ON o.seq=n.source_seq AND o.session_id=n.session_id
      WHERE n.id=?1 AND n.session_id=?2 AND n.authorization_revision=?3 AND n.revision=?4 AND n.status='waiting'
      AND n.source_seq=?5 AND n.quote=?6 AND n.created_at=o.created_at AND n.due_at<=?7 AND n.expires_at>?7 AND n.due_at=?8 AND n.expires_at=?9 AND n.target_date IS ?10 AND n.time_zone IS ?11
      AND n.source_seq>(SELECT enabled_after_seq FROM assistant_follow_up_authorizations WHERE session_id=?2)
      AND NOT EXISTS(SELECT 1 FROM owner_inputs newer WHERE newer.session_id=n.session_id AND newer.seq>(SELECT last_processed_seq FROM assistant_follow_up_cursors WHERE session_id=n.session_id))
      AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.session_id=n.session_id AND t.status='running')
      AND NOT EXISTS(SELECT 1 FROM turn_queue q WHERE q.session_id=n.session_id)
      AND NOT EXISTS(SELECT 1 FROM assistant_natural_follow_up_deliveries d WHERE d.item_id=n.id))",params![item.id,session,epoch,item.revision,item.source_seq,item.quote,now,item.due_at,item.window_ends_at,item.target_date,item.time_zone],|r|r.get(0))?;
    if !ready
        || cursor.pending_until_seq != cursor.last_processed_seq
        || !store::schedule::eligible(item, now)
    {
        return Ok(None);
    }
    if !valid_evidence(db, session, item)? {
        tx.commit()?;
        return Ok(None);
    }
    let rate = store::rate_limit(&tx, now)?;
    if rate.delivered_today > 0 || rate.next_allowed_at.is_some_and(|t| t > now) {
        return Ok(None);
    }
    // No await or external callback between this final evidence check and append.
    append_checked(db, tx, session, item, question, now).map(Some)
}
fn append_checked(
    db: &Database,
    tx: rusqlite::Transaction<'_>,
    session: &str,
    item: &Item,
    question: &str,
    now: i64,
) -> Result<UiMessage> {
    store::reserve_budget(&tx, now)?;
    let message_id = format!("assistant-natural-followup:{}", item.id);
    let message: UiMessage = serde_json::from_value(
        json!({"id":message_id,"role":"assistant","status":"complete","content":question,"createdAt":ms_to_ts(now)}),
    )?;
    let path = transcripts::transcript_path(db.data_dir(), session)?;
    let original = match std::fs::metadata(&path) {
        Ok(m) => Some(m.len()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let result = (|| -> Result<UiMessage> {
        tx.execute("INSERT INTO assistant_natural_follow_up_deliveries(item_id,message_id,delivered_at) VALUES(?1,?2,?3)",params![item.id,message_id,now])?;
        let changed=tx.execute("UPDATE assistant_natural_follow_ups SET status='asked',asked_at=?2,revision=revision+1 WHERE id=?1 AND status='waiting' AND revision=?3",params![item.id,now,item.revision])?;
        anyhow::ensure!(changed == 1, "Natural follow-up item revision conflict");
        // Recover only an unindexed exact-id orphan. Never regenerate an indexed/deleted delivery.
        anyhow::ensure!(
            message_owner(db, &message_id)?.is_none(),
            "Follow-up message id already indexed"
        );
        let records = transcripts::read_transcript(db.data_dir(), session)?;
        let delivered = if let Some(record) = records.into_iter().find(|r| r.id == message_id) {
            let recovered = record_to_ui(record.clone());
            anyhow::ensure!(
                recovered.role == "assistant" && recovered.content == question,
                "Unexpected natural follow-up orphan"
            );
            let text = record_index_text(&record);
            index_appended_record(&tx, session, None, &record, text.as_deref())?;
            recovered
        } else {
            // Existing reminder append owns canonical JSONL/index wiring.
            append_reserved_reminder(db, &tx, session, message.clone())?;
            message
        };
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)?
            .sync_all()?;
        tx.commit()?;
        Ok(delivered)
    })();
    invalidate_transcript_layout(session);
    match result {
        Ok(message) => Ok(message),
        Err(error) => {
            // Match the trusted receipt append's rollback semantics, including fsync.
            let rollback = (|| -> Result<()> {
                match original {
                    Some(len) => {
                        let file = OpenOptions::new().write(true).open(&path)?;
                        file.set_len(len)?;
                        file.sync_all()?;
                    }
                    None => match std::fs::remove_file(&path) {
                        Ok(()) => (),
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                        Err(e) => return Err(e.into()),
                    },
                }
                Ok(())
            })();
            match rollback {
                Ok(()) => Err(error),
                Err(rollback) => Err(error.context(format!(
                    "restore transcript after failed natural follow-up append: {rollback:#}"
                ))),
            }
        }
    }
}

#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;

pub(crate) fn valid_evidence(db: &Database, session: &str, item: &Item) -> Result<bool> {
    let rows = store::evidence(db.conn(), item)?;
    if rows.len() > 32 {
        return Ok(false);
    }
    let seqs = rows.iter().map(|r| r.0).collect();
    let texts = owner_inputs::validated_plain_texts(db, session, &seqs)?;
    let mut valid = true;
    for (seq, quote, created, zone) in rows {
        let same:bool=db.conn().query_row("SELECT EXISTS(SELECT 1 FROM owner_inputs WHERE seq=?1 AND session_id=?2 AND created_at=?3 AND (?4 IS NULL OR received_time_zone IS ?4))",params![seq,session,created,zone],|r|r.get(0))?;
        valid &= same
            && texts
                .get(&seq)
                .is_some_and(|t| t.len() == 1 && t[0] == quote);
    }
    if !valid {
        db.conn().execute("UPDATE assistant_follow_up_authorizations SET enabled=0,revision=revision+1 WHERE session_id=?1 AND enabled=1",[session])?;
        db.conn().execute("UPDATE assistant_natural_follow_ups SET status='cancelled',revision=revision+1 WHERE id=?1 AND status='waiting'",[&item.id])?;
    }
    Ok(valid)
}
