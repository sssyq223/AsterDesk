use super::migrations::verify_migration_backup;
use super::{create_migration_backup, migration_backup_path, Connection, Context, Path, Result};

pub(super) const SCHEMA: &str = "
CREATE TABLE profile_document_versions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    major INTEGER NOT NULL CHECK(major >= 0),
    minor INTEGER NOT NULL CHECK(minor >= 0),
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('compaction','manual')),
    checkpoint_id TEXT,
    sections_json TEXT NOT NULL CHECK(json_valid(sections_json)),
    UNIQUE(session_id,major,minor),
    UNIQUE(session_id,checkpoint_id),
    CHECK((source='compaction' AND major>0 AND minor=0 AND checkpoint_id IS NOT NULL)
       OR (source='manual' AND minor>0 AND checkpoint_id IS NULL))
);";

/// Additive v32 -> v33 migration; no inferred historical compactions or record rewrites.
/// Team preview files retain their identifying version, as with profile_section.
pub(super) fn migrate(conn: &Connection, path: &Path, version: i64) -> Result<()> {
    if !matches!(version, 29 | 30 | 32) {
        return Ok(());
    }
    let present: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_document_versions')",
        [], |row| row.get(0))?;
    if present && version != 32 {
        return Ok(());
    }
    let existing_backup = migration_backup_path(path, version);
    let backup =
        if existing_backup.exists() && verify_migration_backup(&existing_backup, version).is_ok() {
            existing_backup
        } else {
            create_migration_backup(conn, path, version)?
        };
    let tx = conn.unchecked_transaction()?;
    if !present {
        tx.execute_batch(SCHEMA).with_context(|| {
            format!("add profile documents; backup {} remains", backup.display())
        })?;
    }
    if version == 32 {
        tx.pragma_update(None, "user_version", 33)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit profile document migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(super) const DAILY_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS daily_profile_versions (
 seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 day TEXT NOT NULL, major INTEGER NOT NULL, minor INTEGER NOT NULL,
 created_at INTEGER NOT NULL, sections_json TEXT NOT NULL CHECK(json_valid(sections_json)),
 UNIQUE(session_id,day)
);
CREATE VIEW IF NOT EXISTS profile_history AS
 SELECT id,session_id,major,minor,created_at,source,sections_json,NULL AS day,0 AS seq FROM profile_document_versions
 UNION ALL
 SELECT id,session_id,major,minor,created_at,'daily',sections_json,day,seq FROM daily_profile_versions;";

pub(super) fn migrate_daily(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 38) {
        return Ok(());
    }
    if version != 38
        && conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='daily_profile_versions')",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Ok(());
    }
    let existing_backup = migration_backup_path(path, version);
    let backup =
        if existing_backup.exists() && verify_migration_backup(&existing_backup, version).is_ok() {
            existing_backup
        } else {
            create_migration_backup(conn, path, version)?
        };
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(DAILY_SCHEMA)?;
    if version == 38 {
        tx.pragma_update(None, "user_version", 39)?;
    }
    tx.commit()
        .with_context(|| format!("commit daily profiles; backup {} remains", backup.display()))
}
