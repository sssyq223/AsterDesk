//! Plugin-owned, disposable context cache. Does not participate in checkpoint writes.
use super::{rpc_err, AppState, JsonRpcError};
use crate::sessions;
#[cfg(test)]
use crate::transcripts;
use serde_json::{json, Value};
mod file_scan;
mod transaction;

#[cfg(test)]
mod scan_pause;
#[cfg(test)]
mod scan_tests;
#[cfg(test)]
mod tests;

pub(super) fn validate_setting(settings: &Value) -> Result<(), JsonRpcError> {
    let Some(value) = settings.get("contextStrategy") else {
        return Ok(());
    };
    if let Some(key) = value.as_str() {
        if key == "pi-desktop"
            || key
                .strip_prefix("plugin:")
                .and_then(|key| key.split_once('/'))
                .is_some_and(|(plugin, id)| {
                    !plugin.is_empty()
                        && plugin
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                        && id.len() <= 64
                        && id.starts_with(|c: char| c.is_ascii_alphabetic())
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                })
        {
            return Ok(());
        }
    }
    Err(invalid())
}

fn invalid() -> JsonRpcError {
    rpc_err(
        1002,
        "Invalid or unavailable context strategy",
        "INVALID_PARAMS",
    )
}
fn failed(error: impl std::fmt::Display) -> JsonRpcError {
    tracing::warn!(%error, "context strategy storage failed");
    rpc_err(1000, "Context strategy storage unavailable", "INTERNAL")
}

pub(super) fn uninstall_plugin(state: &mut AppState, plugin: &str) -> Result<bool, JsonRpcError> {
    if !state.plugins.bundled_ids.contains(plugin) {
        state
            .db
            .conn()
            .execute(
                "DELETE FROM context_strategy_cache WHERE plugin_id=?1",
                [plugin],
            )
            .map_err(failed)?;
    }
    let removed = state.plugins.uninstall(plugin).map_err(failed)?;
    if removed {
        state.context_strategy_leases.remove_plugin(plugin);
    }
    Ok(removed)
}

fn authorize(state: &AppState, session: &str, params: &Value) -> Result<(), JsonRpcError> {
    let plugin = params["pluginId"].as_str().ok_or_else(invalid)?;
    let strategy = params["strategyId"].as_str().ok_or_else(invalid)?;
    // get() rechecks the live checked manifest and granted extension capability.
    let owner = state.plugins.get(plugin).ok_or_else(invalid)?;
    let summary = sessions::get_session_summary(&state.db, session)
        .map_err(failed)?
        .ok_or_else(invalid)?;
    if !owner
        .context_strategies
        .iter()
        .any(|entry| entry["id"] == strategy)
        || !owner.scope.matches(summary.project_path.as_deref())
    {
        return Err(invalid());
    }
    Ok(())
}

fn uuid(input: &Value, field: &str) -> Result<uuid::Uuid, JsonRpcError> {
    let value = input[field].as_str().ok_or_else(invalid)?;
    if value.len() != 36 {
        return Err(invalid());
    }
    uuid::Uuid::parse_str(value).map_err(|_| invalid())
}

fn generation(input: &Value, field: &str) -> Result<u64, JsonRpcError> {
    input[field]
        .as_u64()
        .filter(|value| *value > 0 && *value <= 9_007_199_254_740_991)
        .ok_or_else(invalid)
}

fn operation(input: &Value) -> Result<crate::state::OperationIdentity, JsonRpcError> {
    Ok(crate::state::OperationIdentity {
        generation: generation(input, "operationGeneration")?,
        id: uuid(input, "operationId")?,
    })
}

