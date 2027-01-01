//! Promoted one-shot intentions, separate from immutable candidate proposals.
use super::{Connection, Context, Path, Result};
use rusqlite::params;
use serde::Serialize;

#[path = "natural_follow_up_schedule.rs"]
pub(crate) mod schedule;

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
 message_id TEXT NOT NULL UNIQUE,
 target_date TEXT, time_zone TEXT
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
CREATE TRIGGER IF NOT EXISTS natural_follow_up_revoke AFTER UPDATE ON assistant_follow_up_authorizations
 WHEN NEW.enabled=0 OR OLD.revision!=NEW.revision BEGIN
 UPDATE assistant_natural_follow_ups SET status='cancelled', revision=revision+1
 WHERE session_id=OLD.session_id AND status='waiting';
END;
CREATE TABLE IF NOT EXISTS assistant_natural_follow_up_evidence (
 item_id TEXT NOT NULL REFERENCES assistant_natural_follow_ups(id) ON DELETE CASCADE,
 source_seq INTEGER NOT NULL, quote TEXT NOT NULL, created_at INTEGER NOT NULL,
 time_zone TEXT, PRIMARY KEY(item_id,source_seq)
);
CREATE INDEX IF NOT EXISTS natural_follow_up_evidence_source
 ON assistant_natural_follow_up_evidence(source_seq);
