//! Private staged wake publication under the same Host lock as owner input.
use super::*;
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;

fn verify(db: &Database, session: &str) -> Result<()> {
    anyhow::ensure!(
        crate::assistant_identity::is_assistant(db, session)?,
        "Assistant identity required"
    );
    let live: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM available_sessions WHERE id=?1 AND project_id IS NULL)",
        [session],
        |r| r.get(0),
    )?;
    anyhow::ensure!(live, "Current projectless assistant required");
    Ok(())
}
fn watermark(db: &Database) -> Result<i64> {
    Ok(db.conn().query_row(
        "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='owner_inputs'),0)",
        [],
        |r| r.get(0),
    )?)
}
fn owner_seq(db: &Database, session: &str) -> Result<i64> {
    let seq: i64 = db.conn().query_row(
        "SELECT COALESCE(MAX(seq),0) FROM owner_inputs WHERE session_id=?1",
        [session],
        |r| r.get(0),
    )?;
    if seq == 0 {
        return Ok(0);
    }
    let valid =
        owner_inputs::validated_texts(db, session, &std::collections::HashSet::from([seq]))?;
    Ok(if valid.contains_key(&seq) { seq } else { 0 })
}
fn bounded_messages(db: &Database, session: &str) -> Result<Vec<UiMessage>> {
    let detail = get_session_for_display(
        db,
        session,
        SessionReadOptions {
            message_limit: Some(100),
            strict_history: true,
            history_byte_budget: Some(160_000),
            content_limit: Some(12_000),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("Assistant history unavailable"))?;
    Ok(detail.messages)
}

// Fingerprint exactly the canonical bounded context used for generation, not
// transcript metadata (which misses same-size edits) or unbounded file bytes.
fn history_revision(session: &str, messages: &[UiMessage]) -> Result<String> {
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(&(
        session, messages,
    ))?)))
}

pub(crate) fn context(db: &Database, session: &str) -> Result<Value> {
    verify(db, session)?;
    let owner = owner_seq(db, session)?;
    let messages = bounded_messages(db, session)?;
    let revision = history_revision(session, &messages)?;
    Ok(
        json!({"ownerSeq":owner,"latestOwnerSeq":watermark(db)?,"historyRevision":revision,"messages":messages}),
    )
}

/// No await between the final receipt/idle fence and durable append. Main owns
/// task consent and checks its own generation immediately before this RPC.
pub(crate) fn append(
    db: &Database,
    session: &str,
    expected: i64,
    expected_receipt: i64,
    expected_history_revision: &str,
    message: &UiMessage,
) -> Result<bool> {
    verify(db, session)?;
    anyhow::ensure!(
        message.id.starts_with("assistant-wake:")
            && message.role == "assistant"
            && message.status.as_deref() == Some("complete")
            && message.session_message.is_none()
            && !message.content.trim().is_empty()
            && message.content.len() <= 16_000,
        "Invalid staged wake message"
    );
    if message_indexed(db, session, &message.id)? {
        return Ok(false);
    }
    if expected != watermark(db)? || expected_receipt != owner_seq(db, session)? {
        return Ok(false);
    }
    let idle: bool = db.conn().query_row("SELECT NOT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running') AND NOT EXISTS(SELECT 1 FROM turn_queue WHERE session_id=?1)", [session], |r| r.get(0))?;
    if !idle {
        return Ok(false);
    }
    // The RPC holds the existing Host lock through this re-read and append.
    // Assistant/system corrections may leave both owner-input fences unchanged.
    if expected_history_revision != history_revision(session, &bounded_messages(db, session)?)? {
        return Ok(false);
    }
    let path = transcripts::transcript_path(db.data_dir(), session)?;
    // A prior unknown append is never replayed after restart. Even an orphan
    // exact ID is a historical delivery, not permission for a fresh message.
    if transcript_contains_id(db, session, &message.id)? {
        return Ok(false);
    }
    let original = match std::fs::metadata(&path) {
        Ok(m) => Some(m.len()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let tx = db.conn().unchecked_transaction()?;
    let result = (|| -> Result<()> {
        append_reserved_reminder(db, &tx, session, message.clone())?;
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path)?
            .sync_all()?;
        tx.commit()?;
        Ok(())
    })();
    invalidate_transcript_layout(session);
    if let Err(error) = result {
        let restore = (|| -> Result<()> {
            if let Some(len) = original {
                let f = OpenOptions::new().write(true).open(&path)?;
                f.set_len(len)?;
                f.sync_all()?;
            } else if let Err(e) = std::fs::remove_file(&path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
            Ok(())
        })();
        restore.context("Restore transcript after failed wake publication")?;
        return Err(error);
    }
    Ok(true)
}
