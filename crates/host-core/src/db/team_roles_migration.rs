use super::*;

pub(crate) fn migrate_v29_to_v30(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 29)?;
    let tx = conn.unchecked_transaction()?;
    for (column, definition) in [
        ("instructions", "TEXT NOT NULL DEFAULT ''"),
        ("model_key", "TEXT"),
        (
            "created_by_member_id",
            "TEXT REFERENCES team_members(id) ON DELETE SET NULL",
        ),
        ("create_idempotency_key", "TEXT"),
        ("depth", "INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0)"),
    ] {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('team_members') WHERE name=?1)",
            [column],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute_batch(&format!(
                "ALTER TABLE team_members ADD COLUMN {column} {definition}"
            ))
            .with_context(|| format!("migrate team roles; backup {} remains", backup.display()))?;
        }
    }
    tx.execute_batch(
        "WITH RECURSIVE member_depth(id, depth) AS (
           SELECT id, 0 FROM team_members WHERE parent_id IS NULL
           UNION ALL
           SELECT child.id, parent.depth + 1 FROM team_members child
             JOIN member_depth parent ON child.parent_id=parent.id
         )
         UPDATE team_members SET depth=COALESCE(
           (SELECT depth FROM member_depth WHERE id=team_members.id), 0),
           created_by_member_id=COALESCE(created_by_member_id, parent_id);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_team_member_create_key
           ON team_members(created_by_member_id, create_idempotency_key)
           WHERE create_idempotency_key IS NOT NULL;",
    )
    .with_context(|| format!("migrate team roles; backup {} remains", backup.display()))?;
    tx.execute_batch(crate::team_conversations::SCHEMA)
        .with_context(|| {
            format!(
                "migrate team dispatches; backup {} remains",
                backup.display()
            )
        })?;
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_team_entries_source_turn;
         CREATE INDEX idx_team_entries_source_turn
           ON team_entries(team_session_id, source_turn_id) WHERE source_turn_id IS NOT NULL;",
    )
    .with_context(|| {
        format!(
            "allow multiple discussion entries per turn; backup {} remains",
            backup.display()
        )
    })?;
    tx.pragma_update(None, "user_version", 30)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{
        db::{migration_backup_path, Database},
        sessions,
        team_conversations::{self, CreateInput},
    };
    use rusqlite::Connection;

    #[test]
    fn schema_v29_upgrade_preserves_member_tree_and_legacy_session_visibility() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let team_id;
        let member_session_id;
        let member_id;
        let parent_id;
        {
            let db = Database::open(&path).unwrap();
            let team = team_conversations::create(&db, CreateInput::default()).unwrap();
            team_id = team.id.clone();
            parent_id = team.members[0].id.clone();
            member_session_id = sessions::create_session(
                &db,
                Some("Existing contributor".into()),
                None,
                None,
                None,
                None,
            )
            .unwrap()
            .id;
            let member = team_conversations::add_member(
                &db,
                &team_id,
                &member_session_id,
                "Contributor",
                Some("Review"),
                Some(&parent_id),
            )
            .unwrap();
            member_id = member.id;
            assert_eq!(member.depth, 1);
        }
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys=OFF;
                 DROP INDEX IF EXISTS idx_team_member_create_key;
                 DROP TABLE IF EXISTS team_dispatches;
                 ALTER TABLE team_members DROP COLUMN instructions;
                 ALTER TABLE team_members DROP COLUMN model_key;
                 ALTER TABLE team_members DROP COLUMN created_by_member_id;
                 ALTER TABLE team_members DROP COLUMN create_idempotency_key;
                 ALTER TABLE team_members DROP COLUMN depth;
                 DROP INDEX IF EXISTS idx_team_entries_source_turn;
                 CREATE UNIQUE INDEX idx_team_entries_source_turn
                   ON team_entries(team_session_id, source_turn_id)
                   WHERE source_turn_id IS NOT NULL;
                 PRAGMA user_version=29;",
            )
            .unwrap();
        }
        {
            let db = Database::open(&path).unwrap();
            let version: i64 = db
                .conn()
                .query_row("PRAGMA user_version", [], |row| row.get(0))
                .unwrap();
            assert_eq!(version, 30);
            let source_turn_index_unique: i64 = db
                .conn()
                .query_row(
                    "SELECT [unique] FROM pragma_index_list('team_entries')
                     WHERE name='idx_team_entries_source_turn'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(source_turn_index_unique, 0);
            let (depth, creator): (i64, Option<String>) = db
                .conn()
                .query_row(
                    "SELECT depth, created_by_member_id FROM team_members WHERE id=?1",
                    [&member_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(depth, 1);
            assert_eq!(creator.as_deref(), Some(parent_id.as_str()));
            assert!(sessions::list_sessions(&db)
                .unwrap()
                .iter()
                .any(|session| session.id == member_session_id),);
            assert_eq!(
                team_conversations::get(&db, &team_id, None, None)
                    .unwrap()
                    .members[1]
                    .id,
                member_id
            );
            let backup = Connection::open(migration_backup_path(&path, 29)).unwrap();
            assert_eq!(
                backup
                    .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                29
            );
        }
    }
}
