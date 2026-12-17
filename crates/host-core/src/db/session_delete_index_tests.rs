use super::*;
use crate::sessions;

const DROP_INDEXES: &str = "DROP INDEX idx_messages_turn;
    DROP INDEX idx_notifications_session; DROP INDEX idx_task_runs_session;";

fn schema_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap()
}

fn assert_indexes(conn: &Connection) {
    for (table, column) in [
        ("messages", "turn_id"),
        ("notifications", "session_id"),
        ("task_runs", "session_id"),
    ] {
        let plan: Vec<String> = conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN SELECT rowid FROM {table} WHERE {column}=?1"
            ))
            .unwrap()
            .query_map(["missing"], |r| r.get(3))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(
            plan.iter().all(|step| !step.starts_with("SCAN ")),
            "{table}: {plan:?}"
        );
    }
}

#[test]
fn session_delete_indexes_upgrade_preserves_data_backup_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let id;
    {
        let db = Database::open(&path).unwrap();
        id = sessions::create_session(&db, Some("Existing chat".into()), None, None, None, None)
            .unwrap()
            .id;
        let message = serde_json::from_value(serde_json::json!({
            "id":"saved-message", "role":"user", "content":"Preserve my transcript",
            "createdAt":"2026-12-17T00:00:00Z"
        }))
        .unwrap();
        sessions::append_message(&db, &id, &message, None).unwrap();
        db.kv_set("test", "preserved", &serde_json::json!({"value":42}))
            .unwrap();
        db.conn().execute_batch(DROP_INDEXES).unwrap();
        db.conn().pragma_update(None, "user_version", 28).unwrap();
    }
    {
        let db = Database::open(&path).unwrap();
        assert_indexes(db.conn());
        assert_eq!(schema_version(db.conn()), SCHEMA_VERSION);
        assert_eq!(
            sessions::get_session(&db, &id).unwrap().unwrap().messages[0].content,
            "Preserve my transcript"
        );
        assert_eq!(
            db.kv_get("test", "preserved").unwrap(),
            Some(serde_json::json!({"value":42}))
        );
        let backup = Connection::open(migration_backup_path(&path, 28)).unwrap();
        assert_eq!(schema_version(&backup), 28);
        assert_eq!(
            backup
                .query_row("SELECT title FROM sessions WHERE id=?1", [&id], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "Existing chat"
        );
    }
    let db = Database::open(&path).unwrap();
    assert_indexes(db.conn());
    assert!(sessions::delete_session(&db, &id).unwrap());
    assert!(sessions::get_session(&db, &id).unwrap().is_none());
    assert!(!crate::transcripts::transcript_path(dir.path(), &id)
        .unwrap()
        .exists());
    drop(db);
    assert!(sessions::get_session(&Database::open(&path).unwrap(), &id)
        .unwrap()
        .is_none());
}

#[test]
fn session_delete_indexes_failed_upgrade_keeps_original_version_and_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch(DROP_INDEXES).unwrap();
        db.conn()
            .execute_batch(
                "CREATE TABLE idx_notifications_session(id INTEGER);
            INSERT INTO sessions(id,title,created_at,updated_at) VALUES('kept','Existing',1,1);
            PRAGMA user_version=28;",
            )
            .unwrap();
    }
    assert!(Database::open(&path).is_err());
    let conn = Connection::open(&path).unwrap();
    assert_eq!(schema_version(&conn), 28);
    assert_eq!(
        conn.query_row("SELECT title FROM sessions WHERE id='kept'", [], |r| r
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "Existing"
    );
    assert_eq!(
        conn.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name='idx_messages_turn'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert!(migration_backup_path(&path, 28).exists());
}

#[test]
fn session_delete_does_not_rescan_unrelated_messages_for_every_turn() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    assert_indexes(db.conn());
    db.conn()
        .execute_batch(
            "INSERT INTO sessions(id,created_at,updated_at) VALUES ('removed',1,1),('kept',1,1);
         WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<128)
         INSERT INTO turns(id,session_id,status,started_at)
           SELECT 'turn-'||x,'removed','completed',x FROM n;
         WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<4096)
         INSERT INTO messages(id,session_id,seq,role,created_at)
           SELECT 'kept-'||x,'kept',x,'user',x FROM n;
         INSERT INTO messages(id,session_id,turn_id,seq,role,created_at)
           SELECT 'message-'||id,'removed',id,started_at,'user',started_at FROM turns;",
        )
        .unwrap();
    // This is the production delete statement, including SQLite's FK programs.
    // Count work rather than wall time so slow CI machines do not change the result.
    let mut delete = db
        .conn()
        .prepare("DELETE FROM sessions WHERE id = ?1")
        .unwrap();
    assert_eq!(delete.execute(["removed"]).unwrap(), 1);
    let scans = delete.get_status(rusqlite::StatementStatus::FullscanStep);
    assert!(scans < 10_000, "cascade performed {scans} full-scan steps");
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT count(*) FROM messages WHERE session_id='kept'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        4096
    );
    assert_eq!(
        db.conn()
            .query_row("SELECT count(*) FROM turns", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.conn()
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
                .get::<_, i64>(
                0
            ))
            .unwrap(),
        0
    );
}
