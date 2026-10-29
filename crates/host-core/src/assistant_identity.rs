//! Monotonic Host-owned assistant identity. Ordinary session configuration cannot remove it.
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use std::path::Path;
use crate::db::Database;

#[path = "assistant_restart.rs"]
pub mod restart;

pub fn initialize(conn: &Connection, data_dir: &Path) -> Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS assistant_session_identities (session_id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL);")?;
    let path = data_dir.join("assistant").join("controller.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let value: serde_json::Value = serde_json::from_str(&text)?;
    let sessions = value.get("sessions").and_then(|v| v.as_array())
        .ok_or_else(|| anyhow!("assistant identity index is invalid"))?;
    let ids: Vec<&str> = sessions.iter().map(|row| {
        row.get("sessionId").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow!("assistant identity entry is invalid"))
    }).collect::<Result<_>>()?;
    let tx = conn.unchecked_transaction()?;
    for id in ids {
        if restart::is_retired(&tx, id)? { continue; }
        tx.execute("INSERT OR IGNORE INTO assistant_session_identities (session_id,created_at) VALUES (?1,?2)",params![id,crate::db::now_ms()])?;
    }
    tx.commit()?;
    Ok(())
}

pub fn is_assistant(db: &Database, id: &str) -> Result<bool> {
    Ok(db.conn().query_row("SELECT EXISTS(SELECT 1 FROM assistant_session_identities WHERE session_id=?1)", [id], |row| row.get(0))?)
}

pub fn register(db: &Database, id: &str) -> Result<()> {
    if id.trim().is_empty() || restart::is_retired(db.conn(), id)? || !crate::sessions::session_exists(db,id)? {
        return Err(anyhow!("assistant session not found"));
    }
    db.conn().execute("INSERT OR IGNORE INTO assistant_session_identities (session_id,created_at) VALUES (?1,?2)",params![id,crate::db::now_ms()])?;
    Ok(())
}

pub fn require_executor(db: &Database, id: &str) -> Result<()> {
    if is_assistant(db,id)? { return Err(anyhow!("PERMISSION_DENIED: assistant management sessions cannot execute tools or enter execution modes")); }
    Ok(())
}

/// Admit the existing collaboration plugin to the normal tool authorization path.
/// This is not an authorization grant: plugin dispatch and permissions run next.
pub fn require_tool(db: &Database, id: &str, tool_name: &str) -> Result<()> {
    if tool_name == "plugin_pi_session_orchestrator_SessionTask" { return Ok(()); }
    require_executor(db, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn dir() -> tempfile::TempDir {
        tempfile::tempdir_in(std::env::var_os("PI_SCRATCH_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir)).unwrap()
    }
    #[test]
    fn assistant_identity_import_is_monotonic_across_restart() {
        let dir=dir();
        std::fs::create_dir_all(dir.path().join("assistant")).unwrap();
        let index=dir.path().join("assistant/controller.json");
        std::fs::write(&index,r#"{"sessions":[{"sessionId":"assistant"}]}"#).unwrap();
        let db=Database::open_in_dir(dir.path()).unwrap();
        assert!(is_assistant(&db,"assistant").unwrap());
        assert!(require_executor(&db,"assistant").is_err());
        assert!(require_executor(&db,"ordinary").is_ok());
        drop(db);
        std::fs::remove_file(index).unwrap();
        let db=Database::open_in_dir(dir.path()).unwrap();
        assert!(is_assistant(&db,"assistant").unwrap());
        assert!(register(&db,"missing").is_err());
    }
    #[test]
    fn assistant_identity_corrupt_index_fails_closed_and_import_is_atomic() {
        let dir=dir();
        std::fs::create_dir_all(dir.path().join("assistant")).unwrap();
        let index=dir.path().join("assistant/controller.json");
        for body in ["{broken",r#"{}"#,r#"{"sessions":[{"sessionId":"partial"},{}]}"#] {
            std::fs::write(&index,body).unwrap();
            assert!(Database::open_in_dir(dir.path()).is_err());
        }
        std::fs::write(index,r#"{"sessions":[]}"#).unwrap();
        let db=Database::open_in_dir(dir.path()).unwrap();
        assert!(!is_assistant(&db,"partial").unwrap());
    }
}
