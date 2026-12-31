//! The request stores the explicit relative settings, not a derived absolute
//! schedule. NULL preserves legacy fingerprints, including conflict receipts.
use super::{reminder_check_ins::reminder_backup, Connection, Context, Path, Result};
use rusqlite::{
    types::{FromSql, FromSqlError, FromSqlResult, ToSqlOutput, ValueRef},
    ToSql, Transaction,
};
use serde::{de::Error, Deserialize, Deserializer, Serialize};
use serde_json::Value;

const TABLES: [&str; 2] = ["assistant_reminder_series", "assistant_reminder_check_ins"];

fn has_settings(conn: &Connection, table: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='request_settings')",
        [table],
        |row| row.get(0),
    )?)
}

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    for table in TABLES {
        if !has_settings(tx, table)? {
            tx.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN request_settings TEXT;"
            ))?;
        }
    }
    Ok(())
}

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    match version {
        41 => (),
        29 | 30 if !has_settings(conn, TABLES[0])? || !has_settings(conn, TABLES[1])? => (),
        _ => return Ok(()),
    }
    let backup = reminder_backup(conn, path, version)?;
    let tx = conn.unchecked_transaction()?;
    initialize(&tx)
        .with_context(|| format!("add reminder settings; backup {} remains", backup.display()))?;
    if version == 41 {
        tx.pragma_update(None, "user_version", 42)?;
    }
    tx.commit().with_context(|| {
        format!(
            "commit reminder settings; backup {} remains",
            backup.display()
        )
    })
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Settings {
    pub(super) rounds: u8,
    first_minutes: i64,
    final_minutes: i64,
    cutoff_minutes: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            rounds: 2,
            first_minutes: 30,
            final_minutes: 110,
            cutoff_minutes: 120,
        }
    }
}

impl Settings {
    fn parse(value: Value) -> serde_json::Result<Self> {
        if !value.is_object() {
            return Err(serde_json::Error::custom(
                "expected reminder settings object",
            ));
        }
        let settings: Self = serde_json::from_value(value)?;
        let Self {
            rounds,
            first_minutes,
            final_minutes,
            cutoff_minutes,
        } = settings;
        if [first_minutes, final_minutes, cutoff_minutes]
            .into_iter()
            .all(|v| (5..=720).contains(&v))
            && cutoff_minutes >= final_minutes + 5
            && match rounds {
                1 => final_minutes == first_minutes,
                2 => final_minutes >= first_minutes + 5,
                _ => false,
            }
        {
            Ok(settings)
        } else {
            Err(serde_json::Error::custom("invalid reminder settings"))
        }
    }

    // Missing means legacy. Explicit null must not opt into the default.
    pub(super) fn supplied<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Self>, D::Error> {
        Self::parse(Value::deserialize(d)?)
            .map(Some)
            .map_err(D::Error::custom)
    }

    pub(super) fn schedule(self, base: i64) -> [i64; 3] {
        [self.first_minutes, self.final_minutes, self.cutoff_minutes]
            .map(|delay| base + delay * 60_000)
    }
}

// Use a fixed field order for equality comparisons in both request logs.
impl ToSql for Settings {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        serde_json::to_string(self)
            .map(ToSqlOutput::from)
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))
    }
}

impl FromSql for Settings {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        serde_json::from_str(value.as_str()?)
            .and_then(Self::parse)
            .map_err(|err| FromSqlError::Other(Box::new(err)))
    }
}