fn identity(params: &Value) -> Result<(&str, crate::state::LeaseIdentity), JsonRpcError> {
    let session = params["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(invalid)?;
    let lease = crate::state::LeaseIdentity {
        source_generation: generation(params, "sourceGeneration")?,
        lease_generation: generation(params, "leaseGeneration")?,
        id: uuid(params, "leaseId")?,
    };
    Ok((session, lease))
}

fn control(state: &mut AppState, method: &str, params: &Value) -> Result<Value, JsonRpcError> {
    let (session, lease) = identity(params)?;
    // Cleanup must remain possible after revocation, session deletion or selection changes.
    if method == "contextStrategy.close" {
        state.context_strategy_leases.close(session, lease);
        state.context_strategy_scans.cancel(session, lease, None);
        return Ok(json!({"ok":true}));
    }
    if method == "contextStrategy.cancel" {
        state
            .context_strategy_leases
            .cancel(session, lease, operation(params)?);
        state
            .context_strategy_scans
            .cancel(session, lease, Some(operation(params)?));
        return Ok(json!({"ok":true}));
    }
    authorize(state, session, params)?;
    let plugin = params["pluginId"].as_str().ok_or_else(invalid)?;
    let strategy = params["strategyId"].as_str().ok_or_else(invalid)?;
    if method == "contextStrategy.open" {
        let setting = state
            .db
            .get_setting("app")
            .map_err(failed)?
            .ok_or_else(invalid)?;
        if setting["contextStrategy"] != format!("plugin:{plugin}/{strategy}")
            || !state
                .context_strategy_leases
                .open(session, plugin, strategy, lease)
        {
            return Err(invalid());
        }
        return Ok(json!({"ok":true}));
    }
    let operation = operation(params)?;
    if method == "contextStrategy.begin" {
        return if state
            .context_strategy_leases
            .begin(session, plugin, strategy, lease, operation)
        {
            Ok(json!({"ok":true}))
        } else {
            Err(invalid())
        };
    }
    Err(invalid())
}

fn check_active<'a>(state: &AppState, input: &'a Value) -> Result<&'a str, JsonRpcError> {
    let (session, lease) = identity(input)?;
    authorize(state, session, input)?;
    if !state.context_strategy_leases.active(
        session,
        input["pluginId"].as_str().ok_or_else(invalid)?,
        input["strategyId"].as_str().ok_or_else(invalid)?,
        lease,
        operation(input)?,
    ) {
        return Err(invalid());
    }
    Ok(session)
}
fn ready(state: &AppState) -> Result<(), JsonRpcError> {
    if !state.handshook {
        return Err(rpc_err(1001, "handshake required", "UNAUTHORIZED"));
    }
    if state.shutting_down {
        return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
    }
    Ok(())
}
fn data_method(method: &str) -> bool {
    matches!(
        method,
        "contextStrategy.read"
            | "contextStrategy.validate"
            | "contextStrategy.write"
            | "contextStrategy.history"
    )
}

pub(super) async fn handle(
    state: &super::RequestState<AppState>,
    method: &str,
    input: Value,
) -> Result<Value, JsonRpcError> {
    if !data_method(method) {
        let mut guard = state.lock().await;
        ready(&guard)?;
        return control(&mut guard, method, &input);
    }
    let payload = transaction::payload(method, &input)?;
    let (prepared, job) = {
        let guard = state.lock().await;
        ready(&guard)?;
        let (session, lease) = identity(&input)?;
        // No blocking-pool queue or waiting scan futures. Saturation is a
        // disposable strategy failure; normal/default compaction is unchanged.
        let job = guard
            .context_strategy_scans
            .admit(session, lease, operation(&input)?)
            .map_err(|_| invalid())?;
        (transaction::prepare(&guard, method, input, payload)?, job)
    };
    let cancel = file_scan::CancelOnDrop(job.cancelled.clone());
    let flag = cancel.0.clone();
    let diagnostics = state.blocking_diagnostics();
    let worker_job = job.clone();
    let scanned = tokio::task::spawn_blocking(move || {
        // Neither AppState nor its mutex crosses into this pure file job.
        // Keep admission/diagnostics alive if the originating RPC times out.
        let (_job, _diagnostics) = (worker_job, diagnostics);
        transaction::work(prepared, &flag)
    })
    .await
    .map_err(failed)??;
    let guard = state.lock().await;
    ready(&guard)?;
    // Live session/plugin/scope/declaration/lease/op + exact cache row and
    // transcript observation are rechecked in the same short commit lock.
    transaction::finish(&guard, scanned)
}

/// Existing synchronous unit fixtures use the same prepare/work/commit code;
/// production dispatch can only reach the bounded async handler above.
#[cfg(test)]
fn dispatch(state: &mut AppState, method: &str, input: &Value) -> Result<Value, JsonRpcError> {
    if !data_method(method) {
        return control(state, method, input);
    }
    let payload = transaction::payload(method, input)?;
    let prepared = transaction::prepare(state, method, input.clone(), payload)?;
    let scanned = transaction::work(prepared, &std::sync::atomic::AtomicBool::new(false))?;
    transaction::finish(state, scanned)
}
