use super::{create_migration_backup, Connection, Context, Path, Result};

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|name| name == column))
}

/// v26 -> v27: add structured memory metadata (`topic_key`, `status`,
/// `project_tag`) for topic-based upsert, hot/cold layering, and non-project
/// project tagging. Idempotent per column so rewound/partial schemas migrate
/// safely while preserving all existing rows and memory_origins intact.
pub(crate) fn migrate_v26_to_v27(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 26)?;
    let tx = conn.unchecked_transaction()?;
    if !has_column(&tx, "memory_records", "topic_key")? {
        tx.execute_batch("ALTER TABLE memory_records ADD COLUMN topic_key TEXT;")
            .with_context(|| {
                format!(
                    "add topic_key in v26->v27 migration; backup {} remains",
                    backup.display()
                )
            })?;
    }
    if !has_column(&tx, "memory_records", "status")? {
        tx.execute_batch(
            "ALTER TABLE memory_records ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'waiting', 'done', 'abandoned', 'reference'));",
        )
        .with_context(|| {
            format!(
                "add status in v26->v27 migration; backup {} remains",
                backup.display()
            )
        })?;
    }
    if !has_column(&tx, "memory_records", "project_tag")? {
        tx.execute_batch("ALTER TABLE memory_records ADD COLUMN project_tag TEXT;")
            .with_context(|| {
                format!(
                    "add project_tag in v26->v27 migration; backup {} remains",
                    backup.display()
                )
            })?;
    }
    tx.execute_batch(
        r#"
CREATE INDEX IF NOT EXISTS idx_memory_topic
  ON memory_records(scope, topic_key, deleted_at)
  WHERE topic_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_status
  ON memory_records(scope, status, deleted_at, updated_at DESC);

DROP TRIGGER IF EXISTS memory_records_ai;
DROP TRIGGER IF EXISTS memory_records_ad;
DROP TRIGGER IF EXISTS memory_records_au;
DROP TABLE IF EXISTS memory_records_fts;

CREATE VIRTUAL TABLE memory_records_fts USING fts5(
  title,
  content,
  scope_key,
  topic_key,
  project_tag,
  content='memory_records', content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER memory_records_ai AFTER INSERT ON memory_records
  BEGIN INSERT INTO memory_records_fts(rowid, title, content, scope_key, topic_key, project_tag)
    VALUES (new.rowid, new.title, new.content, new.scope_key, COALESCE(new.topic_key, ''), COALESCE(new.project_tag, '')); END;
CREATE TRIGGER memory_records_ad AFTER DELETE ON memory_records
  BEGIN INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key, topic_key, project_tag)
    VALUES ('delete', old.rowid, old.title, old.content, old.scope_key, COALESCE(old.topic_key, ''), COALESCE(old.project_tag, '')); END;
CREATE TRIGGER memory_records_au AFTER UPDATE OF title, content, scope_key, topic_key, project_tag ON memory_records
  BEGIN
    INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key, topic_key, project_tag)
      VALUES ('delete', old.rowid, old.title, old.content, old.scope_key, COALESCE(old.topic_key, ''), COALESCE(old.project_tag, ''));
    INSERT INTO memory_records_fts(rowid, title, content, scope_key, topic_key, project_tag)
      VALUES (new.rowid, new.title, new.content, new.scope_key, COALESCE(new.topic_key, ''), COALESCE(new.project_tag, ''));
  END;

INSERT INTO memory_records_fts(rowid, title, content, scope_key, topic_key, project_tag)
  SELECT rowid, title, content, scope_key, COALESCE(topic_key, ''), COALESCE(project_tag, '')
  FROM memory_records;
"#,
    )
    .with_context(|| {
        format!(
            "migrate structured memory v26 to v27; backup {} remains",
            backup.display()
        )
    })?;
    tx.pragma_update(None, "user_version", 27)?;
    tx.commit()?;
    Ok(())
}
