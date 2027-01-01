//! Short-lock preparation/commit around DB-free blocking file work.
use super::{check_active, failed, file_scan, invalid, AppState, JsonRpcError};
use crate::{
    db::Database,
    transcripts::{self, observation::Observation},
};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

type CacheRow = Option<(String, String)>;
pub(super) struct Prepared {
    session: String,
    method: String,
    input: Value,
    path: PathBuf,
    current: CacheRow,
    observation: Observation,
    payload: Option<String>,
}
pub(super) struct Scanned {
    prepared: Prepared,
    output: Value,
    next_revision: Option<String>,
}
fn current(db: &Database, session: &str, input: &Value) -> Result<CacheRow, JsonRpcError> {
    db.conn().query_row(
        "SELECT revision,payload FROM context_strategy_cache WHERE session_id=?1 AND plugin_id=?2 AND strategy_id=?3 AND api_version=1",
        params![session, input["pluginId"].as_str().ok_or_else(invalid)?, input["strategyId"].as_str().ok_or_else(invalid)?],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    ).optional().map_err(failed)
}

// Serialize/validate extension-owned JSON outside AppState too.
pub(super) fn payload(method: &str, input: &Value) -> Result<Option<String>, JsonRpcError> {
    if method == "contextStrategy.history"
        && input.get("beforeItemId").is_some_and(|v| !v.is_string())
    {
        return Err(invalid());
    }
    if method != "contextStrategy.write" {
        return Ok(None);
    }
    let values = input["values"].as_object().ok_or_else(invalid)?;
    if values.len() > 128
        || values
            .iter()
            .any(|(k, v)| k.is_empty() || k.len() > 128 || !v.is_string())
    {
        return Err(invalid());
    }
    let payload = serde_json::to_string(values).map_err(failed)?;
    if payload.len() > 256 * 1024 {
        return Err(invalid());
    }
    Ok(Some(payload))
}
pub(super) fn prepare(
    state: &AppState,
    method: &str,
    input: Value,
    payload: Option<String>,
) -> Result<Prepared, JsonRpcError> {
    let session = check_active(state, &input)?.to_owned();
    let path = transcripts::transcript_path(state.db.data_dir(), &session).map_err(failed)?;
    let current = current(&state.db, &session, &input)?;
    let observation = Observation::begin(&path);
    Ok(Prepared {
        session,
        method: method.to_owned(),
        input,
        path,
        current,
        observation,
        payload,
    })
}

pub(super) fn work(prepared: Prepared, cancelled: &AtomicBool) -> Result<Scanned, JsonRpcError> {
    let snapshot = file_scan::scan(
        &prepared.path,
        prepared.method == "contextStrategy.history",
        prepared.input["beforeItemId"].as_str(),
        cancelled,
        &prepared.observation,
    )?;
    let effective = prepared
        .current
        .as_ref()
        .filter(|(revision, _)| revision.starts_with(&snapshot.prefix));
    let revision = effective.map_or(snapshot.prefix.as_str(), |(revision, _)| revision.as_str());
    let mut next_revision = None;
    let output = match prepared.method.as_str() {
        "contextStrategy.history" => snapshot.page.ok_or_else(invalid)?,
        "contextStrategy.read" => {
            let values: Value =
                serde_json::from_str(effective.map_or("{}", |(_, payload)| payload.as_str()))
                    .map_err(failed)?;
            json!({"history":snapshot.history,"revision":revision,"values":values})
        }
        "contextStrategy.validate" | "contextStrategy.write" => {
            if prepared.input["history"] != snapshot.history
                || prepared.input["revision"] != revision
            {
                return Err(invalid());
            }
            if prepared.method == "contextStrategy.write" {
                next_revision = Some(format!("{}{}", snapshot.prefix, uuid::Uuid::new_v4()));
            }
            json!({"ok":true})
        }
        _ => return Err(invalid()),
    };
    Ok(Scanned {
        prepared,
        output,
        next_revision,
    })
}

pub(super) fn finish(state: &AppState, scanned: Scanned) -> Result<Value, JsonRpcError> {
    let prepared = scanned.prepared;
    check_active(state, &prepared.input)?;
    // Even read/history cannot disclose a stale snapshot after a competing
    // cache operation. Compare the raw row, not just its checkpoint prefix.
    if current(&state.db, &prepared.session, &prepared.input)? != prepared.current {
        return Err(invalid());
    }
    prepared.observation.commit(|| {
        if let Some(revision) = scanned.next_revision {
            let written = state.db.conn().execute(
                "INSERT OR REPLACE INTO context_strategy_cache(session_id,plugin_id,strategy_id,api_version,revision,payload) VALUES (?1,?2,?3,1,?4,?5)",
                params![prepared.session, prepared.input["pluginId"].as_str().ok_or_else(invalid)?,
                    prepared.input["strategyId"].as_str().ok_or_else(invalid)?, revision, prepared.payload.ok_or_else(invalid)?],
            ).map_err(failed)?;
            if written != 1 { return Err(invalid()); }
        }
        Ok(scanned.output)
    }).ok_or_else(invalid)?
}
