//! Host-only storage. The caller must derive the scope from an active invocation,
//! never from plugin-provided arguments. No state operation exposes a host path.

use super::{for_turn, Binding, Database, PluginManager};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::Value;

#[cfg(test)]
mod tests;

const MAX_CHANGES: usize = 64;
const MAX_BYTES: i64 = 10 * 1024 * 1024;
const MAX_KEYS: i64 = 512;
const MAX_KEY_CHARS: usize = 128;
const MAX_FILES: i64 = 256;
const MAX_NAME_BYTES: usize = 128;

#[derive(Clone, Copy)]
pub(crate) struct StateScope<'a> {
    pub(crate) session_id: &'a str,
    pub(crate) plugin_id: &'a str,
    pub(crate) expert_id: &'a str,
    pub(crate) bound_version: &'a str,
}

// The request binding is a precondition, not authority. Reuse turn admission
// against the live registry and the same database snapshot as the operation.
fn with_state<T>(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    expected: &Binding,
    behavior: TransactionBehavior,
    operation: impl FnOnce(StateScope<'_>, &Connection) -> Result<T>,
) -> Result<T> {
    let tx = Transaction::new_unchecked(db.conn(), behavior)?;
    let expert = for_turn(db, manager, id)?
        .filter(|expert| expert.execution.is_some() && &expert.binding == expected)
        .context("PERMISSION_DENIED: executable expert binding required")?;
    let scope = StateScope {
        session_id: id,
        plugin_id: &expert.binding.plugin_id,
        expert_id: &expert.binding.expert_id,
        bound_version: &expert.binding.bound_version,
    };
    let result = operation(scope, &tx)?;
    tx.commit()?;
    Ok(result)
}

pub(crate) fn state_list(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
) -> Result<Vec<String>> {
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Deferred,
        |scope, conn| {
            scope.checked(conn, TransactionBehavior::Deferred, || {
                let mut stmt = conn.prepare(
                    "SELECT key FROM session_expert_kv WHERE session_id = ?1 ORDER BY key",
                )?;
                let keys = stmt.query_map([scope.session_id], |row| row.get(0))?;
                Ok(keys.collect::<rusqlite::Result<_>>()?)
            })
        },
    )
}

pub(crate) fn state_read(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    key: &str,
) -> Result<Option<Value>> {
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Deferred,
        |scope, conn| scope.get(conn, key),
    )
}

pub(crate) fn state_batch(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    changes: &[Value],
) -> Result<()> {
    ensure!(
        changes.len() <= MAX_CHANGES,
        "LIMIT_EXCEEDED: too many expert state changes"
    );
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Immediate,
        |scope, conn| {
            for change in changes {
                let item = change
                    .as_object()
                    .filter(|obj| obj.len() == 2)
                    .context("INVALID_PARAMS: invalid expert state change")?;
                let key = item
                    .get("key")
                    .and_then(Value::as_str)
                    .context("INVALID_PARAMS: expected state key")?;
                if let Some(value) = item.get("value") {
                    scope.set(conn, key, value)?;
                } else {
                    ensure!(
                        item.get("delete").and_then(Value::as_bool) == Some(true),
                        "INVALID_PARAMS: expected state deletion"
                    );
                    scope.delete(conn, key)?;
                }
            }
            Ok(())
        },
    )
}

pub(crate) fn state_read_file(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    name: &str,
) -> Result<Option<String>> {
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Deferred,
        |scope, conn| {
            scope
                .read_file(conn, name)?
                .map(String::from_utf8)
                .transpose()
                .context("Invalid UTF-8 in expert state file")
        },
    )
}

pub(crate) fn state_write_file(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    name: &str,
    content: &str,
) -> Result<()> {
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Immediate,
        |scope, conn| scope.write_file(conn, name, content.as_bytes()),
    )
}

pub(crate) fn state_delete_file(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    name: &str,
) -> Result<()> {
    with_state(
        db,
        manager,
        id,
        binding,
        TransactionBehavior::Immediate,
        |scope, conn| scope.delete_file(conn, name).map(|_| ()),
    )
}

