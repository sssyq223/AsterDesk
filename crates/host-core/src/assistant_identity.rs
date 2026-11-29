//! Monotonic Host-owned assistant identity. Ordinary session configuration cannot remove it.
use crate::db::Database;
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use std::path::Path;

#[path = "assistant_restart.rs"]
pub mod restart;

const MIGRATION_NS: &str = "assistant.identity.migration.v1";
const MIGRATION_KEY: &str = "legacy-import-complete";

fn migration_complete(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM kv WHERE ns=?1 AND key=?2 AND value_json='true')",
        params![MIGRATION_NS, MIGRATION_KEY],
        |row| row.get(0),
    )?)
}

pub fn initialize(conn: &Connection, data_dir: &Path) -> Result<()> {
    if migration_complete(conn)? {
        // Never replace a missing authoritative registry with an empty identity set.
        conn.prepare("SELECT session_id, created_at FROM assistant_session_identities")?;
        return Ok(());
    }
    conn.execute_batch("CREATE TABLE IF NOT EXISTS assistant_session_identities (session_id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL);")?;
    // Existing registrations alone cannot prove that every legacy ID was imported.
    // Without the marker, damaged legacy state must still fail closed on upgrade.
    import_legacy(conn, data_dir)
}

/// Explicit legacy import; normal startup must use `initialize` to avoid rereads.
/// Also supports fixtures that create legacy state after opening their database.
pub(crate) fn import_legacy(conn: &Connection, data_dir: &Path) -> Result<()> {
    let path = data_dir.join("assistant").join("controller.json");
    let value: serde_json::Value = match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({"sessions": []}),
        Err(e) => return Err(e.into()),
    };
    let sessions = value
        .get("sessions")
        .and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("assistant identity index is invalid"))?;
    let ids: Vec<&str> = sessions
        .iter()
        .map(|row| {
            row.get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow!("assistant identity entry is invalid"))
        })
        .collect::<Result<_>>()?;
    let tx = conn.unchecked_transaction()?;
    for id in ids {
        if restart::is_retired(&tx, id)? {
            continue;
        }
        tx.execute("INSERT OR IGNORE INTO assistant_session_identities (session_id,created_at) VALUES (?1,?2)",params![id,crate::db::now_ms()])?;
    }
    // Even an absent/empty legacy index completes migration. The marker and all
    // validated identities commit together; failed imports remain retryable.
    tx.execute(
        "INSERT INTO kv (ns,key,value_json,updated_at) VALUES (?1,?2,'true',?3)
         ON CONFLICT(ns,key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
        params![MIGRATION_NS, MIGRATION_KEY, crate::db::now_ms()],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn is_assistant(db: &Database, id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM assistant_session_identities WHERE session_id=?1)",
        [id],
        |row| row.get(0),
    )?)
}

pub fn register(db: &Database, id: &str) -> Result<()> {
    if id.trim().is_empty()
        || restart::is_retired(db.conn(), id)?
        || !crate::sessions::session_exists(db, id)?
    {
        return Err(anyhow!("assistant session not found"));
    }
    db.conn().execute(
        "INSERT OR IGNORE INTO assistant_session_identities (session_id,created_at) VALUES (?1,?2)",
        params![id, crate::db::now_ms()],
    )?;
    Ok(())
}

pub fn require_executor(db: &Database, id: &str) -> Result<()> {
    if is_assistant(db, id)? {
        return Err(anyhow!("PERMISSION_DENIED: assistant management sessions cannot execute tools or enter execution modes"));
    }
    Ok(())
}

