use super::{create_migration_backup, Connection, Context, Path, Result};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS session_artifact_objects (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    digest TEXT NOT NULL,
    object_id TEXT NOT NULL,
    size INTEGER NOT NULL CHECK(size >= 0),
    PRIMARY KEY(session_id, digest)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session_artifact_versions (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    job_id TEXT,
    source TEXT NOT NULL CHECK(source IN ('native','managed-output','declared')),
    path TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('completed','failed','stopped')),
    digest TEXT,
    size INTEGER NOT NULL CHECK(size >= 0),
    unavailable TEXT,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(session_id, digest) REFERENCES session_artifact_objects(session_id, digest),
    UNIQUE(session_id, execution_id, path)
);
CREATE INDEX IF NOT EXISTS idx_session_artifact_recent
    ON session_artifact_versions(session_id, revision DESC);
CREATE INDEX IF NOT EXISTS idx_session_artifact_turn
    ON session_artifact_versions(turn_id, session_id);
CREATE INDEX IF NOT EXISTS idx_session_artifact_digest
    ON session_artifact_versions(session_id, digest);
"#;

pub(super) fn initialize(transaction: &rusqlite::Transaction<'_>) -> Result<()> {
    let has_round: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='user_round')",
        [],
        |row| row.get(0),
    )?;
    if !has_round {
        transaction.execute_batch(
            "ALTER TABLE messages ADD COLUMN user_round INTEGER CHECK(user_round IN (0,1))",
        )?;
    }
    transaction.execute_batch(SCHEMA)?;
    transaction.execute_batch("CREATE INDEX IF NOT EXISTS idx_messages_round ON messages(session_id,user_round,seq) WHERE role='user'")?;
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if !matches!(version, 29 | 30 | 34) {
        return Ok(());
    }
    if version != 34 && conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_artifact_versions')", [], |row| row.get::<_,bool>(0))? {
        return Ok(());
    }
    let backup = create_migration_backup(conn, path, version)?;
    let transaction = conn.unchecked_transaction()?;
    initialize(&transaction)?;
    if version == 34 {
        transaction.pragma_update(None, "user_version", 35)?;
    }
    transaction.commit().with_context(|| {
        format!(
            "commit session artifact migration; backup {} remains",
            backup.display()
        )
    })
}

#[test]
fn session_artifacts_upgrade_keeps_existing_sessions_and_backs_up_v34() {
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "DROP TABLE session_artifact_versions; DROP TABLE session_artifact_objects;
          DROP INDEX idx_messages_round; ALTER TABLE messages DROP COLUMN user_round;
          INSERT INTO sessions(id,title,last_seq,created_at,updated_at) VALUES('old','kept',0,1,1);
          PRAGMA user_version=34;",
            )
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert!(migration_backup_path(&path, 34).exists());
    let status:(String,i64,i64)=db.conn().query_row("SELECT title, (SELECT count(*) FROM session_artifact_versions), (SELECT user_version FROM pragma_user_version) FROM sessions WHERE id='old'",[],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).unwrap();
    assert_eq!(status, ("kept".into(), 0, SCHEMA_VERSION));
}
