use super::{create_migration_backup, Connection, Context, Path, Result};

// Only the outstanding card is durable. A reply is consumed exactly once and
// is never stored as permission to proceed after a crash or a later turn.
pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS expert_confirmations (
    confirmation_id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES session_experts(session_id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    expert_id TEXT NOT NULL,
    bound_version TEXT NOT NULL,
    check_id TEXT NOT NULL,
    candidate_digest TEXT NOT NULL,
    confirmation_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','interrupted'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_expert_confirmations_one_pending
    ON expert_confirmations(session_id) WHERE status='pending';
CREATE INDEX IF NOT EXISTS idx_expert_confirmations_session ON expert_confirmations(session_id);
CREATE INDEX IF NOT EXISTS idx_expert_confirmations_turn ON expert_confirmations(turn_id);
CREATE TRIGGER IF NOT EXISTS interrupt_expert_confirmation
AFTER UPDATE OF status ON turns WHEN OLD.status='running' AND NEW.status<>'running'
BEGIN
    UPDATE expert_confirmations SET status='interrupted'
    WHERE turn_id=NEW.id AND status='pending';
END;
"#;

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    match version {
        37 => (),
        29 | 30 => {
            // Install shared tables without advancing a team preview's stamp.
            if conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='expert_confirmations')",
                [], |r| r.get::<_, bool>(0),
            )? {
                return Ok(());
            }
        }
        _ => return Ok(()),
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    if version == 37 {
        tx.pragma_update(None, "user_version", 38)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit expert confirmation migration; backup {} remains",
            backup.display()
        )
    })
}

#[test]
fn expert_confirmations_upgrade_preserves_bindings_and_backup() -> Result<()> {
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
    for stamp in [36, 37] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path)?;
        db.conn().execute_batch("DROP TRIGGER interrupt_expert_confirmation;
            DROP TABLE expert_confirmations;
            INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES('old','existing','agent',1,2);
            INSERT INTO session_experts VALUES('old','demo.review','review','v1');")?;
        if stamp == 36 {
            db.conn().execute_batch(
                "DROP TABLE plan_task_slot_changes; DROP TABLE plan_task_proposals; DROP TABLE plan_task_slots;",
            )?;
        }
        db.conn().pragma_update(None, "user_version", stamp)?;
        drop(db);
        let db = Database::open(&path)?;
        let backup = Connection::open(migration_backup_path(&path, stamp))?;
        assert!(backup
            .prepare("SELECT * FROM expert_confirmations")
            .is_err());
        db.conn().prepare("SELECT * FROM expert_confirmations")?;
        for (conn, expected) in [(&backup, stamp), (db.conn(), SCHEMA_VERSION)] {
            let row: (String, i64) = conn.query_row(
                "SELECT bound_version, (SELECT user_version FROM pragma_user_version)
                 FROM session_experts WHERE session_id='old'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(row, ("v1".into(), expected));
        }
    }
    Ok(())
}
