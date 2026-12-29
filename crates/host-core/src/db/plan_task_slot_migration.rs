use super::{create_migration_backup, params, Connection, Context, Path, Result};

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS plan_task_slots (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('plan','goal')),
    phase TEXT NOT NULL CHECK(phase IN ('planning','awaiting_approval','queued','running','interrupted')),
    version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
    proposal_id TEXT,
    execution_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    released_at INTEGER,
    release_reason TEXT CHECK(release_reason IN ('completed','cancelled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_task_slot_session
    ON plan_task_slots(session_id) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS plan_task_proposals (
    proposal_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES plan_task_slots(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_plan_task_proposals_task ON plan_task_proposals(task_id);

-- Capture committed transitions, including lazy expiry and startup recovery.
-- The RPC adapter drains this outbox only after a successful handshake.
CREATE TABLE IF NOT EXISTS plan_task_slot_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    phase TEXT NOT NULL,
    version INTEGER NOT NULL,
    proposal_id TEXT,
    execution_id TEXT,
    released INTEGER NOT NULL,
    payload_json TEXT
);
CREATE TRIGGER IF NOT EXISTS plan_task_slot_inserted AFTER INSERT ON plan_task_slots BEGIN
    INSERT INTO plan_task_slot_changes(task_id,session_id,kind,phase,version,proposal_id,execution_id,released)
    VALUES (NEW.id,NEW.session_id,NEW.kind,NEW.phase,NEW.version,NEW.proposal_id,NEW.execution_id,NEW.released_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS plan_task_slot_updated AFTER UPDATE ON plan_task_slots BEGIN
    INSERT INTO plan_task_slot_changes(task_id,session_id,kind,phase,version,proposal_id,execution_id,released)
    VALUES (NEW.id,NEW.session_id,NEW.kind,NEW.phase,NEW.version,NEW.proposal_id,NEW.execution_id,NEW.released_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS plan_task_slot_deleted AFTER DELETE ON plan_task_slots
WHEN OLD.released_at IS NULL BEGIN
    INSERT INTO plan_task_slot_changes(task_id,session_id,kind,phase,version,proposal_id,execution_id,released)
    VALUES (OLD.id,OLD.session_id,OLD.kind,OLD.phase,OLD.version+1,OLD.proposal_id,OLD.execution_id,1);
END;
"#;

/// Run before boot maintenance: only live checkpoints own a slot. In particular,
/// never select the latest terminal approval as a substitute for live ownership.
fn backfill(conn: &Connection) -> Result<()> {
    type LiveCheckpoint = (String, String, String, Option<String>, Option<String>);
    let sessions: Vec<(String, String)> = conn.prepare(
        "SELECT id,mode FROM sessions WHERE
         (mode IN ('plan','goal') OR EXISTS(SELECT 1 FROM plan_approvals p
          WHERE p.session_id=sessions.id AND (p.status='pending' OR p.execution_state IN ('queued','running'))))",
    )?.query_map([], |r| Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    for (session_id, mode) in sessions {
        let live: Vec<LiveCheckpoint> = conn
            .prepare(
                "SELECT request_id,kind,status,execution_state,execution_id FROM plan_approvals
             WHERE session_id=?1 AND (status='pending' OR execution_state IN ('queued','running'))",
            )?
            .query_map(params![session_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?
            .collect::<rusqlite::Result<_>>()?;
        if live.len() > 1
            || live.first().is_some_and(|(_, kind, status, state, _)| {
                (status == "pending" && ((mode != *kind && mode != "agent") || state.is_some()))
                    || (state.is_some() && (mode != "agent" || status != "approved"))
            })
        {
            anyhow::bail!("TASK_SLOT_BACKFILL_CONFLICT: session {session_id}");
        }
        let existing: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM plan_task_slots WHERE session_id=?1 AND released_at IS NULL)",
            params![session_id], |r|r.get(0))?;
        if existing {
            continue;
        }
        let (kind, phase, proposal_id, execution_id) =
            if let Some((id, kind, status, state, execution)) = live.into_iter().next() {
                (
                    kind,
                    if status == "pending" {
                        "awaiting_approval".to_string()
                    } else {
                        state.unwrap_or_default()
                    },
                    Some(id),
                    execution,
                )
            } else {
                (mode, "planning".to_string(), None, None)
            };
        let id = uuid::Uuid::new_v4().to_string();
        conn.execute("INSERT INTO plan_task_slots(id,session_id,kind,phase,proposal_id,execution_id,created_at,updated_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?7)", params![id,session_id,kind,phase,proposal_id,execution_id,super::now_ms()])?;
        if let Some(proposal) = proposal_id {
            conn.execute(
                "INSERT INTO plan_task_proposals(proposal_id,task_id) VALUES (?1,?2)",
                params![proposal, id],
            )?;
        }
    }
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 36 | 38) {
        return Ok(());
    }
    // Standalone expert builds stamped v38 without task slots. Like the team
    // previews, install the missing domain once without changing their stamp.
    if version != 36
        && conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='plan_task_slots')",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(());
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    backfill(&tx)
        .with_context(|| format!("backfill task slots; backup {} remains", backup.display()))?;
    if version == 36 {
        tx.pragma_update(None, "user_version", 37)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests;
