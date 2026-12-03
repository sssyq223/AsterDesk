use super::*;

/// v26 → v27: persist conversation kind and group role configuration.
pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    create_migration_backup(conn, path, 26)?;
    let tx = conn.unchecked_transaction()?;
    let has_conversation_kind: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'conversation_kind')",
        [],
        |row| row.get(0),
    )?;
    if !has_conversation_kind {
        tx.execute_batch(
            "ALTER TABLE sessions ADD COLUMN conversation_kind TEXT NOT NULL DEFAULT 'direct'
                 CHECK (conversation_kind IN ('direct', 'group'));",
        )?;
    }
    let has_group_roles: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'group_roles_json')",
        [],
        |row| row.get(0),
    )?;
    if !has_group_roles {
        tx.execute_batch("ALTER TABLE sessions ADD COLUMN group_roles_json TEXT;")?;
    }
    tx.pragma_update(None, "user_version", 27)?;
    tx.commit().context("commit group conversation migration")?;
    Ok(())
}