/// Admit the existing collaboration plugin and bounded read-only file reading
/// to the normal tool authorization path. This is not an authorization grant:
/// external-path prompts, sensitive-path denylists, and plugin permissions still run.
pub fn require_tool(db: &Database, id: &str, tool_name: &str) -> Result<()> {
    if matches!(
        tool_name,
        "plugin_pi_session_orchestrator_SessionTask" | "Read"
    ) {
        return Ok(());
    }
    require_executor(db, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> tempfile::TempDir {
        tempfile::tempdir_in(
            std::env::var_os("PI_SCRATCH_DIR")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(std::env::temp_dir),
        )
        .unwrap()
    }
    fn index(dir: &Path) -> std::path::PathBuf {
        std::fs::create_dir_all(dir.join("assistant")).unwrap();
        dir.join("assistant/controller.json")
    }

    fn assert_roles(db: &Database) {
        assert!(migration_complete(db.conn()).unwrap());
        assert!(is_assistant(db, "assistant").unwrap());
        assert!(require_executor(db, "assistant").is_err());
        assert!(!is_assistant(db, "ordinary").unwrap());
        assert!(require_executor(db, "ordinary").is_ok());
    }

    fn clear_marker(conn: &Connection) {
        conn.execute(
            "DELETE FROM kv WHERE ns=?1 AND key=?2",
            params![MIGRATION_NS, MIGRATION_KEY],
        )
        .unwrap();
    }

    #[test]
    fn assistant_identity_import_is_monotonic_across_restart() {
        let dir = dir();
        let index = index(dir.path());
        std::fs::write(&index, r#"{"sessions":[{"sessionId":"assistant"}]}"#).unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_roles(&db);
        drop(db);

        // No controller read is needed after migration, even on a cold open.
        std::fs::write(&index, "{broken").unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_roles(&db);
        initialize(db.conn(), dir.path()).unwrap();
        drop(db);

        std::fs::remove_file(&index).unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_roles(&db);
        drop(db);

        // A directory reliably produces a read error on both Windows and Unix.
        std::fs::create_dir(&index).unwrap();
        assert!(std::fs::read_to_string(&index).is_err());
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_roles(&db);
        initialize(db.conn(), dir.path()).unwrap();
        assert!(register(&db, "missing").is_err());
    }

    #[test]
    fn assistant_identity_empty_or_absent_index_completes_once() {
        for body in [None, Some(r#"{"sessions":[]}"#)] {
            let dir = dir();
            let index = index(dir.path());
            if let Some(body) = body {
                std::fs::write(&index, body).unwrap();
            }
            let db = Database::open_in_dir(dir.path()).unwrap();
            assert!(migration_complete(db.conn()).unwrap());
            std::fs::write(&index, r#"{"sessions":[{"sessionId":"late"}]}"#).unwrap();
            initialize(db.conn(), dir.path()).unwrap();
            assert!(!is_assistant(&db, "late").unwrap());
            drop(db);
            std::fs::write(&index, "{broken").unwrap();
            let db = Database::open_in_dir(dir.path()).unwrap();
            assert!(require_executor(&db, "ordinary").is_ok());
        }
    }

    #[test]
    fn assistant_identity_corrupt_index_fails_closed_and_import_is_atomic() {
        let dir = dir();
        let index = index(dir.path());
        for body in [
            "{broken",
            r#"{}"#,
            r#"{"sessions":[{"sessionId":"partial"},{}]}"#,
            r#"{"sessions":[{"sessionId":"partial"},{"sessionId":" "}]}"#,
        ] {
            std::fs::write(&index, body).unwrap();
            assert!(Database::open_in_dir(dir.path()).is_err());
            let conn = Connection::open(dir.path().join("pi.sqlite")).unwrap();
            assert!(!migration_complete(&conn).unwrap());
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM assistant_session_identities",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 0);
        }
        std::fs::remove_file(&index).unwrap();
        std::fs::create_dir(&index).unwrap();
        assert!(Database::open_in_dir(dir.path()).is_err());
        let conn = Connection::open(dir.path().join("pi.sqlite")).unwrap();
        assert!(!migration_complete(&conn).unwrap());
        drop(conn);
        std::fs::remove_dir(&index).unwrap();
        std::fs::write(index, r#"{"sessions":[{"sessionId":"assistant"}]}"#).unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert!(!is_assistant(&db, "partial").unwrap());
        assert_roles(&db);
    }

    #[test]
    fn assistant_identity_marker_failure_rolls_back_import() {
        let dir = dir();
        let db = Database::open_in_dir(dir.path()).unwrap();
        clear_marker(db.conn());
        db.conn()
            .execute_batch(
                "CREATE TRIGGER fail_identity_marker BEFORE INSERT ON kv
            WHEN NEW.ns='assistant.identity.migration.v1'
            BEGIN SELECT RAISE(ABORT,'injected marker failure'); END;",
            )
            .unwrap();
        drop(db);
        std::fs::write(
            index(dir.path()),
            r#"{"sessions":[{"sessionId":"assistant"}]}"#,
        )
        .unwrap();
        assert!(Database::open_in_dir(dir.path()).is_err());
        let conn = Connection::open(dir.path().join("pi.sqlite")).unwrap();
        assert!(!migration_complete(&conn).unwrap());
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM assistant_session_identities",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
        conn.execute_batch("DROP TRIGGER fail_identity_marker;")
            .unwrap();
        drop(conn);
        assert_roles(&Database::open_in_dir(dir.path()).unwrap());
    }

    #[test]
    fn assistant_identity_upgrade_imports_missing_ids_without_reviving_tombstones() {
        let dir = dir();
        let db = Database::open_in_dir(dir.path()).unwrap();
        // Simulate a pre-marker profile with some identities already registered.
        db.conn()
            .execute(
                "INSERT INTO assistant_session_identities VALUES ('registered',1)",
                [],
            )
            .unwrap();
        db.kv_set(
            "assistant.restart.retired.v1",
            "retired",
            &serde_json::json!({}),
        )
        .unwrap();
        clear_marker(db.conn());
        drop(db);
        let index = index(dir.path());
        std::fs::write(&index, "{broken").unwrap();
        // A partial registry does not justify skipping an uncompleted import.
        assert!(Database::open_in_dir(dir.path()).is_err());
        let conn = Connection::open(dir.path().join("pi.sqlite")).unwrap();
        assert!(!migration_complete(&conn).unwrap());
        drop(conn);
        std::fs::write(
            &index,
            r#"{"sessions":[{"sessionId":"assistant"},{"sessionId":"retired"}]}"#,
        )
        .unwrap();
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert_roles(&db);
        assert!(is_assistant(&db, "registered").unwrap());
        assert!(require_executor(&db, "registered").is_err());
        assert!(!is_assistant(&db, "retired").unwrap());
        assert!(restart::is_retired(db.conn(), "retired").unwrap());
        assert!(register(&db, "retired").is_err());
        drop(db);
        let db = Database::open_in_dir(dir.path()).unwrap();
        assert!(!is_assistant(&db, "retired").unwrap());
    }

    #[test]
    fn assistant_identity_explicit_import_supports_post_open_legacy_fixtures() {
        let dir = dir();
        let db = Database::open_in_dir(dir.path()).unwrap();
        std::fs::write(
            index(dir.path()),
            r#"{"sessions":[{"sessionId":"assistant"}]}"#,
        )
        .unwrap();
        import_legacy(db.conn(), dir.path()).unwrap();
        assert_roles(&db);
    }

    #[test]
    fn assistant_require_tool_allows_collaboration_and_read_only() {
        let dir = dir();
        let db = Database::open_in_dir(dir.path()).unwrap();
        let assistant =
            crate::sessions::create_session(&db, Some("Assistant".into()), None, None, None, None)
                .unwrap()
                .id;
        register(&db, &assistant).unwrap();
        assert!(require_tool(
            &db,
            &assistant,
            "plugin_pi_session_orchestrator_SessionTask"
        )
        .is_ok());
        assert!(require_tool(&db, &assistant, "Read").is_ok());
        for denied in [
            "Write",
            "Edit",
            "Bash",
            "Glob",
            "Grep",
            "Process",
            "BrowserPreview",
            "plugin_other_tool",
        ] {
            assert!(
                require_tool(&db, &assistant, denied).is_err(),
                "{denied} must remain denied for assistant sessions"
            );
        }
    }

    #[test]
    fn assistant_identity_sql_errors_remain_fail_closed() {
        let dir = dir();
        let db = Database::open_in_dir(dir.path()).unwrap();
        db.conn()
            .execute_batch("DROP TABLE assistant_session_identities;")
            .unwrap();
        assert!(is_assistant(&db, "ordinary").is_err());
        assert!(require_executor(&db, "ordinary").is_err());
        drop(db);
        assert!(Database::open_in_dir(dir.path()).is_err());
        let conn = Connection::open(dir.path().join("pi.sqlite")).unwrap();
        assert!(migration_complete(&conn).unwrap());
        assert!(conn
            .prepare("SELECT session_id FROM assistant_session_identities")
            .is_err());
    }
}
