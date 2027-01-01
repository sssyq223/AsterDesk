//! Session-scoped series receipts double as immutable grant revisions. A
//! disabled revision remains authoritative until an explicit new opt-in.
use super::{
    reminder_check_ins::{self, Entry, Outcome},
    reminder_settings::Settings,
    Connection, Context, Path, Result,
};
use anyhow::ensure;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS assistant_reminder_series (
            session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            request_id TEXT NOT NULL,
            series_id TEXT NOT NULL,
            expected_revision INTEGER NOT NULL CHECK(expected_revision >= 0),
            revision INTEGER CHECK(revision = expected_revision + 1),
            enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
            from_due_at INTEGER NOT NULL,
            time_zone TEXT NOT NULL,
            PRIMARY KEY(session_id, request_id),
            UNIQUE(session_id, series_id, revision)
        );",
    )?;
    if !has_grant_link(tx)? {
        tx.execute_batch(
            "ALTER TABLE assistant_reminder_check_ins ADD COLUMN grant_request_id TEXT;",
        )?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_reminder_enrollments
        ON assistant_reminder_check_ins(session_id, grant_request_id, message_id)
        WHERE grant_request_id IS NOT NULL;",
    )?;
    Ok(())
}

fn has_grant_link(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('assistant_reminder_check_ins')
        WHERE name='grant_request_id')",
        [],
        |r| r.get(0),
    )?)
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    match version {
        40 => (),
        29 | 30 if !has_grant_link(conn)? => (),
        _ => return Ok(()),
    }
    let backup = reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    initialize(&tx)
        .with_context(|| format!("add reminder series; backup {} remains", backup.display()))?;
    if version == 40 {
        tx.pragma_update(None, "user_version", 41)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit reminder series; backup {} remains",
            backup.display()
        )
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Policy {
    series_id: String,
    revision: i64,
    enabled: bool,
    from_due_at: i64,
    time_zone: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    settings: Option<Settings>,
    #[serde(skip)]
    request_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Edit {
    pub session_id: String,
    pub series_id: String,
    pub expected_revision: i64,
    pub request_id: String,
    pub enabled: bool,
    pub from_due_at: i64,
    pub time_zone: String,
    #[serde(default, deserialize_with = "Settings::supplied")]
    settings: Option<Settings>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Enrollment {
    pub session_id: String,
    pub series_id: String,
    pub expected_revision: i64,
    pub message_id: String,
    pub due_at: i64,
    pub delivered_at: i64,
    pub now: i64,
    pub time_zone: String,
}

const POLICIES: &str =
    "SELECT series_id,revision,enabled,from_due_at,time_zone,request_id,request_settings
    FROM assistant_reminder_series WHERE session_id=?1 AND revision IS NOT NULL";

fn read_policy(row: &rusqlite::Row<'_>) -> rusqlite::Result<Policy> {
    let enabled = row.get(2)?;
    let settings: Option<Settings> = row.get(6)?;
    Ok(Policy {
        series_id: row.get(0)?,
        revision: row.get(1)?,
        enabled,
        settings: enabled.then(|| settings.unwrap_or_default()),
        from_due_at: row.get(3)?,
        time_zone: row.get(4)?,
        request_id: row.get(5)?,
    })
}

pub(crate) fn policies(conn: &Connection, session_id: &str) -> Result<Vec<Policy>> {
    let mut stmt = conn.prepare_cached(&format!(
        "{POLICIES}
        AND EXISTS (SELECT 1 FROM available_sessions WHERE id=?1 AND deleted_at IS NULL)
        AND (series_id,revision) IN (SELECT series_id, MAX(revision) FROM assistant_reminder_series
            WHERE session_id=?1 AND revision IS NOT NULL GROUP BY series_id)
        ORDER BY series_id"
    ))?;
    let rows = stmt.query_map([session_id], read_policy)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn current(tx: &Transaction<'_>, session: &str, series: &str) -> Result<Option<Policy>> {
    Ok(tx
        .prepare_cached(&format!(
            "{POLICIES} AND series_id=?2 ORDER BY revision DESC LIMIT 1"
        ))?
        .query_row([session, series], read_policy)
        .optional()?)
}

pub(crate) fn apply(tx: &Transaction<'_>, edit: &Edit) -> Result<Outcome> {
    ensure!(
        edit.enabled || edit.settings.is_none(),
        "INVALID_PARAMS: settings require enabled policy"
    );
    let session = &edit.session_id;
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM available_sessions WHERE id=?1 AND deleted_at IS NULL)",
        [session],
        |r| r.get(0),
    )?;
    ensure!(active, "NOT_FOUND: session not found");
    let previous = tx
        .query_row(
            "SELECT series_id=?3 AND expected_revision=?4 AND enabled=?5
        AND from_due_at=?6 AND time_zone=?7 AND request_settings IS ?8 FROM assistant_reminder_series
        WHERE session_id=?1 AND request_id=?2",
            params![
                session,
                edit.request_id,
                edit.series_id,
                edit.expected_revision,
                edit.enabled,
                edit.from_due_at,
                edit.time_zone,
                edit.settings
            ],
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    if let Some(matches) = previous {
        ensure!(
            matches,
            "IDEMPOTENCY_CONFLICT: requestId was used for another series payload"
        );
        return Ok(Outcome::Replayed);
    }
    let latest = current(tx, session, &edit.series_id)?;
    let revision = latest.as_ref().map_or(0, |p| p.revision);
    let applied = revision == edit.expected_revision;
    if applied {
        if let Some(grant) = latest.filter(|p| p.enabled) {
            if edit.enabled {
                ensure!(
                    edit.settings.is_some() && edit.settings != grant.settings,
                    "INVALID_PARAMS: replacement requires different settings"
                );
            } else {
                ensure!(
                    grant.from_due_at == edit.from_due_at && grant.time_zone == edit.time_zone,
                    "INVALID_PARAMS: disable must match current grant"
                );
            }
            reminder_check_ins::revoke(tx, session, &grant.request_id)?;
        } else {
            ensure!(edit.enabled, "INVALID_PARAMS: no active grant to disable");
        }
    }
    // A conflict binds the request too: retries cannot become valid grants later.
    tx.execute(
        "INSERT INTO assistant_reminder_series
        (session_id,request_id,series_id,expected_revision,enabled,from_due_at,time_zone,request_settings,revision)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            session,
            edit.request_id,
            edit.series_id,
            edit.expected_revision,
            edit.enabled,
            edit.from_due_at,
            edit.time_zone,
            edit.settings,
            applied.then_some(revision + 1)
        ],
    )?;
    Ok(if applied {
        Outcome::Applied
    } else {
        Outcome::Conflict
    })
}

pub(crate) fn enroll(tx: &Transaction<'_>, input: &Enrollment, entry: Entry) -> Result<bool> {
    let Some(grant) = current(tx, &input.session_id, &input.series_id)? else {
        return Ok(false);
    };
    let Some(settings) = grant.settings else {
        return Ok(false);
    };
    if grant.revision != input.expected_revision
        || grant.time_zone != input.time_zone
        || input.due_at < grant.from_due_at
        || input.due_at > input.delivered_at
        || input.delivered_at > input.now
    {
        return Ok(false);
    }
    reminder_check_ins::enroll(tx, input, &grant.request_id, settings, entry)
}