-- Intentionally no content, session/item/message identity, or cascading FK.
CREATE TABLE IF NOT EXISTS assistant_natural_follow_up_budget (
 delivered_at INTEGER PRIMARY KEY NOT NULL, local_date TEXT NOT NULL, time_zone TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS natural_follow_up_source_deleted AFTER DELETE ON owner_inputs BEGIN
 UPDATE assistant_natural_follow_ups SET status='cancelled', revision=revision+1
 WHERE session_id=OLD.session_id AND status='waiting' AND
 (source_seq=OLD.seq OR id IN (SELECT item_id FROM assistant_natural_follow_up_evidence WHERE source_seq=OLD.seq));
END;
"#;
pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 46 | 47) {
        return Ok(());
    }
    let has_schedule: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('assistant_natural_follow_ups') WHERE name='target_date')", [], |r| r.get(0))?;
    let has_zone: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('owner_inputs') WHERE name='received_time_zone')", [], |r| r.get(0))?;
    if has_schedule && has_zone && matches!(version, 29 | 30) {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_natural_follow_ups' AND type='table')",[],|r|r.get(0))?;
    if exists && !has_schedule {
        tx.execute_batch(
            "ALTER TABLE assistant_natural_follow_ups ADD COLUMN target_date TEXT;
          ALTER TABLE assistant_natural_follow_ups ADD COLUMN time_zone TEXT;",
        )?;
        // Null schedule metadata preserves the original same-day-only v47 window.
        // Missing receipt attestation still cannot create or reschedule a dated item.
    }
    if !has_zone {
        tx.execute_batch("ALTER TABLE owner_inputs ADD COLUMN received_time_zone TEXT;")?;
    }
    tx.execute_batch("DROP TRIGGER IF EXISTS natural_follow_up_new_input; DROP TRIGGER IF EXISTS natural_follow_up_source_deleted;")?;
    tx.execute_batch(SCHEMA).with_context(|| {
        format!(
            "add dated natural follow-ups; backup {} remains",
            backup.display()
        )
    })?;
    // Preserve v47 successful delivery evidence independently of later history deletion.
    let times: Vec<i64> = tx
        .prepare("SELECT delivered_at FROM assistant_natural_follow_up_deliveries")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for time in times {
        if let Some(date) = schedule::local_date(time) {
            tx.execute("INSERT OR IGNORE INTO assistant_natural_follow_up_budget(delivered_at,local_date,time_zone) VALUES(?1,?2,?3)",params![time,date,schedule::local_zone().unwrap_or_else(||"unknown-legacy-zone".into())])?;
        }
    }
    if matches!(version, 46 | 47) {
        tx.pragma_update(None, "user_version", 48)?;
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_date: Option<String>,
    pub window_ends_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}
pub(crate) fn items(conn: &Connection, session: &str, epoch: i64) -> Result<Vec<Item>> {
    let mut stmt=conn.prepare("SELECT n.id,n.source_seq,n.quote,n.summary,n.status,n.revision,n.created_at,n.due_at,n.asked_at,n.target_date,n.expires_at,n.time_zone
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
                target_date: r.get(9)?,
                window_ends_at: r.get(10)?,
                time_zone: r.get(11)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}
#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;

pub(crate) type Evidence = (i64, String, i64, Option<String>);

/// Evidence is bounded per item, and includes both the original and every affecting correction.
pub(crate) fn evidence(conn: &Connection, item: &Item) -> Result<Vec<Evidence>> {
    let mut rows:Vec<_>=conn.prepare("SELECT source_seq,quote,created_at,time_zone FROM assistant_natural_follow_up_evidence WHERE item_id=?1 ORDER BY source_seq")?
        .query_map([&item.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?.collect::<rusqlite::Result<_>>()?;
    if rows.is_empty() {
        rows.push((item.source_seq, item.quote.clone(), item.created_at, None));
    }
    Ok(rows)
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RateLimit {
    pub daily_limit: i64,
    pub min_gap_minutes: i64,
    pub delivered_today: i64,
    pub next_allowed_at: Option<i64>,
}
pub(crate) fn rate_limit(conn: &Connection, now: i64) -> Result<RateLimit> {
    let date = schedule::local_date(now).ok_or_else(|| anyhow::anyhow!("Invalid Host date"))?;
    let (today,last):(i64,Option<i64>)=conn.query_row("SELECT count(*) FILTER(WHERE local_date=?1),max(delivered_at) FROM assistant_natural_follow_up_budget",[date],|r|Ok((r.get(0)?,r.get(1)?)))?;
    let gap = last
        .map(|t| t.saturating_add(3_600_000))
        .filter(|t| *t > now);
    let daily = if today > 0 {
        schedule::next_day_start(now)
    } else {
        None
    };
    Ok(RateLimit {
        daily_limit: 1,
        min_gap_minutes: 60,
        delivered_today: today,
        next_allowed_at: gap.into_iter().chain(daily).max(),
    })
}
/// Called under the delivery's Immediate writer transaction. A rollback releases this reservation.
pub(crate) fn reserve_budget(conn: &Connection, now: i64) -> Result<()> {
    let rate = rate_limit(conn, now)?;
    anyhow::ensure!(
        rate.delivered_today == 0 && rate.next_allowed_at.is_none_or(|t| t <= now),
        "Natural follow-up rate budget unavailable"
    );
    let zone =
        schedule::local_zone().ok_or_else(|| anyhow::anyhow!("Host time zone unavailable"))?;
    conn.execute("INSERT INTO assistant_natural_follow_up_budget(delivered_at,local_date,time_zone) VALUES(?1,?2,?3)",params![now,schedule::local_date(now),zone])?;
    Ok(())
}

/// Idempotent retirement of processing state only. History, evidence and budget stay intact.
pub(crate) fn retire(conn: &Connection, session: Option<&str>) -> Result<()> {
    conn.execute("UPDATE assistant_follow_up_authorizations SET enabled=0,revision=revision+1 WHERE enabled=1 AND (?1 IS NULL OR session_id=?1)",[session])?;
    conn.execute("UPDATE assistant_natural_follow_ups SET status='cancelled',revision=revision+1 WHERE status='waiting' AND (?1 IS NULL OR session_id=?1)",[session])?;
    conn.execute(
        "DELETE FROM assistant_follow_up_cursors WHERE ?1 IS NULL OR session_id=?1",
        [session],
    )?;
    Ok(())
}
/// Back up v48 before revoking legacy consent. Team previews retain their version stamp.
pub(super) fn migrate_retirement(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 48) {
        return Ok(());
    }
    if matches!(version, 29 | 30) {
        let active: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM assistant_follow_up_authorizations WHERE enabled=1) OR EXISTS(SELECT 1 FROM assistant_natural_follow_ups WHERE status='waiting') OR EXISTS(SELECT 1 FROM assistant_follow_up_cursors)",[],|r|r.get(0))?;
        if !active {
            return Ok(());
        }
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    retire(&tx, None).with_context(|| {
        format!(
            "retire legacy follow-ups; backup {} remains",
            backup.display()
        )
    })?;
    if version == 48 {
        tx.pragma_update(None, "user_version", 49)?;
    }
    tx.commit()?;
    Ok(())
}
