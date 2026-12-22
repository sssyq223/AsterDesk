use super::{create_migration_backup, Connection, Context, Path, Result};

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
    let backup = create_migration_backup(conn, path, version)?;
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
