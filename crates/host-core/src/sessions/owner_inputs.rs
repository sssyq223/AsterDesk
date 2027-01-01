//! Enrollment is deliberately separate from generic/plugin append.
use super::*;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};

#[derive(Deserialize)]
pub(crate) enum OwnerOrigin {
    #[serde(rename = "desktop-owner")]
    Desktop,
    #[serde(rename = "remote-owner")]
    Remote,
}
impl OwnerOrigin {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Desktop => "desktop-owner",
            Self::Remote => "remote-owner",
        }
    }
}

pub(crate) fn append(
    db: &Database,
    session: &str,
    turn: &str,
    message: &UiMessage,
    origin: OwnerOrigin,
) -> Result<Option<String>> {
    anyhow::ensure!(
        message.role == "user"
            && message.session_message.is_none()
            && !message.id.trim().is_empty(),
        "INVALID_PARAMS: owner user message required"
    );
    anyhow::ensure!(
        !turn.trim().is_empty() && message.turn_id.as_deref().is_none_or(|id| id == turn),
        "INVALID_PARAMS: turn mismatch"
    );
    let tx = db.conn().unchecked_transaction()?;
    let live: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM turns t JOIN available_sessions s ON s.id=t.session_id WHERE t.id=?1 AND t.session_id=?2 AND t.status='running')",params![turn,session],|r|r.get(0))?;
    anyhow::ensure!(live, "INVALID_PARAMS: live session turn required");
    let created = session_created_at(db, session)?;
    let message = crate::session_collaboration::prepare_append(db, session, message, Some(turn))?;
    let (mut record, text) = ui_to_record(&message);
    if message_indexed(db, session, &record.id)? {
        return Ok(None);
    }
    if let Some(owner) = message_owner(db, &record.id)? {
        if owner != session {
            if transcript_contains_id(db, session, &record.id)? {
                return Ok(None);
            }
            record.id = namespaced_message_id(session, &record.id);
        }
    }
    let seen: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM owner_input_seen_ids WHERE message_id=?1)",
        [&record.id],
        |r| r.get(0),
    )?;
    // Orphan JSONL after a crash is durable historical content, not a new input.
    if seen || transcript_contains_id(db, session, &record.id)? {
        return Ok(None);
    }
    let path = transcripts::transcript_path(db.data_dir(), session)?;
    let original = match std::fs::metadata(&path) {
        Ok(meta) => Some(meta.len()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let bytes = format!("{}\n", transcripts::tagged("message", &record)?).into_bytes();
    let result = (|| -> Result<()> {
        transcripts::append_message(db.data_dir(), session, &created, &record)?;
        let file = OpenOptions::new().read(true).write(true).open(&path)?;
        file.sync_all()?;
        let offset = file
            .metadata()?
            .len()
            .checked_sub(bytes.len() as u64)
            .ok_or_else(|| anyhow!("short transcript append"))?;
        index_appended_record(&tx, session, Some(turn), &record, text.as_deref())?;
        tx.execute("INSERT INTO owner_inputs(message_id,session_id,turn_id,owner_origin,created_at,content_digest,byte_offset,byte_length,received_time_zone) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",params![record.id,session,turn,origin.as_str(),now_ms(),hex::encode(Sha256::digest(&bytes)),offset as i64,bytes.len() as i64,crate::db::natural_follow_ups::schedule::local_zone()])?;
        crate::db::follow_up_cursors::register_input(&tx, session)?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = result {
        // The failed/dropped transaction rolls back both index and enrollment.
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
        invalidate_transcript_layout(session);
        if let Err(rollback) = rollback {
            return Err(error.context(format!(
                "restore transcript after failed owner append: {rollback:#}"
            )));
        }
        return Err(error);
    }
    invalidate_transcript_layout(session);
    Ok(Some(record.id))
}

pub(crate) fn list(db: &Database, session: &str, after: i64, limit: i64) -> Result<Value> {
    list_through(db, session, after, i64::MAX, limit)
}

/// The caller owns the authorization/epoch check. Bound scans to its captured input range.
pub(crate) fn list_through(
    db: &Database,
    session: &str,
    after: i64,
    through: i64,
    limit: i64,
) -> Result<Value> {
    let tx = if db.conn().is_autocommit() {
        Some(db.conn().unchecked_transaction()?)
    } else {
        None
    };
    anyhow::ensure!(
        after >= 0 && through >= 0 && (1..=200).contains(&limit),
        "Invalid owner input bounds"
    );
    let after = after.min(through);
    let mut invalidated = false;
    let mut stmt=db.conn().prepare("SELECT o.seq,o.message_id,o.turn_id,o.owner_origin,o.created_at,o.content_digest,o.byte_offset,o.byte_length FROM owner_inputs o JOIN messages m ON m.id=o.message_id AND m.session_id=o.session_id AND m.turn_id=o.turn_id WHERE o.session_id=?1 AND o.seq>?2 AND o.seq<=?4 ORDER BY o.seq LIMIT ?3")?;
    let rows = stmt
        .query_map(params![session, after, limit, through], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let path = transcripts::transcript_path(db.data_dir(), session)?;
    let mut file = match File::open(&path) {
        Ok(file) => Some(file),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let mut inputs = Vec::new();
    let mut next = after;
    for (seq, id, turn, origin, created, digest, offset, len) in rows {
        next = seq;
        let valid = if let Some(file) = file.as_mut() {
            file.seek(SeekFrom::Start(offset as u64))?;
            let mut hasher = Sha256::new();
            let mut remaining = len as u64;
            let mut buffer = [0u8; 8192];
            while remaining > 0 {
                let size = remaining.min(buffer.len() as u64) as usize;
                let count = file.read(&mut buffer[..size])?;
                if count == 0 {
                    break;
                }
                hasher.update(&buffer[..count]);
                remaining -= count as u64;
            }
            remaining == 0 && hex::encode(hasher.finalize()) == digest
        } else {
            false
        };
        if valid {
            inputs.push(json!({"messageId":id,"turnId":turn,"seq":seq,"ownerOrigin":origin,"createdAt":created}));
        } else {
            retire_invalid_receipt(db, session, seq)?;
            invalidated = true;
        }
    }
    if invalidated {
        crate::db::follow_up_cursors::register_input(db.conn(), session)?;
    }
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(json!({"inputs":inputs,"nextAfterSeq":next}))
}

/// Read at most 200 exact receipt spans, never the whole transcript. The caller
/// may own the transaction so retirement can commit before a checkpoint conflict.
pub(crate) fn validated_texts(
    db: &Database,
    session: &str,
    seqs: &std::collections::HashSet<i64>,
) -> Result<HashMap<i64, Vec<String>>> {
    validated_texts_inner(db, session, seqs, false)
}
pub(crate) fn validated_plain_texts(
    db: &Database,
    session: &str,
    seqs: &std::collections::HashSet<i64>,
) -> Result<HashMap<i64, Vec<String>>> {
    validated_texts_inner(db, session, seqs, true)
}
fn validated_texts_inner(
    db: &Database,
    session: &str,
    seqs: &std::collections::HashSet<i64>,
    plain: bool,
) -> Result<HashMap<i64, Vec<String>>> {
    anyhow::ensure!(seqs.len() <= 200, "too many follow-up evidence sources");
    let mut result = HashMap::new();
    if seqs.is_empty() {
        return Ok(result);
    }
    let tx = if db.conn().is_autocommit() {
        Some(db.conn().unchecked_transaction()?)
    } else {
        None
    };
    let path = transcripts::transcript_path(db.data_dir(), session)?;
    let mut file = match File::open(path) {
        Ok(file) => Some(file),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    let mut retired = false;
    // Bound allocation even for unusually large historical transcript records.
    let mut remaining_bytes = 64u64 * 1024 * 1024;
    for seq in seqs {
        let receipt=db.conn().query_row(
            "SELECT o.message_id,o.content_digest,o.byte_offset,o.byte_length
             FROM owner_inputs o JOIN messages m ON m.id=o.message_id AND m.session_id=o.session_id
               AND m.turn_id=o.turn_id AND m.role='user'
             JOIN turns t ON t.id=o.turn_id AND t.session_id=o.session_id
             WHERE o.session_id=?1 AND o.seq=?2 AND o.owner_origin IN ('desktop-owner','remote-owner')",
            params![session,seq],
            |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?)),
        ).optional()?;
        let Some((id, digest, offset, len)) = receipt else {
            continue;
        };
        let record = if let Some(file) = file.as_mut().filter(|_| offset >= 0 && len > 0) {
            anyhow::ensure!(
                (len as u64) <= remaining_bytes,
                "INVALID_PARAMS: follow-up evidence exceeds 64 MiB byte budget"
            );
            remaining_bytes -= len as u64;
            file.seek(SeekFrom::Start(offset as u64))?;
            let mut bytes = Vec::new();
            file.take(len as u64).read_to_end(&mut bytes)?;
            if bytes.len() as u64 == len as u64 && hex::encode(Sha256::digest(&bytes)) == digest {
                match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) if value.get("type").and_then(Value::as_str) == Some("message") => {
                        serde_json::from_value::<MessageRecord>(value).ok()
                    }
                    _ => None,
                }
            } else {
                None
            }
        } else {
            None
        };
        if let Some(record) =
            record.filter(|r| r.id == id && r.role == "user" && r.blocks.is_array())
        {
            if !plain {
                result.insert(*seq, follow_up_text_blocks(&record.blocks));
            } else if let Some(blocks) = record.blocks.as_array().filter(|b| b.len() == 1) {
                if blocks[0]["type"] == "text" {
                    if let Some(text) = blocks[0]["text"].as_str() {
                        // Structured content arrays, images and quoted JSON strings are not intentions.
                        if serde_json::from_str::<Value>(text).is_err() {
                            result.insert(*seq, vec![text.to_owned()]);
                        }
                    }
                }
            }
        } else {
            retire_invalid_receipt(db, session, *seq)?;
            retired = true;
        }
    }
    if retired {
        crate::db::follow_up_cursors::register_input(db.conn(), session)?;
    }
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(result)
}
// Both receipt readers hold a transaction. Revocation and retirement are indivisible.
fn retire_invalid_receipt(db: &Database, session: &str, seq: i64) -> Result<()> {
    db.conn().execute("UPDATE assistant_follow_up_authorizations SET enabled=0,revision=revision+1 WHERE session_id=?1 AND enabled=1",[session])?;
    db.conn().execute(
        "DELETE FROM owner_inputs WHERE session_id=?1 AND seq=?2",
        params![session, seq],
    )?;
    Ok(())
}
fn follow_up_text_blocks(blocks: &Value) -> Vec<String> {
    let mut texts = Vec::new();
    let Some(blocks) = blocks.as_array() else {
        return texts;
    };
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let Some(text) = block.get("text").and_then(Value::as_str) else {
            continue;
        };
        match serde_json::from_str::<Value>(text) {
            Ok(Value::String(value)) => texts.push(value),
            Ok(Value::Array(items)) => {
                for item in items {
                    if item.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            texts.push(text.to_owned());
                        }
                    }
                }
            }
            Ok(_) => {}
            Err(_) => texts.push(text.to_owned()),
        }
    }
    texts
}
