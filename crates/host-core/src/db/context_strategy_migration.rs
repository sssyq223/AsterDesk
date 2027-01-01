use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS context_strategy_cache (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    api_version INTEGER NOT NULL,
    revision TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(session_id, plugin_id, strategy_id, api_version)
);
CREATE TRIGGER IF NOT EXISTS context_cache_delete AFTER DELETE ON messages BEGIN
    DELETE FROM context_strategy_cache WHERE session_id = OLD.session_id;
END;
CREATE TRIGGER IF NOT EXISTS context_cache_edit AFTER UPDATE OF text, role ON messages
WHEN (OLD.role = 'user' AND OLD.text IS NOT NEW.text) OR OLD.role IS NOT NEW.role BEGIN
    DELETE FROM context_strategy_cache WHERE session_id = OLD.session_id;
END;";

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != 38 && !matches!(version, 29 | 30) {
        return Ok(());
    }
    if matches!(version, 29 | 30) && conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='context_strategy_cache' AND type='table')",
        [], |row| row.get::<_, bool>(0),
    )? { return Ok(()); }
    // A compatibility migration may already have backed up this version.
    // Keep its earlier snapshot rather than replacing the recovery point.
    let backup = migration_backup_path(path, version);
    if backup.exists() {
        super::migrations::verify_migration_backup(&backup, version)?;
    } else {
        create_migration_backup(conn, path, version)?;
    }
    let transaction = conn.unchecked_transaction()?;
    transaction.execute_batch(SCHEMA)?;
    if version == 38 {
        transaction.pragma_update(None, "user_version", 39)?;
    }
    transaction.commit().with_context(|| {
        format!(
            "commit context cache migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
