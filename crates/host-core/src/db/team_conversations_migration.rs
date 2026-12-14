use super::{create_migration_backup, Connection, Context, Path, Result};

pub(crate) fn migrate_v28_to_v29(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 28)?;
    let tx = conn.unchecked_transaction()?;
    // A restart before v30 must see the exact layout advertised by user_version.
    tx.execute_batch(include_str!("team_v29.sql"))
        .with_context(|| {
            format!(
                "create team conversations; backup {} remains",
                backup.display()
            )
        })?;
    tx.pragma_update(None, "user_version", 29i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit team conversations migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{
        db::{migration_backup_path, Database, SCHEMA_VERSION},
        sessions, team_conversations,
    };

    #[test]
    fn resumes_after_the_v29_transaction_commits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        {
            let db = Database::open(&path).unwrap();
            db.conn().execute_batch(
                "DROP TABLE team_dispatches; DROP TABLE team_entries;
                 DROP TABLE team_members; DROP TABLE team_conversations;
                 INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('keep','Before upgrade',1,1);
                 PRAGMA user_version=28;",
            ).unwrap();
            super::migrate_v28_to_v29(db.conn(), &path).unwrap();
        }
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.conn()
                .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        assert!(sessions::session_exists(&db, "keep").unwrap());
        assert!(team_conversations::list(&db).unwrap().is_empty());
    }

    #[test]
    fn schema_v28_upgrade_preserves_sessions_and_creates_empty_team_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let session_id;
        {
            let db = Database::open(&path).unwrap();
            session_id = sessions::create_session(
                &db,
                Some("Existing conversation".into()),
                None,
                None,
                None,
                None,
            )
            .unwrap()
            .id;
            db.conn()
                .execute_batch("DROP TABLE team_dispatches; DROP TABLE team_entries; DROP TABLE team_members; DROP TABLE team_conversations; PRAGMA user_version=28;")
                .unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            let version: i64 = db
                .conn()
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(version, SCHEMA_VERSION);
            assert_eq!(team_conversations::list(&db).unwrap().len(), 0);
            assert_eq!(
                sessions::get_session_summary(&db, &session_id)
                    .unwrap()
                    .unwrap()
                    .title,
                "Existing conversation"
            );
            let backup = rusqlite::Connection::open(migration_backup_path(&path, 28)).unwrap();
            assert_eq!(
                backup
                    .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                28
            );
        }
    }
}
