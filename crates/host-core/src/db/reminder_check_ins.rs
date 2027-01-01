//! A receipt is also a check-in version when its compare-and-set succeeded.
//! Conflicts have no revision, but still bind the request ID to its payload.
use super::migrations::verify_migration_backup;
use super::{
    create_migration_backup, migration_backup_path, now_ms, Connection, Context, Path, Result,
};
use super::{reminder_series::Enrollment, reminder_settings::Settings};
use anyhow::ensure;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS assistant_reminder_check_ins (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    checked INTEGER NOT NULL CHECK(checked IN (0,1)),
    expected_revision INTEGER NOT NULL CHECK(expected_revision >= 0),
    revision INTEGER CHECK(revision = expected_revision + 1),
    checked_at INTEGER NOT NULL,
    action TEXT NOT NULL DEFAULT 'check',
    follow_up TEXT,
    PRIMARY KEY(session_id, request_id),
    UNIQUE(message_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_reminder_check_ins_snapshot
    ON assistant_reminder_check_ins(session_id, message_id, revision DESC)
    WHERE revision IS NOT NULL;";

// The index insert and its chat receipt commit together. Keep the receipt
// even if the user later removes the follow-up from the transcript.
const CHAT_RECEIPT: &str = "
CREATE TRIGGER IF NOT EXISTS assistant_follow_up_chat_receipt
AFTER INSERT ON messages
WHEN NEW.role='assistant' AND NEW.id GLOB 'assistant-followup:[12]:?*'
BEGIN
    UPDATE assistant_reminder_check_ins SET action='chat:' || substr(NEW.id,20,1)
    WHERE session_id=NEW.session_id
      AND message_id='assistant-reminder:' || substr(NEW.id,22)
      AND action='pending:' || substr(NEW.id,20,1);
END;";

pub(super) fn reminder_backup(
    conn: &Connection,
    path: &Path,
    version: i64,
) -> Result<std::path::PathBuf> {
    let existing = migration_backup_path(path, version);
    if existing.exists() && verify_migration_backup(&existing, version).is_ok() {
        Ok(existing)
    } else {
        create_migration_backup(conn, path, version)
    }
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if !matches!(
        version,
        29 | 30 | 39 | 40 | 41 | 42 | 43 | 44 | 45 | 46 | 47 | 48
    ) {
        return Ok(());
    }
    // Team previews keep their identifying version and first verified backup.
    // An earlier development build of v40 already stored check-in receipts.
    let (exists, has_policy): (bool, bool) = conn.query_row(
        "SELECT count(*)>0, count(*) FILTER (WHERE name='follow_up')>0
         FROM pragma_table_info('assistant_reminder_check_ins')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if version != 39 && has_policy {
        conn.execute_batch(CHAT_RECEIPT)?;
        return Ok(());
    }
    let backup = reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(SCHEMA).with_context(|| {
        format!(
            "add reminder check-ins; backup {} remains",
            backup.display()
        )
    })?;
    if exists && !has_policy {
        tx.execute_batch(
            "ALTER TABLE assistant_reminder_check_ins ADD COLUMN action TEXT NOT NULL DEFAULT 'check';
             ALTER TABLE assistant_reminder_check_ins ADD COLUMN follow_up TEXT;",
        ).context("extend existing reminder receipts")?;
    }
    tx.execute_batch(CHAT_RECEIPT)?;
    if version == 39 {
        tx.pragma_update(None, "user_version", 40)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit reminder check-ins; backup {} remains",
            backup.display()
        )
    })
}

/// A transcript rewrite deletes and recreates even the surviving message rows.
/// Keep their receipts within this transaction only; real deletes still cascade.
pub(crate) fn preserve_during_reindex(
    tx: &Transaction<'_>,
    session_id: &str,
    rebuild: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let any: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM assistant_reminder_check_ins WHERE session_id=?1)",
        [session_id],
        |row| row.get(0),
    )?;
    if !any {
        return rebuild();
    }
    tx.execute(
        "CREATE TEMP TABLE reindex_check_ins AS SELECT * FROM assistant_reminder_check_ins WHERE session_id=?1",
        [session_id],
    )?;
    rebuild()?;
    tx.execute_batch(
        "INSERT INTO assistant_reminder_check_ins
         SELECT c.* FROM temp.reindex_check_ins c
         JOIN messages m ON m.id=c.message_id AND m.session_id=c.session_id AND m.role='assistant';
         UPDATE assistant_reminder_check_ins AS c SET action='chat:' || substr(action,9)
         WHERE c.action IN ('pending:1','pending:2')
           AND c.session_id IN (SELECT session_id FROM temp.reindex_check_ins)
           AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id=c.session_id
                       AND m.role='assistant' AND m.id='assistant-followup:' || substr(c.action,9)
                           || ':' || substr(c.message_id,20));
         DROP TABLE temp.reindex_check_ins;",
    )?;
    Ok(())
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Status {
    Active,
    Muted,
    Finished,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct FollowUp {
    status: Status,
    next_at: i64,
    final_at: i64,
    cutoff_at: i64,
    sent: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rounds: Option<u8>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    skipped_first: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    time_zone: Option<String>,
}

impl FollowUp {
    fn stop(&mut self, status: Status) {
        self.status = status;
        self.next_at = 0;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    configurable: bool,
    message_id: String,
    checked: bool,
    revision: i64,
    checked_at: i64,
    skipped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    follow_up: Option<FollowUp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending_round: Option<u8>,
}

impl Entry {
    pub(crate) fn allows_append(&self, revision: i64, round: u8, now: i64) -> bool {
        self.revision == revision
            && !self.checked
            && self.pending_round == Some(round)
            && self.follow_up.as_ref().is_some_and(|policy| {
                now < policy.cutoff_at
                    && match round {
                        1 => {
                            matches!(policy.status, Status::Active)
                                && now < policy.final_at
                                && policy.sent == 1
                        }
                        2 => matches!(policy.status, Status::Finished),
                        _ => false,
                    }
            })
    }
}

// Drive from the live session index. The partial snapshot index finds one
// latest applied receipt per reminder without scanning conflict history.
const LIVE: &str = "SELECT m.id, COALESCE(c.checked, 0), COALESCE(c.revision, 0),
                           COALESCE(c.checked_at, 0), c.follow_up,
                           CASE c.action WHEN 'pending:1' THEN 1 WHEN 'pending:2' THEN 2 END,
                           COALESCE(c.action='skip', 0)
     FROM messages m
     JOIN available_sessions s ON s.id=m.session_id AND s.deleted_at IS NULL
     LEFT JOIN assistant_reminder_check_ins c ON c.rowid=(
         SELECT r.rowid FROM assistant_reminder_check_ins r
         WHERE r.session_id=m.session_id AND r.message_id=m.id AND r.revision IS NOT NULL
         ORDER BY r.revision DESC LIMIT 1
     )
     WHERE m.session_id=?1 AND m.role='assistant' AND m.id GLOB 'assistant-reminder:?*'";

fn read_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    let policy: Option<String> = row.get(4)?;
    let follow_up = policy
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|err| {
            rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(err))
        })?;
    Ok(Entry {
        configurable: true,
        message_id: row.get(0)?,
        checked: row.get(1)?,
        revision: row.get(2)?,
        checked_at: row.get(3)?,
        follow_up,
        pending_round: row.get(5)?,
        skipped: row.get(6)?,
    })
}

