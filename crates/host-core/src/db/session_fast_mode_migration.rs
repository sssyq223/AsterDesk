use super::{create_migration_backup, Connection, Context, Path, Result};

pub(crate) fn migrate_v27_to_v28(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 27)?;
    let tx = conn.unchecked_transaction()?;
    let exists = {
        let mut statement = tx.prepare("PRAGMA table_info(sessions)")?;
        let columns = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        columns.iter().any(|name| name == "fast_mode")
    };
    if !exists {
        tx.execute_batch("ALTER TABLE sessions ADD COLUMN fast_mode INTEGER NOT NULL DEFAULT 0 CHECK (fast_mode IN (0, 1));")
            .with_context(|| format!("add session Fast mode; backup {} remains", backup.display()))?;
    }
    tx.pragma_update(None, "user_version", 28i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit session Fast mode migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{
        db::{migration_backup_path, Database, SCHEMA_VERSION},
        sessions,
    };

    #[test]
    fn fast_mode_v27_upgrade_preserves_sessions_and_backup_then_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let id;
        {
            let db = Database::open(&path).unwrap();
            id =
                sessions::create_session(&db, Some("Existing task".into()), None, None, None, None)
                    .unwrap()
                    .id;
            db.conn()
                .execute_batch(
                    "ALTER TABLE sessions DROP COLUMN fast_mode; PRAGMA user_version = 27;",
                )
                .unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            assert_eq!(
                db.conn()
                    .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                SCHEMA_VERSION
            );
            let session = sessions::get_session_summary(&db, &id).unwrap().unwrap();
            assert_eq!(session.title, "Existing task");
            assert!(!session.fast_mode);
            let backup = rusqlite::Connection::open(migration_backup_path(&path, 27)).unwrap();
            assert_eq!(
                backup
                    .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                27
            );
            assert_eq!(
                backup
                    .query_row("SELECT title FROM sessions WHERE id=?1", [&id], |r| r
                        .get::<_, String>(0))
                    .unwrap(),
                "Existing task"
            );
            assert!(db
                .conn()
                .execute("UPDATE sessions SET fast_mode=2 WHERE id=?1", [&id])
                .is_err());
            sessions::configure_session_with_fast_mode(
                &db,
                &id,
                "agent",
                None,
                None,
                None,
                None,
                Some(true),
            )
            .unwrap();
        }
        let db = Database::open(&path).unwrap();
        assert!(
            sessions::get_session_summary(&db, &id)
                .unwrap()
                .unwrap()
                .fast_mode
        );
    }

    #[test]
    fn fast_mode_partial_upgrade_preserves_existing_opt_in() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let id;
        {
            let db = Database::open(&path).unwrap();
            id = sessions::create_session_with_options(
                &db,
                sessions::SessionCreateOptions {
                    fast_mode: true,
                    ..Default::default()
                },
            )
            .unwrap()
            .id;
            db.conn().pragma_update(None, "user_version", 27).unwrap();
        }
        let db = Database::open(&path).unwrap();
        assert!(
            sessions::get_session_summary(&db, &id)
                .unwrap()
                .unwrap()
                .fast_mode
        );
    }
}
