//! Index child keys used by ordinary session/turn cascades. Versions 29 and 30
//! belong to team previews; shared indexes must not change their version stamp.
use super::*;

pub(super) const SQL: &str = "
    CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages(turn_id) WHERE turn_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_notifications_session ON notifications(session_id);
    CREATE INDEX IF NOT EXISTS idx_task_runs_session ON task_runs(session_id) WHERE session_id IS NOT NULL;
";

pub(super) fn migrate(conn: &Connection, path: &Path, version: i64) -> Result<()> {
    if !matches!(version, 28..=30) {
        return Ok(());
    }
    let installed: i64 = conn.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN
         ('idx_messages_turn','idx_notifications_session','idx_task_runs_session')",
        [],
        |row| row.get(0),
    )?;
    if version != 28 && installed == 3 {
        return Ok(());
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SQL).with_context(|| {
        format!(
            "index session cascades; backup {} remains",
            backup.display()
        )
    })?;
    if version == 28 {
        // Keep the legacy index migration at v31 so the subsequent profile
        // section migration can add the v32 column for upgraded databases.
        tx.pragma_update(None, "user_version", SCHEMA_VERSION - 1)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit session cascade indexes; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
