//! Promoted one-shot intentions, separate from immutable candidate proposals.
use super::{Connection, Context, Path, Result};
use rusqlite::params;
use serde::Serialize;

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS assistant_natural_follow_ups (
 id TEXT PRIMARY KEY NOT NULL REFERENCES assistant_follow_up_candidates(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 authorization_revision INTEGER NOT NULL CHECK(authorization_revision>0),
 source_seq INTEGER NOT NULL CHECK(source_seq>0),
 quote TEXT NOT NULL, summary TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('waiting','asked','completed','cancelled','expired','answered','superseded')),
 revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
 created_at INTEGER NOT NULL, due_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 asked_at INTEGER,
 message_id TEXT NOT NULL UNIQUE
);
CREATE UNIQUE INDEX IF NOT EXISTS natural_follow_up_one_waiting
 ON assistant_natural_follow_ups(session_id) WHERE status='waiting';
CREATE INDEX IF NOT EXISTS natural_follow_up_epoch
 ON assistant_natural_follow_ups(session_id,authorization_revision,source_seq DESC);
CREATE TABLE IF NOT EXISTS assistant_natural_follow_up_deliveries (
 item_id TEXT PRIMARY KEY NOT NULL REFERENCES assistant_natural_follow_ups(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL UNIQUE,
 delivered_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS natural_follow_up_new_input AFTER INSERT ON owner_inputs BEGIN
 UPDATE assistant_natural_follow_ups
 SET status=CASE status WHEN 'asked' THEN 'answered' ELSE 'superseded' END, revision=revision+1
 WHERE session_id=NEW.session_id AND source_seq<NEW.seq AND status IN ('waiting','asked');
END;
CREATE TRIGGER IF NOT EXISTS natural_follow_up_revoke AFTER UPDATE ON assistant_follow_up_authorizations
 WHEN NEW.enabled=0 OR OLD.revision!=NEW.revision BEGIN
 UPDATE assistant_natural_follow_ups SET status='cancelled', revision=revision+1
 WHERE session_id=OLD.session_id AND status='waiting';
END;
CREATE TRIGGER IF NOT EXISTS natural_follow_up_source_deleted AFTER DELETE ON owner_inputs BEGIN
 UPDATE assistant_natural_follow_ups SET status='cancelled', revision=revision+1
 WHERE session_id=OLD.session_id AND source_seq=OLD.seq AND status='waiting';
END;
"#;
pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 46) {
        return Ok(());
    }
    let exists:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_natural_follow_ups' AND type='table')",[],|r|r.get(0))?;
    if exists && version != 46 {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA).with_context(|| {
        format!(
            "add natural follow-ups; backup {} remains",
            backup.display()
        )
    })?;
    if version == 46 {
        tx.pragma_update(None, "user_version", 47)?;
    }
    tx.commit()?;
    Ok(())
}
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub id: String,
    pub source_seq: i64,
    pub quote: String,
    pub summary: String,
    pub status: String,
    pub revision: i64,
    pub created_at: i64,
    pub due_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asked_at: Option<i64>,
}
pub(crate) fn items(conn: &Connection, session: &str, epoch: i64) -> Result<Vec<Item>> {
    let mut stmt=conn.prepare("SELECT n.id,n.source_seq,n.quote,n.summary,n.status,n.revision,n.created_at,n.due_at,n.asked_at
      FROM assistant_natural_follow_ups n JOIN owner_inputs o ON o.seq=n.source_seq AND o.session_id=n.session_id
      WHERE n.session_id=?1 AND n.authorization_revision=?2 AND n.source_seq>(SELECT enabled_after_seq FROM assistant_follow_up_authorizations WHERE session_id=?1) ORDER BY n.source_seq DESC,n.id LIMIT 30")?;
    let rows = stmt
        .query_map(params![session, epoch], |r| {
            Ok(Item {
                id: r.get(0)?,
                source_seq: r.get(1)?,
                quote: r.get(2)?,
                summary: r.get(3)?,
                status: r.get(4)?,
                revision: r.get(5)?,
                created_at: r.get(6)?,
                due_at: r.get(7)?,
                asked_at: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}
#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;