// Raw scope operations stay host-only; the bridge reauthorizes each request.
#[cfg_attr(not(test), allow(dead_code))]
impl StateScope<'_> {
    /// Validate on every call, in the same snapshot as the operation. Join a
    /// host transaction when present, but never commit it on the caller's behalf.
    fn checked<T>(
        &self,
        conn: &Connection,
        behavior: TransactionBehavior,
        operation: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let tx = conn
            .is_autocommit()
            .then(|| Transaction::new_unchecked(conn, behavior))
            .transpose()?;
        let authorized: bool = conn.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM session_experts e JOIN available_sessions s ON s.id = e.session_id
                WHERE e.session_id = ?1 AND e.plugin_id = ?2 AND e.expert_id = ?3
                  AND e.bound_version = ?4 AND s.deleted_at IS NULL
             )",
            params![
                self.session_id,
                self.plugin_id,
                self.expert_id,
                self.bound_version
            ],
            |row| row.get(0),
        )?;
        ensure!(
            authorized,
            "PERMISSION_DENIED: no matching live expert binding"
        );
        let result = operation()?;
        if let Some(tx) = tx {
            tx.commit()?;
        }
        Ok(result)
    }

    pub(crate) fn get(&self, conn: &Connection, key: &str) -> Result<Option<Value>> {
        validate_key(key)?;
        self.checked(conn, TransactionBehavior::Deferred, || {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT value_json FROM session_expert_kv WHERE session_id = ?1 AND key = ?2",
                    params![self.session_id, key],
                    |row| row.get(0),
                )
                .optional()?;
            Ok(raw.as_deref().map(serde_json::from_str).transpose()?)
        })
    }

    pub(crate) fn set(&self, conn: &Connection, key: &str, value: &Value) -> Result<()> {
        validate_key(key)?;
        let encoded = serde_json::to_string(value)?;
        self.checked(conn, TransactionBehavior::Immediate, || {
            self.check_quota(conn, Entry::Key(key), key.len() + encoded.len())?;
            conn.execute(
                "INSERT INTO session_expert_kv (session_id, key, value_json) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id, key) DO UPDATE SET value_json = excluded.value_json",
                params![self.session_id, key, encoded],
            )?;
            Ok(())
        })
    }

    pub(crate) fn delete(&self, conn: &Connection, key: &str) -> Result<bool> {
        validate_key(key)?;
        self.checked(conn, TransactionBehavior::Immediate, || {
            Ok(conn.execute(
                "DELETE FROM session_expert_kv WHERE session_id = ?1 AND key = ?2",
                params![self.session_id, key],
            )? != 0)
        })
    }

    pub(crate) fn list(&self, conn: &Connection) -> Result<Vec<String>> {
        self.checked(conn, TransactionBehavior::Deferred, || {
            let mut stmt = conn
                .prepare("SELECT key FROM session_expert_kv WHERE session_id = ?1 ORDER BY key")?;
            let rows = stmt.query_map([self.session_id], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub(crate) fn read_file(&self, conn: &Connection, name: &str) -> Result<Option<Vec<u8>>> {
        validate_file_name(name)?;
        self.checked(conn, TransactionBehavior::Deferred, || {
            Ok(conn
                .query_row(
                    "SELECT contents FROM session_expert_files WHERE session_id = ?1 AND name = ?2",
                    params![self.session_id, name],
                    |row| row.get(0),
                )
                .optional()?)
        })
    }

    pub(crate) fn write_file(&self, conn: &Connection, name: &str, contents: &[u8]) -> Result<()> {
        validate_file_name(name)?;
        self.checked(conn, TransactionBehavior::Immediate, || {
            self.check_quota(conn, Entry::File(name), contents.len())?;
            conn.execute(
                "INSERT INTO session_expert_files (session_id, name, contents) VALUES (?1, ?2, ?3)
                 ON CONFLICT(session_id, name) DO UPDATE SET contents = excluded.contents",
                params![self.session_id, name, contents],
            )?;
            Ok(())
        })
    }

    pub(crate) fn delete_file(&self, conn: &Connection, name: &str) -> Result<bool> {
        validate_file_name(name)?;
        self.checked(conn, TransactionBehavior::Immediate, || {
            Ok(conn.execute(
                "DELETE FROM session_expert_files WHERE session_id = ?1 AND name = ?2",
                params![self.session_id, name],
            )? != 0)
        })
    }

    pub(crate) fn list_files(&self, conn: &Connection) -> Result<Vec<String>> {
        self.checked(conn, TransactionBehavior::Deferred, || {
            let mut stmt = conn.prepare(
                "SELECT name FROM session_expert_files WHERE session_id = ?1 ORDER BY name",
            )?;
            let rows = stmt.query_map([self.session_id], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    // Exclude just the entry being replaced. IS NOT NULL retains the other
    // table in full, even when a key and a file have the same spelling.
    fn check_quota(&self, conn: &Connection, entry: Entry<'_>, bytes: usize) -> Result<()> {
        let (key, name) = match entry {
            Entry::Key(key) => (Some(key), None),
            Entry::File(name) => (None, Some(name)),
        };
        let (keys, kv_bytes): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(octet_length(key) + octet_length(value_json)), 0)
             FROM session_expert_kv WHERE session_id = ?1 AND key IS NOT ?2",
            params![self.session_id, key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let (files, file_bytes): (i64, i64) = conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(length(contents)), 0)
             FROM session_expert_files WHERE session_id = ?1 AND name IS NOT ?2",
            params![self.session_id, name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        ensure!(
            key.is_none() || keys < MAX_KEYS,
            "LIMIT_EXCEEDED: expert state key limit"
        );
        ensure!(
            name.is_none() || files < MAX_FILES,
            "LIMIT_EXCEEDED: expert state file limit"
        );
        ensure!(
            kv_bytes
                .saturating_add(file_bytes)
                .saturating_add(i64::try_from(bytes)?)
                <= MAX_BYTES,
            "LIMIT_EXCEEDED: expert state byte quota"
        );
        Ok(())
    }
}

enum Entry<'a> {
    Key(&'a str),
    File(&'a str),
}

fn validate_key(key: &str) -> Result<()> {
    ensure!(
        !key.is_empty()
            && key.chars().nth(MAX_KEY_CHARS).is_none()
            && !key.chars().any(char::is_control),
        "INVALID_ARGUMENT: invalid expert state key"
    );
    Ok(())
}

fn validate_file_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && name.len() <= MAX_NAME_BYTES
            && !name.ends_with(['.', ' '])
            && !name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            && !name.chars().any(char::is_control),
        "INVALID_ARGUMENT: invalid expert state file name"
    );
    // Win32 also treats device names with extensions and superscript digits
    // as reserved. Apply the same policy on all hosts, despite BLOB storage.
    let stem = name
        .split_once('.')
        .map_or(name, |(stem, _)| stem)
        .trim()
        .to_ascii_uppercase();
    let port = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"));
    ensure!(
        !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        ) && !matches!(
            port,
            Some(
                "0" | "1"
                    | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        ),
        "INVALID_ARGUMENT: reserved expert state file name"
    );
    Ok(())
}
