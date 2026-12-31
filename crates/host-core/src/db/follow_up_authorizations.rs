//! Session-scoped consent for future owner-input follow-ups, independent of reminders.
use super::{anyhow, Connection, Context, OptionalExtension, Path, Result, Serialize};
use anyhow::ensure;
use rusqlite::{params, Transaction, TransactionBehavior};

pub(super) const SCHEMA: &str = "
CREATE TABLE assistant_follow_up_authorizations (
    session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    revision INTEGER NOT NULL CHECK(revision >= 0),
    enabled_after_seq INTEGER NOT NULL CHECK(enabled_after_seq >= 0)
);
CREATE TRIGGER assistant_follow_up_authorization_before_delete
BEFORE DELETE ON messages BEGIN
    UPDATE assistant_follow_up_authorizations
    SET enabled=0, revision=revision+1
    WHERE session_id=OLD.session_id AND enabled=1;
END;
CREATE TRIGGER assistant_follow_up_authorization_before_update
BEFORE UPDATE ON messages BEGIN
    UPDATE assistant_follow_up_authorizations
    SET enabled=0, revision=revision+1
    WHERE session_id IN (OLD.session_id,NEW.session_id) AND enabled=1;
END;";

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if !matches!(version, 29 | 30 | 43) {
        return Ok(());
    }
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema
         WHERE name='assistant_follow_up_authorizations' AND type='table')",
        [],
        |row| row.get(0),
    )?;
    if exists && version != 43 {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    if !exists {
        tx.execute_batch(SCHEMA).with_context(|| {
            format!(
                "add follow-up authorizations; backup {} remains",
                backup.display()
            )
        })?;
    }
    if version == 43 {
        tx.pragma_update(None, "user_version", 44)?;
    }
    tx.commit()?;
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Authorization {
    pub enabled: bool,
    pub revision: i64,
    pub enabled_after_seq: i64,
}

/// Missing consent stays implicit; unavailable sessions never expose a snapshot.
pub fn get(conn: &Connection, session_id: &str) -> Result<Authorization> {
    conn.query_row(
        "SELECT COALESCE(a.enabled,0), COALESCE(a.revision,0), COALESCE(a.enabled_after_seq,0)
         FROM available_sessions s
         LEFT JOIN assistant_follow_up_authorizations a ON a.session_id=s.id
         WHERE s.id=?1 AND s.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM session_collaboration_links l WHERE l.session_id=s.id)",
        [session_id],
        |row| {
            Ok(Authorization {
                enabled: row.get(0)?,
                revision: row.get(1)?,
                enabled_after_seq: row.get(2)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| anyhow!("NOT_FOUND: session not found"))
}

/// Serialize consent changes and provenance-watermark capture under the writer lock.
pub fn set(
    conn: &Connection,
    session_id: &str,
    expected_revision: i64,
    enabled: bool,
) -> Result<Authorization> {
    ensure!(
        expected_revision >= 0,
        "Follow-up authorization revision must not be negative"
    );
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let current = get(&tx, session_id)?;
    ensure!(
        current.revision == expected_revision,
        "Follow-up authorization revision conflict"
    );
    if current.enabled == enabled {
        tx.commit()?;
        return Ok(current);
    }
    let revision = current
        .revision
        .checked_add(1)
        .ok_or_else(|| anyhow!("Follow-up authorization revision overflow"))?;
    let enabled_after_seq = if enabled {
        tx.query_row(
            "SELECT COALESCE(MAX(seq),0) FROM owner_inputs WHERE session_id=?1",
            [session_id],
            |row| row.get(0),
        )?
    } else {
        current.enabled_after_seq
    };
    tx.execute(
        "INSERT INTO assistant_follow_up_authorizations
             (session_id,enabled,revision,enabled_after_seq) VALUES(?1,?2,?3,?4)
         ON CONFLICT(session_id) DO UPDATE SET
             enabled=excluded.enabled, revision=excluded.revision,
             enabled_after_seq=excluded.enabled_after_seq",
        params![session_id, enabled, revision, enabled_after_seq],
    )?;
    super::follow_up_cursors::sync_authorization(&tx, session_id)?;
    tx.commit()?;
    Ok(Authorization {
        enabled,
        revision,
        enabled_after_seq,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, SCHEMA_VERSION};

    fn session(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?1,'keep',1,1)",
            [id],
        )
        .unwrap();
    }

    fn message(conn: &Connection, session_id: &str, id: &str, seq: i64, role: &str) {
        conn.execute(
            "INSERT INTO messages(id,session_id,seq,role,text,created_at)
             VALUES(?1,?2,?3,?4,'retained message',1)",
            params![id, session_id, seq, role],
        )
        .unwrap();
    }

    // Fixture enrollment represents an already attested host-origin owner input.
    fn owner_input(conn: &Connection, session_id: &str, id: &str, message_seq: i64) -> i64 {
        message(conn, session_id, id, message_seq, "user");
        conn.execute(
            "INSERT INTO turns(id,session_id,status,started_at) VALUES(?1,?2,'completed',1)",
            params![id, session_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO owner_inputs(message_id,session_id,turn_id,owner_origin,created_at,content_digest,byte_offset,byte_length)
             VALUES(?1,?2,?1,'desktop-owner',1,'fixture-digest',0,1)",
            params![id, session_id],
        ).unwrap();
        conn.last_insert_rowid()
    }

    fn count(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT count(*) FROM assistant_follow_up_authorizations",
            [],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn changes(conn: &Connection) -> i64 {
        conn.query_row("SELECT total_changes()", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn collaboration_worker_cannot_read_or_enable_follow_up_authorization() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        session(db.conn(), "owner");
        session(db.conn(), "worker");
        db.conn().execute("INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at) VALUES('worker','owner','test',1)", []).unwrap();
        assert!(get(db.conn(), "worker").is_err());
        assert!(set(db.conn(), "worker", 0, true).is_err());
        assert_eq!(get(db.conn(), "owner").unwrap(), disabled());
    }

    fn disabled() -> Authorization {
        Authorization {
            enabled: false,
            revision: 0,
            enabled_after_seq: 0,
        }
    }

    #[test]
    fn default_and_initial_disable_do_not_write_a_row() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        let before = changes(db.conn());
        assert_eq!(get(db.conn(), "s").unwrap(), disabled());
        assert_eq!(set(db.conn(), "s", 0, false).unwrap(), disabled());
        assert_eq!(count(db.conn()), 0);
        assert_eq!(changes(db.conn()), before);
        assert_eq!(
            serde_json::to_value(disabled()).unwrap(),
            serde_json::json!({"enabled": false, "revision": 0, "enabledAfterSeq": 0})
        );
    }

    #[test]
    fn watermark_uses_session_provenance_cursor_not_generic_message_sequences() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        session(db.conn(), "other");
        let old_seq = owner_input(db.conn(), "s", "old-owner", 7);
        for n in 100..164 {
            message(db.conn(), "s", &format!("generic-{n}"), n, "user");
        }
        let other_seq = owner_input(db.conn(), "other", "unrelated", 10000);
        assert!(other_seq > old_seq);
        let enabled = set(db.conn(), "s", 0, true).unwrap();
        assert_eq!(
            enabled,
            Authorization {
                enabled: true,
                revision: 1,
                enabled_after_seq: old_seq,
            }
        );
        let future_seq = owner_input(db.conn(), "s", "new-owner", 20000);
        assert!(future_seq > enabled.enabled_after_seq);
        let eligible: Vec<String> = db
            .conn()
            .prepare(
                "SELECT message_id FROM owner_inputs WHERE session_id=?1 AND seq>?2 ORDER BY seq",
            )
            .unwrap()
            .query_map(params!["s", enabled.enabled_after_seq], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(eligible, vec!["new-owner"]);
        assert_eq!(get(db.conn(), "other").unwrap(), disabled());
        assert_eq!(
            db.conn()
                .query_row("SELECT count(*) FROM messages", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            67
        );
    }

    #[test]
    fn correct_revision_same_state_is_unchanged_without_advancing_watermark() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        let enabled = set(db.conn(), "s", 0, true).unwrap();
        owner_input(db.conn(), "s", "after-enable", 100);
        let before = changes(db.conn());
        assert_eq!(set(db.conn(), "s", 1, true).unwrap(), enabled);
        assert_eq!(changes(db.conn()), before);
        let revoked = set(db.conn(), "s", 1, false).unwrap();
        let before = changes(db.conn());
        assert_eq!(set(db.conn(), "s", 2, false).unwrap(), revoked);
        assert_eq!(changes(db.conn()), before);
    }

    #[test]
    fn stale_and_negative_revisions_cannot_change_consent() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        assert_eq!(
            set(db.conn(), "s", 1, false).unwrap_err().to_string(),
            "Follow-up authorization revision conflict"
        );
        assert!(set(db.conn(), "s", -1, true).is_err());
        assert_eq!(count(db.conn()), 0);
        let enabled = set(db.conn(), "s", 0, true).unwrap();
        for requested in [true, false] {
            assert_eq!(
                set(db.conn(), "s", 0, requested).unwrap_err().to_string(),
                "Follow-up authorization revision conflict"
            );
        }
        assert!(set(db.conn(), "s", -1, false).is_err());
        assert_eq!(get(db.conn(), "s").unwrap(), enabled);
    }

    #[test]
    fn revoke_and_reenable_skip_owner_inputs_from_the_disabled_period() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        owner_input(db.conn(), "s", "before", 100);
        set(db.conn(), "s", 0, true).unwrap();
        owner_input(db.conn(), "s", "while-enabled", 200);
        assert_eq!(
            set(db.conn(), "s", 1, false).unwrap(),
            Authorization {
                enabled: false,
                revision: 2,
                enabled_after_seq: 1
            }
        );
        owner_input(db.conn(), "s", "while-disabled", 300);
        assert_eq!(
            set(db.conn(), "s", 2, true).unwrap(),
            Authorization {
                enabled: true,
                revision: 3,
                enabled_after_seq: 3
            }
        );
        assert_eq!(
            db.conn()
                .query_row("SELECT count(*) FROM messages", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            3
        );
    }

    #[test]
    fn consent_survives_restart_and_other_connections_observe_cas() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.db");
        let db = Database::open(&path).unwrap();
        session(db.conn(), "s");
        owner_input(db.conn(), "s", "before", 400);
        let enabled = set(db.conn(), "s", 0, true).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get(db.conn(), "s").unwrap(), enabled);
        let other = Database::open(&path).unwrap();
        let revoked = set(other.conn(), "s", 1, false).unwrap();
        assert_eq!(
            set(db.conn(), "s", 1, true).unwrap_err().to_string(),
            "Follow-up authorization revision conflict"
        );
        assert_eq!(get(db.conn(), "s").unwrap(), revoked);
        drop(other);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get(db.conn(), "s").unwrap(), revoked);
    }

    #[test]
    fn unavailable_sessions_are_rejected_and_deletion_restores_implicit_default() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        assert!(get(db.conn(), "missing").is_err());
        assert!(set(db.conn(), "missing", 0, false).is_err());
        assert!(set(db.conn(), "missing", 0, true).is_err());
        session(db.conn(), "s");
        set(db.conn(), "s", 0, true).unwrap();
        db.conn()
            .execute("UPDATE sessions SET deleted_at=1 WHERE id='s'", [])
            .unwrap();
        assert!(get(db.conn(), "s").is_err());
        assert!(set(db.conn(), "s", 1, false).is_err());
        assert_eq!(count(db.conn()), 1);
        db.conn()
            .execute("DELETE FROM sessions WHERE id='s'", [])
            .unwrap();
        assert_eq!(count(db.conn()), 0);
        assert!(get(db.conn(), "s").is_err());
        session(db.conn(), "s");
        assert_eq!(get(db.conn(), "s").unwrap(), disabled());
    }

    #[test]
    fn available_sessions_filter_is_respected_for_reads_and_writes() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "hidden");
        set(db.conn(), "hidden", 0, true).unwrap();
        db.conn().execute_batch(
            "DROP VIEW temp.available_sessions;
             CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions WHERE id!='hidden';",
        ).unwrap();
        let before = changes(db.conn());
        assert!(get(db.conn(), "hidden").is_err());
        assert!(set(db.conn(), "hidden", 1, false).is_err());
        assert_eq!(changes(db.conn()), before);
        assert_eq!(count(db.conn()), 1);
    }

    #[test]
    fn migration43_preserves_messages_and_a_verified_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.db");
        let db = Database::open(&path).unwrap();
        session(db.conn(), "legacy");
        message(db.conn(), "legacy", "old", 9, "user");
        db.conn()
            .execute_batch(
                "DROP TRIGGER assistant_follow_up_authorization_before_delete;
             DROP TRIGGER assistant_follow_up_authorization_before_update;
             DROP TABLE assistant_follow_up_authorizations; PRAGMA user_version=43;",
            )
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.conn()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        assert_eq!(get(db.conn(), "legacy").unwrap(), disabled());
        assert_eq!(count(db.conn()), 0);
        assert_eq!(
            db.conn()
                .query_row("SELECT text FROM messages WHERE id='old'", [], |row| row
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
            "retained message"
        );
        let backup_path = crate::db::migration_backup_path(&path, 43);
        crate::db::migrations::verify_migration_backup(&backup_path, 43).unwrap();
        let backup_bytes = std::fs::read(&backup_path).unwrap();
        let backup = Connection::open(&backup_path).unwrap();
        assert_eq!(
            backup
                .query_row("SELECT text FROM messages WHERE id='old'", [], |row| row
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
            "retained message"
        );
        assert!(!backup.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_follow_up_authorizations')", [], |row| row.get::<_, bool>(0)).unwrap());
        drop(backup);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(get(db.conn(), "legacy").unwrap(), disabled());
        assert_eq!(std::fs::read(&backup_path).unwrap(), backup_bytes);
    }

    #[test]
    fn history_rewrites_revoke_consent_and_reject_stale_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        session(db.conn(), "destination");
        owner_input(db.conn(), "s", "old", 50);
        set(db.conn(), "s", 0, true).unwrap();
        set(db.conn(), "destination", 0, true).unwrap();
        db.conn()
            .execute(
                "UPDATE messages SET session_id='destination' WHERE id='old'",
                [],
            )
            .unwrap();
        for id in ["s", "destination"] {
            let revoked = get(db.conn(), id).unwrap();
            assert!(!revoked.enabled);
            assert_eq!(revoked.revision, 2);
            assert_eq!(
                set(db.conn(), id, 1, true).unwrap_err().to_string(),
                "Follow-up authorization revision conflict"
            );
        }
        assert_eq!(get(db.conn(), "s").unwrap().enabled_after_seq, 1);
        set(db.conn(), "destination", 2, true).unwrap();
        db.conn()
            .execute("UPDATE messages SET text='rewritten' WHERE id='old'", [])
            .unwrap();
        assert_eq!(
            get(db.conn(), "destination").unwrap(),
            Authorization {
                enabled: false,
                revision: 4,
                enabled_after_seq: 0
            }
        );
        set(db.conn(), "destination", 4, true).unwrap();
        db.conn()
            .execute("DELETE FROM messages WHERE id='old'", [])
            .unwrap();
        assert_eq!(
            get(db.conn(), "destination").unwrap(),
            Authorization {
                enabled: false,
                revision: 6,
                enabled_after_seq: 0
            }
        );
        assert_eq!(
            set(db.conn(), "destination", 5, true)
                .unwrap_err()
                .to_string(),
            "Follow-up authorization revision conflict"
        );
    }

    #[test]
    fn history_rewrite_rollback_keeps_authorization_and_disabled_rows_stay_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("host.db")).unwrap();
        session(db.conn(), "s");
        message(db.conn(), "s", "old", 1, "user");
        let enabled = set(db.conn(), "s", 0, true).unwrap();
        {
            let tx = db.conn().unchecked_transaction().unwrap();
            tx.execute("DELETE FROM messages WHERE id='old'", [])
                .unwrap();
            assert!(!get(&tx, "s").unwrap().enabled);
            tx.rollback().unwrap();
        }
        assert_eq!(get(db.conn(), "s").unwrap(), enabled);
        let revoked = set(db.conn(), "s", 1, false).unwrap();
        db.conn()
            .execute("UPDATE messages SET text='rewritten' WHERE id='old'", [])
            .unwrap();
        db.conn()
            .execute("DELETE FROM messages WHERE id='old'", [])
            .unwrap();
        assert_eq!(get(db.conn(), "s").unwrap(), revoked);
    }

    #[test]
    fn latest_reopen_reinstalls_the_existing_reminder_receipt_trigger() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.db");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch("DROP TRIGGER assistant_follow_up_chat_receipt;")
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert!(db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='assistant_follow_up_chat_receipt')",
            [], |row| row.get::<_, bool>(0),
        ).unwrap());
    }
}
