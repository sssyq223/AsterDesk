use super::{rpc_err, JsonRpcError, RequestState};
use crate::{
    plugin_agent::{self, Lease},
    state::AppState,
    tools,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

fn denied(message: impl AsRef<str>) -> JsonRpcError {
    rpc_err(1003, message.as_ref(), "PLUGIN_AGENT_DENIED")
}
fn decode<T: serde::de::DeserializeOwned>(params: Value) -> Result<T, JsonRpcError> {
    serde_json::from_value(params)
        .map_err(|error| rpc_err(-32602, error.to_string(), "INVALID_PARAMS"))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Id {
    lease_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Execute {
    lease_id: String,
    tool_call_id: String,
    tool_name: String,
    args: Value,
}

async fn checked(state: &RequestState<AppState>, id: &str) -> Result<Arc<Lease>, JsonRpcError> {
    let mut state = state.lock().await;
    let lease = state
        .plugin_agent
        .get(id)
        .ok_or_else(|| denied("Unknown plugin run lease"))?;
    if let Err(error) = plugin_agent::authorize(&state, &lease) {
        state.plugin_agent.end(id);
        return Err(denied(error));
    }
    Ok(lease)
}

fn monitor(state: &RequestState<AppState>, lease: &Arc<Lease>) {
    let state = Arc::downgrade(state.artifact_state());
    let lease = Arc::downgrade(lease);
    tokio::spawn(async move {
        loop {
            let Some(lease) = lease.upgrade() else { break };
            let mut cancel = lease.cancel.subscribe();
            let remaining = lease
                .expires
                .saturating_duration_since(std::time::Instant::now());
            tokio::select! {
                _ = tokio::time::sleep(remaining.min(std::time::Duration::from_millis(100))) => {},
                _ = cancel.changed() => {},
            }
            let Some(state) = state.upgrade() else {
                lease.stop();
                break;
            };
            let mut state = state.lock().await;
            if plugin_agent::authorize(&state, &lease).is_err() {
                state.plugin_agent.end(&lease.id);
                lease.stop();
                break;
            }
        }
    });
}

pub(super) async fn handle(
    state: &RequestState<AppState>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "pluginAgent.begin" => {
            let input = decode(params)?;
            let lease = plugin_agent::begin(&mut *state.lock().await, input).map_err(denied)?;
            monitor(state, &lease);
            Ok(json!({"leaseId":lease.id,"tools":lease.definitions()}))
        }
        "pluginAgent.end" => {
            let input: Id = decode(params)?;
            state.lock().await.plugin_agent.end(&input.lease_id);
            Ok(json!({"ok":true}))
        }
        "pluginAgent.check" => {
            let input: Id = decode(params)?;
            checked(state, &input.lease_id).await?;
            Ok(json!({"ok":true}))
        }
        "pluginAgent.execute" => {
            let input: Execute = decode(params)?;
            let lease = checked(state, &input.lease_id).await?;
            let run_guard = lease
                .busy
                .clone()
                .try_lock_owned()
                .map_err(|_| denied("Plugin run already has an outstanding tool"))?;
            lease
                .admit_call(&input.tool_call_id, &input.tool_name)
                .map_err(denied)?;
            if !input.args.is_object()
                || input.args["present"] == true
                || input.args.to_string().len() > 2 * 1024 * 1024
            {
                return Err(denied("Invalid or excessive isolated file tool arguments"));
            }
            let (budget, data_dir) = {
                let state = state.lock().await;
                (state.tool_budget.clone(), state.data_dir.clone())
            };
            let identity = format!("plugin-agent:{}", lease.id);
            let mut cancel = lease.cancel.subscribe();
            let permit = tokio::select! {
                result = budget.acquire(&identity, &input.tool_name) => result.map_err(|error| denied(format!("Tool admission failed: {error:?}")))?,
                _ = cancel.changed() => return Err(denied("Plugin run cancelled while queued")),
            };
            checked(state, &input.lease_id).await?;
            let worker_state = Arc::downgrade(state.artifact_state());
            let lease_id = lease.id.clone();
            let policy = lease
                .policy
                .clone()
                .ok_or_else(|| denied("Lease has no file authority"))?
                .with_authority(move || {
                    let state = worker_state.upgrade().ok_or("Plugin host ended")?;
                    let mut state = state.blocking_lock();
                    let lease = state
                        .plugin_agent
                        .get(&lease_id)
                        .ok_or("Plugin run ended")?;
                    if let Err(error) = plugin_agent::authorize(&state, &lease) {
                        state.plugin_agent.end(&lease_id);
                        return Err(error);
                    }
                    Ok(())
                });
            let mut result = tools::execute_tool_with_path_access(
                Some(&policy.root),
                None,
                &input.tool_name,
                &input.args,
                tools::ToolExecutionOptions {
                    timeout_ms: None,
                    bash_options: None,
                    allow_external_paths: false,
                    hashline: Some(tools::HashlineContext {
                        session_id: &identity,
                        store: &lease.hashline,
                    }),
                    file_control: Some(tools::FileControl {
                        capture: None,
                        data_dir,
                        tool_call_id: input.tool_call_id.clone(),
                        cancellation: Some(lease.cancel.subscribe()),
                        scope: None,
                        plugin_policy: Some(policy.clone()),
                        _plugin_run: Some(run_guard),
                        _permit: Arc::new(permit),
                    }),
                },
            )
            .await;
            // A revoked read must not publish content, even when its worker won the race.
            checked(state, &input.lease_id).await?;
            result.tool_call_id = input.tool_call_id;
            serde_json::to_value(result).map_err(|error| denied(error.to_string()))
        }
        _ => unreachable!("only explicit main-only pluginAgent methods are routed here"),
    }
}

#[cfg(test)]
mod tests;
