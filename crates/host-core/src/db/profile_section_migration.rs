use super::{create_migration_backup, Connection, Context, Path, Result};

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|name| name == column))
}

/// v31 -> v32: add the optional personal-profile chapter metadata.
pub(crate) fn migrate_v31_to_v32(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 31)?;
    let tx = conn.unchecked_transaction()?;
    if !has_column(&tx, "memory_records", "profile_section")? {
        tx.execute_batch("ALTER TABLE memory_records ADD COLUMN profile_section TEXT;")
            .with_context(|| {
                format!(
                    "add profile_section in v31->v32 migration; backup {} remains",
                    backup.display()
                )
            })?;
    }
    tx.pragma_update(None, "user_version", 32)?;
    tx.commit().with_context(|| {
        format!(
            "commit profile section migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

/// Team compatibility databases keep their original schema version so the team
/// build can still recognize them, but the shared memory code needs the optional
/// profile chapter column as well.
pub(crate) fn migrate_team_compat_profile_section(
    conn: &Connection,
    path: &Path,
    version: i64,
) -> Result<()> {
    if !matches!(version, 29 | 30) || has_column(conn, "memory_records", "profile_section")? {
        return Ok(());
    }
    let backup = create_migration_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch("ALTER TABLE memory_records ADD COLUMN profile_section TEXT;")
        .with_context(|| {
            format!(
                "add profile_section to team compatibility database; backup {} remains",
                backup.display()
            )
        })?;
    tx.commit().with_context(|| {
        format!(
            "commit team compatibility profile section migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