pub(crate) fn snapshot(conn: &Connection, session_id: &str) -> Result<Vec<Entry>> {
    let mut stmt = conn.prepare_cached(&format!("{LIVE} ORDER BY m.id"))?;
    let rows = stmt.query_map([session_id], read_entry)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn current(tx: &Transaction<'_>, session_id: &str, message_id: &str) -> Result<Entry> {
    tx.prepare_cached(&format!("{LIVE} AND m.id=?2"))?
        .query_row([session_id, message_id], read_entry)
        .optional()?
        .context("NOT_FOUND: reminder message not found in session")
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Action {
    #[serde(skip)]
    Check {
        checked: bool,
    },
    Start {
        now: i64,
        next_at: i64,
        final_at: i64,
        cutoff_at: i64,
        #[serde(default, deserialize_with = "Settings::supplied")]
        settings: Option<Settings>,
    },
    Skip {
        now: i64,
    },
    Mute {
        now: i64,
    },
    Snooze {
        now: i64,
        next_at: i64,
    },
}

pub(crate) fn safe_number(n: i64) -> bool {
    (0..=9_007_199_254_740_991).contains(&n)
}

impl Action {
    // A retry can be rescheduled by Main. Only the intent, not the execution
    // clock or absolute schedule, belongs to the idempotency key.
    fn fingerprint(&self) -> Result<(&'static str, Option<bool>, Option<Settings>)> {
        match *self {
            Self::Check { checked } => Ok(("check", Some(checked), None)),
            Self::Start {
                now,
                next_at,
                final_at,
                cutoff_at,
                settings,
            } if [now, next_at, final_at, cutoff_at]
                .into_iter()
                .all(safe_number) =>
            {
                if let Some(settings) = settings {
                    ensure!(
                        settings.schedule(now) == [next_at, final_at, cutoff_at],
                        "INVALID_PARAMS: follow-up schedule does not match settings"
                    );
                }
                Ok(("start", None, settings))
            }
            Self::Skip { now } if safe_number(now) => Ok(("skip", None, None)),
            Self::Mute { now } if safe_number(now) => Ok(("mute", None, None)),
            Self::Snooze { now, next_at } if safe_number(now) && safe_number(next_at) => {
                Ok(("snooze", None, None))
            }
            _ => anyhow::bail!("INVALID_PARAMS: invalid reminder time"),
        }
    }

    fn update(&self, entry: &mut Entry) -> Result<()> {
        match *self {
            Self::Check { checked } => {
                ensure!(
                    checked || !entry.skipped,
                    "INVALID_PARAMS: skipped reminder is not checked"
                );
                entry.checked = checked;
                entry.checked_at = now_ms();
                if checked {
                    if let Some(policy) = &mut entry.follow_up {
                        policy.stop(Status::Finished);
                    }
                }
            }
            Self::Start {
                now,
                next_at,
                final_at,
                cutoff_at,
                settings,
            } => {
                ensure!(
                    !entry.checked && !entry.skipped && entry.follow_up.is_none(),
                    "INVALID_PARAMS: cannot start follow-up"
                );
                ensure!(
                    now < next_at
                        && (settings.is_some() || next_at < final_at)
                        && final_at < cutoff_at
                        && cutoff_at - now <= 86_400_000,
                    "INVALID_PARAMS: invalid follow-up schedule"
                );
                entry.follow_up = Some(FollowUp {
                    status: Status::Active,
                    next_at,
                    final_at,
                    cutoff_at,
                    sent: 0,
                    skipped_first: false,
                    rounds: settings.map(|s| s.rounds),
                    time_zone: None,
                });
            }
            Self::Skip { .. } => {
                ensure!(
                    !entry.checked && !entry.skipped,
                    "INVALID_PARAMS: cannot skip reminder"
                );
                // Replacing the latest action also invalidates any reserved append.
                if let Some(policy) = &mut entry.follow_up {
                    policy.stop(Status::Finished);
                }
            }
            Self::Mute { .. } | Self::Snooze { .. } => {
                let policy = entry
                    .follow_up
                    .as_mut()
                    .filter(|p| p.status == Status::Active)
                    .context("INVALID_PARAMS: follow-up is not active")?;
                if let Self::Snooze { now, next_at } = *self {
                    ensure!(
                        now < next_at && next_at < policy.cutoff_at,
                        "INVALID_PARAMS: invalid snooze time"
                    );
                    policy.next_at = next_at;
                } else {
                    policy.stop(Status::Muted);
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Outcome {
    Applied,
    Conflict,
    Replayed,
}

enum Origin<'a> {
    Automatic(&'a str),
    Edit(Option<Settings>),
    Internal,
}

fn record(
    tx: &Transaction<'_>,
    session_id: &str,
    request_id: &str,
    action: &str,
    expected_revision: i64,
    entry: &Entry,
    origin: Origin<'_>,
) -> Result<()> {
    let (grant_request_id, settings) = match origin {
        Origin::Automatic(id) => (Some(id), None),
        Origin::Edit(settings) => (None, settings),
        Origin::Internal => (None, None),
    };
    let revision = (entry.revision == expected_revision).then(|| entry.revision + 1);
    let policy = entry
        .follow_up
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    tx.execute(
        "INSERT INTO assistant_reminder_check_ins
         (session_id, request_id, message_id, checked, expected_revision, revision, checked_at, action, follow_up, grant_request_id, request_settings)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![session_id, request_id, entry.message_id, entry.checked, expected_revision,
                revision, entry.checked_at, action, policy, grant_request_id, settings],
    )?;
    Ok(())
}

// Only the initial version needs the grant link. Later snoozes, reservations
// and transcript reindexing retain that receipt until the source is deleted.
pub(super) fn enroll(
    tx: &Transaction<'_>,
    input: &Enrollment,
    grant_request_id: &str,
    settings: Settings,
    mut entry: Entry,
) -> Result<bool> {
    let [next_at, final_at, cutoff_at] = settings.schedule(input.delivered_at);
    if entry.revision != 0 || input.now >= cutoff_at || !safe_number(cutoff_at) {
        return Ok(false);
    }
    entry.follow_up = Some(FollowUp {
        status: Status::Active,
        next_at,
        final_at,
        cutoff_at,
        rounds: (settings.rounds == 1).then_some(1),
        sent: 0,
        skipped_first: false,
        time_zone: Some(input.time_zone.clone()),
    });
    let key = format!("enroll:{}", entry.message_id);
    record(
        tx,
        &input.session_id,
        &key,
        "enroll",
        0,
        &entry,
        Origin::Automatic(grant_request_id),
    )?;
    Ok(true)
}

pub(super) fn revoke(tx: &Transaction<'_>, session_id: &str, grant_request_id: &str) -> Result<()> {
    let mut stmt = tx.prepare_cached(&format!(
        "{LIVE} AND m.id IN (
        SELECT message_id FROM assistant_reminder_check_ins
        WHERE session_id=?1 AND grant_request_id=?2)"
    ))?;
    let entries = stmt
        .query_map([session_id, grant_request_id], read_entry)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for mut entry in entries {
        let Some(policy) = &mut entry.follow_up else {
            continue;
        };
        // A claimed final round is already finished but still permits append.
        if policy.status == Status::Active || entry.pending_round.is_some() {
            policy.stop(Status::Finished);
            let key = format!("revoke:{}:{}", entry.message_id, entry.revision);
            record(
                tx,
                session_id,
                &key,
                "revoke",
                entry.revision,
                &entry,
                Origin::Internal,
            )?;
        }
    }
    Ok(())
}

pub(crate) fn apply(
    tx: &Transaction<'_>,
    session_id: &str,
    request_id: &str,
    expected_revision: i64,
    action: Action,
    mut entry: Entry,
) -> Result<Outcome> {
    let (kind, checked, settings) = action.fingerprint()?;
    let previous = tx.query_row(
        "SELECT message_id=?3 AND action=?4 AND expected_revision=?5 AND (?6 IS NULL OR checked=?6) AND request_settings IS ?7
         FROM assistant_reminder_check_ins WHERE session_id=?1 AND request_id=?2",
        params![session_id, request_id, entry.message_id, kind, expected_revision, checked, settings],
        |row| row.get::<_, bool>(0),
    ).optional()?;
    if let Some(matches) = previous {
        ensure!(
            matches,
            "IDEMPOTENCY_CONFLICT: requestId was used for another reminder payload"
        );
        return Ok(Outcome::Replayed);
    }
    let outcome = if entry.revision == expected_revision {
        action.update(&mut entry)?;
        Outcome::Applied
    } else {
        // Even a conflict binds the requested check value, not the live value.
        if let Some(checked) = checked {
            entry.checked = checked;
        }
        Outcome::Conflict
    };
    record(
        tx,
        session_id,
        request_id,
        kind,
        expected_revision,
        &entry,
        Origin::Edit(settings),
    )?;
    Ok(outcome)
}

#[derive(Default, Serialize)]
pub(crate) struct Claim {
    #[serde(skip_serializing_if = "Option::is_none")]
    round: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<i64>,
}

pub(crate) fn claim(
    tx: &Transaction<'_>,
    session_id: &str,
    expected_revision: i64,
    now: i64,
    mut entry: Entry,
) -> Result<Claim> {
    let Some(policy) = &mut entry.follow_up else {
        return Ok(Claim::default());
    };
    if entry.revision != expected_revision
        || entry.checked
        || policy.status != Status::Active
        || now < policy.next_at
    {
        return Ok(Claim::default());
    }
    let round = if now >= policy.cutoff_at {
        policy.stop(Status::Finished);
        None
    } else {
        // After one reservation, even a snooze to before finalAt is round 2.
        // A late first wake-up skips round 1 without counting it as sent.
        // A single slot always uses the final message ID, even when moved earlier.
        let single = policy.rounds == Some(1);
        let terminal = single || policy.sent > 0 || now >= policy.final_at;
        policy.skipped_first = !single && terminal && policy.sent == 0;
        policy.sent += 1;
        if terminal {
            policy.stop(Status::Finished);
            Some(2)
        } else {
            policy.next_at = policy.final_at;
            Some(1)
        }
    };
    // Only the latest applied revision can repair a missing chat append.
    // Legacy 'claim' rows are deliberately not replayed.
    let action = match round {
        Some(1) => "pending:1",
        Some(2) => "pending:2",
        _ => "expired",
    };
    let key = format!("claim:{}:{}", entry.message_id, expected_revision);
    record(
        tx,
        session_id,
        &key,
        action,
        expected_revision,
        &entry,
        Origin::Internal,
    )?;
    Ok(Claim {
        round,
        revision: Some(expected_revision + 1),
    })
}
