use super::{create_migration_backup, Connection, Context, Path, Result};

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS session_experts (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    expert_id TEXT NOT NULL,
    bound_version TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session_expert_kv (
    session_id TEXT NOT NULL REFERENCES session_experts(session_id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    PRIMARY KEY(session_id, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS session_expert_files (
    session_id TEXT NOT NULL REFERENCES session_experts(session_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    contents BLOB NOT NULL,
    PRIMARY KEY(session_id, name)
) WITHOUT ROWID;
"#;

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    match version {
        35 => (),
        29 | 30 => {
            // Shared tables only. Never advance the preview's own stamp.
            if conn.query_row("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('session_experts','session_expert_kv','session_expert_files')", [], |r| r.get::<_,i64>(0))? == 3 {
                return Ok(());
            }
        }
        _ => return Ok(()),
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA)?;
    if version == 35 {
        tx.pragma_update(None, "user_version", 36)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit session expert migration; backup {} remains",
            backup.display()
        )
    })
}

#[test]
fn session_experts_preserve_v35_sessions_and_backup() -> Result<()> {
    use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path)?;
    db.conn().execute_batch("DROP TABLE session_expert_files; DROP TABLE session_expert_kv; DROP TABLE session_experts;
        INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES ('old','existing','plan',1,2);
        PRAGMA user_version=35;")?;
    drop(db);
    let db = Database::open(&path)?;
    let backup = Connection::open(migration_backup_path(&path, 35))?;
    for (conn, expected) in [(&backup, 35), (db.conn(), SCHEMA_VERSION)] {
        let row:(String,String,i64,i64) = conn.query_row("SELECT title,mode,updated_at,(SELECT user_version FROM pragma_user_version) FROM sessions WHERE id='old'",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        assert_eq!(row, ("existing".into(), "plan".into(), 2, expected));
    }
    assert_eq!(
        db.conn()
            .query_row("SELECT count(*) FROM session_experts", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    assert!(backup.prepare("SELECT * FROM session_experts").is_err());
    Ok(())
}
