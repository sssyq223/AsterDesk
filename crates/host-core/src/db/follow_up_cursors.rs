//! DB-owned idle eligibility only: reading due work never consumes owner input.
use super::{anyhow, Connection, Context, OptionalExtension, Path, Result, Serialize};
use anyhow::ensure;
use rusqlite::{params, TransactionBehavior};

pub const IDLE_MS: i64 = 600_000;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS assistant_follow_up_cursors (
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    authorization_revision INTEGER NOT NULL CHECK(authorization_revision >= 0),
    revision INTEGER NOT NULL CHECK(revision >= 0),
    last_processed_seq INTEGER NOT NULL CHECK(last_processed_seq >= 0),
    pending_until_seq INTEGER NOT NULL CHECK(pending_until_seq >= last_processed_seq),
    last_user_message_at INTEGER CHECK(last_user_message_at >= 0),
    next_run_at INTEGER CHECK(next_run_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_follow_up_cursors_due
    ON assistant_follow_up_cursors(next_run_at,session_id)
    WHERE next_run_at IS NOT NULL AND pending_until_seq > last_processed_seq;
-- History UPDATEs moving messages between sessions revoke both authorizations.
CREATE TRIGGER IF NOT EXISTS follow_up_cursor_authorization_changed
AFTER UPDATE ON assistant_follow_up_authorizations
WHEN OLD.session_id != NEW.session_id OR OLD.enabled != NEW.enabled
  OR OLD.revision != NEW.revision OR OLD.enabled_after_seq != NEW.enabled_after_seq
BEGIN
    DELETE FROM assistant_follow_up_cursors WHERE session_id IN (OLD.session_id,NEW.session_id);
END;
CREATE TRIGGER IF NOT EXISTS follow_up_cursor_authorization_deleted
AFTER DELETE ON assistant_follow_up_authorizations BEGIN
    DELETE FROM assistant_follow_up_cursors WHERE session_id=OLD.session_id;
END;";

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if !matches!(version, 29 | 30 | 44) {
        return Ok(());
    }
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_follow_up_cursors' AND type='table')",
        [], |row| row.get(0),
    )?;
    if exists && version != 44 {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)
        .with_context(|| format!("add follow-up cursors; backup {} remains", backup.display()))?;
    if version == 44 {
        tx.pragma_update(None, "user_version", 45)?;
    }
    tx.commit()?;
    Ok(())
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub authorization_revision: i64,
    pub revision: i64,
    pub last_processed_seq: i64,
    pub pending_until_seq: i64,
    pub last_user_message_at: Option<i64>,
    pub next_run_at: Option<i64>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DueCursor {
    pub session_id: String,
    #[serde(flatten)]
    pub cursor: Cursor,
}

fn read_cursor(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<Cursor> {
    Ok(Cursor {
        authorization_revision: row.get(offset)?,
        revision: row.get(offset + 1)?,
        last_processed_seq: row.get(offset + 2)?,
        pending_until_seq: row.get(offset + 3)?,
        last_user_message_at: row.get(offset + 4)?,
        next_run_at: row.get(offset + 5)?,
    })
}

/// A consent epoch is mandatory; a cursor revision is not an authorization token.
pub fn get(conn: &Connection, session_id: &str, authorization_revision: i64) -> Result<Cursor> {
    ensure!(
        authorization_revision >= 0,
        "Invalid follow-up authorization revision"
    );
    conn.query_row(
        "SELECT c.authorization_revision,c.revision,c.last_processed_seq,c.pending_until_seq,
                c.last_user_message_at,c.next_run_at
         FROM assistant_follow_up_cursors c
         JOIN assistant_follow_up_authorizations a ON a.session_id=c.session_id
         JOIN available_sessions s ON s.id=c.session_id
         WHERE c.session_id=?1 AND a.enabled=1 AND a.revision=?2
           AND c.authorization_revision=a.revision AND s.deleted_at IS NULL
           AND NOT EXISTS(SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)",
        params![session_id, authorization_revision],
        |row| read_cursor(row, 0),
    )
    .optional()?
    .ok_or_else(|| anyhow!("Follow-up cursor unavailable or authorization revision conflict"))
}

/// Called by authorization::set in the same transaction. Never enroll history.
pub(super) fn sync_authorization(conn: &Connection, session_id: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO assistant_follow_up_cursors
             (session_id,authorization_revision,revision,last_processed_seq,pending_until_seq)
         SELECT a.session_id,a.revision,0,a.enabled_after_seq,a.enabled_after_seq
         FROM assistant_follow_up_authorizations a JOIN available_sessions s ON s.id=a.session_id
         WHERE a.session_id=?1 AND a.enabled=1 AND s.deleted_at IS NULL
           AND NOT EXISTS(SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)
         ON CONFLICT(session_id) DO NOTHING",
        [session_id],
    )?;
    Ok(())
}

// Structural receipt checks precede pagination. Digest verification remains the
// transcript reader's responsibility; generic messages never qualify.
const VALID_RECEIPTS: &str = "
    FROM owner_inputs i
    JOIN messages m ON m.id=i.message_id AND m.session_id=i.session_id
      AND m.turn_id=i.turn_id AND m.role='user'
    JOIN turns t ON t.id=i.turn_id AND t.session_id=i.session_id
    WHERE i.session_id=?1 AND i.seq>?2 AND i.owner_origin IN ('desktop-owner','remote-owner')
      AND i.byte_offset>=0 AND i.byte_length>0 AND length(i.content_digest)>0";

fn refresh(conn: &Connection, session_id: &str, current: Cursor) -> Result<()> {
    let (seq, time, minimum): (Option<i64>, Option<i64>, Option<i64>) = conn.query_row(
        &format!("SELECT MAX(i.seq),MAX(i.created_at),MIN(i.created_at) {VALID_RECEIPTS}"),
        params![session_id, current.last_processed_seq],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    ensure!(
        minimum.is_none_or(|time| time >= 0),
        "Invalid owner input receipt timestamp"
    );
    let mut next = current.clone();
    next.pending_until_seq = seq.unwrap_or(current.last_processed_seq);
    next.last_user_message_at = time;
    next.next_run_at = time
        .map(|time| {
            time.checked_add(IDLE_MS)
                .ok_or_else(|| anyhow!("Follow-up idle deadline overflow"))
        })
        .transpose()?;
    if next == current {
        return Ok(());
    }
    next.revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| anyhow!("Follow-up cursor revision overflow"))?;
    let changed = conn.execute(
        "UPDATE assistant_follow_up_cursors
         SET revision=?4,pending_until_seq=?5,last_user_message_at=?6,next_run_at=?7
         WHERE session_id=?1 AND authorization_revision=?2 AND revision=?3",
        params![
            session_id,
            current.authorization_revision,
            current.revision,
            next.revision,
            next.pending_until_seq,
            next.last_user_message_at,
            next.next_run_at
        ],
    )?;
    ensure!(changed == 1, "Follow-up cursor revision conflict");
    Ok(())
}

/// Run inside the append/receipt-retirement transaction; never starts a nested
/// transaction. Receipt retirement can shrink pending state, never processed state.
pub fn register_input(conn: &Connection, session_id: &str) -> Result<()> {
    let epoch: Option<i64> = conn
        .query_row(
            "SELECT a.revision FROM assistant_follow_up_authorizations a
         JOIN available_sessions s ON s.id=a.session_id
         WHERE a.session_id=?1 AND a.enabled=1 AND s.deleted_at IS NULL
           AND NOT EXISTS(SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(epoch) = epoch else {
        return Ok(());
    };
    sync_authorization(conn, session_id)?;
    refresh(conn, session_id, get(conn, session_id, epoch)?)
}

/// Bounded, deterministic and read-only. Filter stale receipts BEFORE LIMIT so
/// high watermarks without receipts cannot starve valid sessions. Not a checkpoint.
pub fn due(conn: &Connection, now_ms: i64, limit: i64) -> Result<Vec<DueCursor>> {
    ensure!(now_ms >= 0, "Invalid follow-up clock");
    ensure!(
        (1..=200).contains(&limit),
        "Follow-up due limit must be between 1 and 200"
    );
    let sql = format!(
        "SELECT c.session_id,c.authorization_revision,c.revision,c.last_processed_seq,
                c.pending_until_seq,c.last_user_message_at,c.next_run_at
         FROM assistant_follow_up_cursors c
         JOIN assistant_follow_up_authorizations a ON a.session_id=c.session_id
         JOIN available_sessions s ON s.id=c.session_id
         WHERE a.enabled=1 AND a.revision=c.authorization_revision AND s.deleted_at IS NULL
           AND NOT EXISTS(SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)
           AND c.pending_until_seq>c.last_processed_seq AND c.next_run_at<=?1
           AND EXISTS(SELECT 1 {} AND i.seq<=c.pending_until_seq AND i.created_at>=0)
         ORDER BY c.next_run_at,c.session_id LIMIT ?2",
        VALID_RECEIPTS.replace(
            "i.session_id=?1 AND i.seq>?2",
            "i.session_id=c.session_id AND i.seq>c.last_processed_seq"
        )
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params![now_ms, limit], |row| {
        Ok(DueCursor {
            session_id: row.get(0)?,
            cursor: read_cursor(row, 1)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Recover missed registrations under one writer lock after available_sessions
/// installation. Existing receipt aggregates preserve deadlines and processed seq.
pub fn reconcile(conn: &mut Connection) -> Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute(
        "DELETE FROM assistant_follow_up_cursors AS c WHERE NOT EXISTS (
            SELECT 1 FROM assistant_follow_up_authorizations a
            JOIN available_sessions s ON s.id=a.session_id
            WHERE a.session_id=c.session_id AND a.enabled=1 AND a.revision=c.authorization_revision
              AND s.deleted_at IS NULL AND NOT EXISTS(
                  SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id))",
        [],
    )?;
    let sessions: Vec<(String, i64)> = tx
        .prepare(
            "SELECT a.session_id,a.revision FROM assistant_follow_up_authorizations a
         JOIN available_sessions s ON s.id=a.session_id WHERE a.enabled=1 AND s.deleted_at IS NULL
         AND NOT EXISTS(SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, epoch) in sessions {
        sync_authorization(&tx, &id)?;
        refresh(&tx, &id, get(&tx, &id, epoch)?)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{follow_up_authorizations as auth, Database, SCHEMA_VERSION};

    fn session(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?1,'keep',1,1)",
            [id],
        )
        .unwrap();
    }

    // Fixture at the trusted receipt boundary, never message-role inference.
    fn receipt(conn: &Connection, session: &str, id: &str, message_seq: i64, time: i64) -> i64 {
        conn.execute(
            "INSERT INTO turns(id,session_id,status,started_at) VALUES(?1,?2,'completed',1)",
            params![id, session],
        )
        .unwrap();
        conn.execute("INSERT INTO messages(id,session_id,seq,turn_id,role,created_at) VALUES(?1,?2,?3,?1,'user',999999999)", params![id,session,message_seq]).unwrap();
        conn.execute("INSERT INTO owner_inputs(message_id,session_id,turn_id,owner_origin,created_at,content_digest,byte_offset,byte_length) VALUES(?1,?2,?1,'desktop-owner',?3,'fixture',0,1)", params![id,session,time]).unwrap();
        conn.last_insert_rowid()
    }

    fn count(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT count(*) FROM assistant_follow_up_cursors",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    #[test]
    fn watermark_idle_boundary_and_duplicates_do_not_consume_or_postpone() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        session(db.conn(), "s");
        register_input(db.conn(), "s").unwrap();
        assert_eq!(count(db.conn()), 0);
        let old = receipt(db.conn(), "s", "old", 10000, 100);
        auth::set(db.conn(), "s", 0, true).unwrap();
        let initial = get(db.conn(), "s", 1).unwrap();
        assert_eq!(initial.last_processed_seq, old);
        assert_eq!(initial.pending_until_seq, old);
        assert_eq!(initial.next_run_at, None);
        db.conn().execute("INSERT INTO messages(id,session_id,seq,role,created_at) VALUES('generic','s',20000,'user',999999999)", []).unwrap();
        register_input(db.conn(), "s").unwrap();
        assert_eq!(get(db.conn(), "s", 1).unwrap(), initial);
        let seq = receipt(db.conn(), "s", "new", 30000, 200);
        register_input(db.conn(), "s").unwrap();
        let pending = get(db.conn(), "s", 1).unwrap();
        assert_eq!(pending.revision, 1);
        assert_eq!(pending.last_processed_seq, old);
        assert_eq!(pending.pending_until_seq, seq);
        assert_eq!(pending.last_user_message_at, Some(200));
        assert_eq!(pending.next_run_at, Some(200 + IDLE_MS));
        let changes: i64 = db
            .conn()
            .query_row("SELECT total_changes()", [], |r| r.get(0))
            .unwrap();
        register_input(db.conn(), "s").unwrap();
        assert_eq!(
            db.conn()
                .query_row("SELECT total_changes()", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            changes
        );
        assert_eq!(get(db.conn(), "s", 1).unwrap(), pending);
        assert!(due(db.conn(), 199 + IDLE_MS, 1).unwrap().is_empty());
        let page = due(db.conn(), 200 + IDLE_MS, 1).unwrap();
        assert_eq!(page[0].session_id, "s");
        assert_eq!(page[0].cursor, pending);
        assert_eq!(get(db.conn(), "s", 1).unwrap(), pending);
        let json = serde_json::to_value(&page[0]).unwrap();
        assert_eq!(json["lastProcessedSeq"], old);
        assert_eq!(json["authorizationRevision"], 1);
        assert!(json.get("cursor").is_none());
    }

    #[test]
    fn aggregation_uses_max_receipt_time_not_latest_sequence_or_client_clock() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        session(db.conn(), "s");
        auth::set(db.conn(), "s", 0, true).unwrap();
        receipt(db.conn(), "s", "a", 100, 400);
        let seq = receipt(db.conn(), "s", "b", 200, 200);
        register_input(db.conn(), "s").unwrap();
        let cursor = get(db.conn(), "s", 1).unwrap();
        assert_eq!(cursor.pending_until_seq, seq);
        assert_eq!(cursor.next_run_at, Some(400 + IDLE_MS));
        receipt(db.conn(), "s", "c", 300, 100);
        register_input(db.conn(), "s").unwrap();
        assert_eq!(
            get(db.conn(), "s", 1).unwrap().next_run_at,
            cursor.next_run_at
        );
        assert_eq!(auth::get(db.conn(), "s").unwrap().revision, 1);
        db.conn()
            .execute("DELETE FROM owner_inputs WHERE message_id='a'", [])
            .unwrap();
        register_input(db.conn(), "s").unwrap();
        let reduced = get(db.conn(), "s", 1).unwrap();
        assert_eq!(reduced.last_user_message_at, Some(200));
        assert_eq!(reduced.next_run_at, Some(200 + IDLE_MS));
        assert_eq!(reduced.last_processed_seq, 0);
    }

    #[test]
    fn reopen_recovers_lost_registration_and_reconcile_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        let db = Database::open(&path).unwrap();
        session(db.conn(), "s");
        auth::set(db.conn(), "s", 0, true).unwrap();
        let seq = receipt(db.conn(), "s", "lost", 99, 300);
        drop(db);
        let mut db = Database::open(&path).unwrap();
        let cursor = get(db.conn(), "s", 1).unwrap();
        assert_eq!(cursor.pending_until_seq, seq);
        assert_eq!(cursor.last_processed_seq, 0);
        assert_eq!(cursor.next_run_at, Some(300 + IDLE_MS));
        reconcile(&mut db.conn).unwrap();
        assert_eq!(get(db.conn(), "s", 1).unwrap(), cursor);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get(db.conn(), "s", 1).unwrap(), cursor);
    }

    #[test]
    fn revoke_reenable_fences_epochs_and_resets_to_current_receipt_watermark() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        session(db.conn(), "s");
        auth::set(db.conn(), "s", 0, true).unwrap();
        receipt(db.conn(), "s", "enabled", 1, 10);
        register_input(db.conn(), "s").unwrap();
        let snapshot = get(db.conn(), "s", 1).unwrap();
        assert_eq!(snapshot.revision, 1);
        let other = Connection::open(dir.path().join("db.sqlite")).unwrap();
        // SQL revocation needs no connection-local view and immediately retires state.
        other.execute("UPDATE assistant_follow_up_authorizations SET enabled=0,revision=revision+1 WHERE session_id='s'", []).unwrap();
        assert_eq!(count(db.conn()), 0);
        assert!(get(db.conn(), "s", 1).is_err());
        assert!(auth::set(db.conn(), "s", 1, true).is_err());
        let seq = receipt(db.conn(), "s", "disabled", 2, 20);
        auth::set(db.conn(), "s", 2, true).unwrap();
        let reset = get(db.conn(), "s", 3).unwrap();
        assert_eq!(reset.revision, 0);
        assert_eq!(reset.last_processed_seq, seq);
        assert_eq!(reset.pending_until_seq, seq);
        assert_eq!(reset.next_run_at, None);
        assert!(get(db.conn(), "s", snapshot.authorization_revision).is_err());
        assert!(due(db.conn(), i64::MAX, 200).unwrap().is_empty());
        db.conn()
            .execute(
                "DELETE FROM assistant_follow_up_authorizations WHERE session_id='s'",
                [],
            )
            .unwrap();
        assert_eq!(count(db.conn()), 0);
    }

    #[test]
    fn history_move_delete_and_rollback_retire_both_cursors_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        for id in ["a", "b"] {
            session(db.conn(), id);
            auth::set(db.conn(), id, 0, true).unwrap();
        }
        receipt(db.conn(), "a", "m", 1, 10);
        register_input(db.conn(), "a").unwrap();
        let before = get(db.conn(), "a", 1).unwrap();
        let tx = db.conn().unchecked_transaction().unwrap();
        tx.execute("UPDATE messages SET session_id='b' WHERE id='m'", [])
            .unwrap();
        assert_eq!(count(&tx), 0);
        tx.rollback().unwrap();
        assert_eq!(get(db.conn(), "a", 1).unwrap(), before);
        assert_eq!(count(db.conn()), 2);
        db.conn()
            .execute("UPDATE messages SET session_id='b' WHERE id='m'", [])
            .unwrap();
        assert_eq!(count(db.conn()), 0);
        auth::set(db.conn(), "b", 2, true).unwrap();
        db.conn()
            .execute("DELETE FROM messages WHERE id='m'", [])
            .unwrap();
        assert_eq!(count(db.conn()), 0);
    }

    #[test]
    fn append_registration_rollback_and_bad_timestamps_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        session(db.conn(), "s");
        auth::set(db.conn(), "s", 0, true).unwrap();
        let initial = get(db.conn(), "s", 1).unwrap();
        for time in [10, -1, i64::MAX] {
            let tx = db.conn().unchecked_transaction().unwrap();
            receipt(&tx, "s", "m", 1, time);
            assert_eq!(register_input(&tx, "s").is_ok(), time == 10);
            tx.rollback().unwrap();
            assert_eq!(get(db.conn(), "s", 1).unwrap(), initial);
        }
        assert!(due(db.conn(), -1, 1).is_err());
        assert!(get(db.conn(), "s", -1).is_err());
        for limit in [0, 201] {
            assert!(due(db.conn(), 0, limit).is_err());
        }
        db.conn()
            .execute(
                "UPDATE assistant_follow_up_cursors SET revision=?1",
                [i64::MAX],
            )
            .unwrap();
        let tx = db.conn().unchecked_transaction().unwrap();
        receipt(&tx, "s", "overflow", 1, 1);
        assert!(register_input(&tx, "s").is_err());
        tx.rollback().unwrap();
    }

    #[test]
    fn visibility_workers_and_session_cascade_are_respected() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        for id in ["owner", "worker", "hidden"] {
            session(db.conn(), id);
            auth::set(db.conn(), id, 0, true).unwrap();
            receipt(db.conn(), id, id, 1, 1);
            register_input(db.conn(), id).unwrap();
        }
        db.conn().execute("INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at) VALUES('worker','owner','test',1)", []).unwrap();
        db.conn().execute_batch("DROP VIEW temp.available_sessions; CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions WHERE id!='hidden'").unwrap();
        for id in ["worker", "hidden"] {
            assert!(get(db.conn(), id, 1).is_err());
            register_input(db.conn(), id).unwrap();
        }
        assert_eq!(due(db.conn(), IDLE_MS + 1, 200).unwrap().len(), 1);
        reconcile(&mut db.conn).unwrap();
        assert_eq!(count(db.conn()), 1);
        db.conn()
            .execute("DELETE FROM sessions WHERE id='owner'", [])
            .unwrap();
        assert_eq!(count(db.conn()), 0);
    }

    #[test]
    fn stale_receipts_do_not_starve_due_page_and_retirement_clears_pending() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        for id in ["a", "b", "c", "d"] {
            session(db.conn(), id);
            auth::set(db.conn(), id, 0, true).unwrap();
            receipt(db.conn(), id, id, 1, 1);
            register_input(db.conn(), id).unwrap();
        }
        db.conn()
            .execute("DELETE FROM owner_inputs WHERE session_id='a'", [])
            .unwrap();
        db.conn()
            .execute(
                "UPDATE owner_inputs SET content_digest='' WHERE session_id='b'",
                [],
            )
            .unwrap();
        let page = due(db.conn(), IDLE_MS + 1, 1).unwrap();
        assert_eq!(page[0].session_id, "c");
        assert_eq!(due(db.conn(), IDLE_MS + 1, 2).unwrap()[1].session_id, "d");
        register_input(db.conn(), "a").unwrap();
        reconcile(&mut db.conn).unwrap();
        for id in ["a", "b"] {
            let cursor = get(db.conn(), id, 1).unwrap();
            assert_eq!(cursor.last_processed_seq, 0);
            assert_eq!(cursor.pending_until_seq, 0);
            assert_eq!(cursor.last_user_message_at, None);
            assert_eq!(cursor.next_run_at, None);
        }
        let cursor = get(db.conn(), "c", 1).unwrap();
        reconcile(&mut db.conn).unwrap();
        assert_eq!(get(db.conn(), "c", 1).unwrap(), cursor);
    }

    #[test]
    fn fresh_and_v44_migration_preserve_consent_watermark_and_verified_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        let db = Database::open(&path).unwrap();
        assert_eq!(SCHEMA_VERSION, 46);
        assert_eq!(count(db.conn()), 0);
        session(db.conn(), "s");
        receipt(db.conn(), "s", "old", 1, 1);
        auth::set(db.conn(), "s", 0, true).unwrap();
        let pending = receipt(db.conn(), "s", "pending", 2, 2);
        db.conn().execute_batch("DROP TABLE assistant_follow_up_cursors; DROP TRIGGER follow_up_cursor_authorization_changed; DROP TRIGGER follow_up_cursor_authorization_deleted; PRAGMA user_version=44;").unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        let cursor = get(db.conn(), "s", 1).unwrap();
        assert_eq!(cursor.last_processed_seq, 1);
        assert_eq!(cursor.pending_until_seq, pending);
        assert_eq!(cursor.next_run_at, Some(2 + IDLE_MS));
        let backup = crate::db::migration_backup_path(&path, 44);
        crate::db::migrations::verify_migration_backup(&backup, 44).unwrap();
        let bytes = std::fs::read(&backup).unwrap();
        let old = Connection::open(&backup).unwrap();
        assert!(!old.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_follow_up_cursors')", [], |row| row.get::<_, bool>(0)).unwrap());
        assert_eq!(
            old.query_row("SELECT count(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(old);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get(db.conn(), "s", 1).unwrap(), cursor);
        assert_eq!(std::fs::read(backup).unwrap(), bytes);
    }

    #[test]
    fn migration29_and30_add_cursors_without_forcing_native_version() {
        for version in [29, 30] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("db.sqlite");
            let db = Database::open(&path).unwrap();
            db.conn().execute_batch(&format!("DROP TABLE assistant_follow_up_cursors; DROP TRIGGER follow_up_cursor_authorization_changed; DROP TRIGGER follow_up_cursor_authorization_deleted; PRAGMA user_version={version};")).unwrap();
            migrate(db.conn(), &path).unwrap();
            assert_eq!(count(db.conn()), 0);
            assert_eq!(
                db.conn()
                    .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                version
            );
            crate::db::migrations::verify_migration_backup(
                &crate::db::migration_backup_path(&path, version),
                version,
            )
            .unwrap();
            migrate(db.conn(), &path).unwrap();
        }
    }

    #[test]
    fn reconcile_failure_rolls_back_all_recovery_changes() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        for (id, time) in [("a", 10), ("b", i64::MAX)] {
            session(db.conn(), id);
            auth::set(db.conn(), id, 0, true).unwrap();
            receipt(db.conn(), id, id, 1, time);
        }
        assert!(reconcile(&mut db.conn).is_err());
        for id in ["a", "b"] {
            let cursor = get(db.conn(), id, 1).unwrap();
            assert_eq!(cursor.revision, 0);
            assert_eq!(cursor.pending_until_seq, 0);
        }
    }
}
