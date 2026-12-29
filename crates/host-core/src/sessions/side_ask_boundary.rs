//! SideAsk snapshot admission uses durable Host turn ownership, never role-based
//! UI conversation grouping. The caller holds the Host RPC state lock throughout
//! admission, canonical read, and child persistence.

use std::collections::HashMap;

use anyhow::Result;
use rusqlite::params;

use crate::{
    db::Database,
    transcripts::{self, InflightRecord, MessageRecord},
};

struct Ownership {
    turn_id: Option<String>,
    status: Option<String>,
    ended_at: Option<i64>,
}

/// Exclusive canonical end of a fully completed turn, or no safe snapshot.
/// Keep database/filesystem reads separate from the pure boundary decision.
pub(super) fn completed_turn_end(
    db: &Database,
    session_id: &str,
    records: &[MessageRecord],
    selected: usize,
) -> Result<Option<usize>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT m.id, m.turn_id, t.status, t.ended_at
         FROM messages m LEFT JOIN turns t
           ON t.id = m.turn_id AND t.session_id = m.session_id
         WHERE m.session_id = ?1",
    )?;
    let ownership = stmt
        .query_map(params![session_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                Ownership {
                    turn_id: row.get(1)?,
                    status: row.get(2)?,
                    ended_at: row.get(3)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let inflight = transcripts::read_inflight(db.data_dir(), session_id)?;
    Ok(select_completed_turn_end(
        records,
        &ownership,
        selected,
        inflight.as_ref(),
    ))
}

fn select_completed_turn_end(
    records: &[MessageRecord],
    ownership: &HashMap<String, Ownership>,
    selected: usize,
    inflight: Option<&InflightRecord>,
) -> Option<usize> {
    // An unindexed canonical tail could still belong to the selected turn.
    // Do not silently shorten the snapshot when ownership is unavailable.
    if records
        .iter()
        .any(|record| !ownership.contains_key(&record.id))
    {
        return None;
    }
    let anchor = ownership.get(&records.get(selected)?.id)?;
    let turn = anchor.turn_id.as_deref()?;
    if anchor.status.as_deref() != Some("completed") || anchor.ended_at.is_none() {
        return None;
    }
    let belongs = |record: &MessageRecord| {
        ownership
            .get(&record.id)
            .and_then(|owner| owner.turn_id.as_deref())
            == Some(turn)
    };
    let start = records.iter().position(&belongs)?;
    let end = records.iter().rposition(&belongs)? + 1;
    // An incomplete index or interleaved ownership cannot certify a whole turn.
    if !records[start..end].iter().all(belongs)
        || ownership
            .values()
            .filter(|owner| owner.turn_id.as_deref() == Some(turn))
            .count()
            != end - start
    {
        return None;
    }
    // A late append can leave a streaming reservation even after turn completion.
    // Earlier running/unknown-owned rows must never leak into the prefix either.
    for record in &records[..end] {
        let owner = ownership.get(&record.id)?;
        if owner.turn_id.is_some()
            && (!matches!(
                owner.status.as_deref(),
                Some("completed" | "aborted" | "error")
            ) || owner.ended_at.is_none())
        {
            return None;
        }
        if record
            .meta
            .as_ref()
            .and_then(|meta| meta.get("status"))
            .and_then(|v| v.as_str())
            == Some("streaming")
        {
            return None;
        }
    }
    if let Some(inflight) = inflight {
        // Completed is not enough while a final reply is still draining through
        // the outbox. A later turn's checkpoint is irrelevant to this snapshot.
        let inflight_turn = inflight.turn_id.as_deref()?;
        if inflight_turn == turn
            || records[..end].iter().any(|record| {
                record.id == inflight.message.id
                    || ownership
                        .get(&record.id)
                        .and_then(|owner| owner.turn_id.as_deref())
                        == Some(inflight_turn)
            })
        {
            return None;
        }
    }
    Some(end)
}
