//! Preserve all existing names. Never infer user intent from a placeholder string.
use super::{create_migration_backup, Connection, Context, Path, Result};

pub(super) fn migrate(conn: &Connection, path: &Path, version: i64) -> Result<()> {
    if !matches!(version, 29 | 30 | 33) {
        return Ok(());
    }
    let (source, visible): (bool, bool) = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name='title_source'),
                EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='title_visible')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if source && visible && version != 33 {
        return Ok(());
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    if !source {
        tx.execute_batch(
            "ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'legacy'
             CHECK (title_source IN ('legacy', 'default', 'manual', 'generated'));",
        )?;
    }
    if !visible {
        // Old index rows lack ownership metadata. Do not scan or rewrite transcripts.
        tx.execute_batch(
            "ALTER TABLE messages ADD COLUMN title_visible INTEGER NOT NULL DEFAULT 0;",
        )?;
    }
    // Team preview files keep the version recognized by their original build.
    if version == 33 {
        tx.pragma_update(None, "user_version", 34)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit session title migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{migration_backup_path, Connection, Database, SCHEMA_VERSION};
    use crate::sessions;

    #[test]
    fn auto_title_upgrade_protects_legacy_placeholders_and_preserves_activity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let id = uuid::Uuid::new_v4().to_string();
        {
            let db = Database::open(&path).unwrap();
            db.conn()
                .execute_batch(
                    "ALTER TABLE sessions DROP COLUMN title_source;
                     ALTER TABLE messages DROP COLUMN title_visible;
                     PRAGMA user_version=33;",
                )
                .unwrap();
            db.conn()
                .execute(
                    "INSERT INTO sessions(id,title,last_seq,created_at,updated_at)
                     VALUES(?1,'New task',1,10,20)",
                    [&id],
                )
                .unwrap();
            db.conn()
                .execute(
                    "INSERT INTO messages(id,session_id,seq,role,text,created_at)
                     VALUES('old',?1,0,'user','Not a title',15)",
                    [&id],
                )
                .unwrap();
        }
        for _ in 0..2 {
            let db = Database::open(&path).unwrap();
            assert_eq!(sessions::list_sessions(&db).unwrap()[0].title, "New task");
            let row: (String, i64, bool, i64) = db
                .conn()
                .query_row(
                    "SELECT title_source,updated_at,title_visible,user_version
                     FROM sessions JOIN messages ON sessions.id=messages.session_id,
                     pragma_user_version WHERE sessions.id=?1",
                    [&id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .unwrap();
            assert_eq!(row, ("legacy".into(), 20, false, SCHEMA_VERSION));
        }
        let backup = Connection::open(migration_backup_path(&path, 33)).unwrap();
        assert_eq!(
            backup
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            33
        );
    }
}
