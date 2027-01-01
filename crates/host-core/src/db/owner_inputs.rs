//! Host-only enrollment. Seen identities are tombstones, never provenance.
//! Every message DELETE/UPDATE conservatively retires its session attestations;
//! this first slice does not infer continuity through history rewrites.
use super::{Connection, Context, Path, Result};

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE owner_input_seen_ids (message_id TEXT PRIMARY KEY NOT NULL);
INSERT INTO owner_input_seen_ids SELECT id FROM messages;
CREATE TABLE owner_inputs (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
 owner_origin TEXT NOT NULL CHECK(owner_origin IN ('desktop-owner','remote-owner')),
 created_at INTEGER NOT NULL,
 received_time_zone TEXT,
 content_digest TEXT NOT NULL,
 byte_offset INTEGER NOT NULL CHECK(byte_offset >= 0),
 byte_length INTEGER NOT NULL CHECK(byte_length > 0)
);
CREATE INDEX idx_owner_inputs_session_seq ON owner_inputs(session_id,seq);
CREATE TRIGGER owner_input_seen AFTER INSERT ON messages BEGIN
 INSERT INTO owner_input_seen_ids(message_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
END;
-- Rewriting history conservatively retires the session's attestations. The
-- identity tombstones survive deletion, rebuild, and session recreation.
CREATE TRIGGER owner_input_deleted BEFORE DELETE ON messages BEGIN
 DELETE FROM owner_inputs WHERE session_id=OLD.session_id;
END;
CREATE TRIGGER owner_input_changed BEFORE UPDATE ON messages BEGIN
 DELETE FROM owner_inputs WHERE session_id IN (OLD.session_id,NEW.session_id);
END;
"#;

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 42) {
        return Ok(());
    }
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='owner_inputs' AND type='table')",
        [],
        |r| r.get(0),
    )?;
    if exists && version != 42 {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    if !exists {
        tx.execute_batch(SCHEMA)
            .with_context(|| format!("add owner inputs; backup {} remains", backup.display()))?;
    }
    if version == 42 {
        tx.pragma_update(None, "user_version", 43)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{Database, SCHEMA_VERSION};
    #[test]
    fn owner_inputs_migration_preserves_data_and_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("host.db");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('legacy','keep',1,1)",
                [],
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER owner_input_seen; DROP TRIGGER owner_input_deleted; DROP TRIGGER owner_input_changed; DROP TABLE owner_inputs; DROP TABLE owner_input_seen_ids; PRAGMA user_version=42;").unwrap();
        db.conn().execute("INSERT INTO messages(id,session_id,seq,role,created_at) VALUES('old','legacy',1,'user',1)",[]).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.conn()
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        assert_eq!(
            db.conn()
                .query_row("SELECT title FROM sessions WHERE id='legacy'", [], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
            "keep"
        );
        assert_eq!(
            db.conn()
                .query_row("SELECT count(*) FROM owner_inputs", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.conn()
                .query_row(
                    "SELECT count(*) FROM owner_input_seen_ids WHERE message_id='old'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
        let backup = super::super::migration_backup_path(&path, 42);
        assert!(backup.exists());
        super::super::migrations::verify_migration_backup(&backup, 42).unwrap();
        let backup = rusqlite::Connection::open(backup).unwrap();
        assert_eq!(
            backup
                .query_row("SELECT count(*) FROM messages WHERE id='old'", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}
