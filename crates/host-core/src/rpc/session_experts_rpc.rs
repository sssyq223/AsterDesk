//! Internal host calls only. No plugin/renderer passthrough or state RPC.
use super::*;
use crate::session_experts::{self, Binding, Creation};

fn map_error(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    match message.split_once(':').map(|(code, _)| code) {
        Some("NOT_FOUND") => rpc_err(1007, "Session unavailable", "NOT_FOUND"),
        Some("INVALID_PARAMS") => rpc_err(1002, "Invalid expert session", "INVALID_PARAMS"),
        Some("EXPERT_VERSION_STALE") => {
            rpc_err(1008, "Expert selection is stale", "EXPERT_VERSION_STALE")
        }
        Some("EXPERT_UNAVAILABLE") => rpc_err(1003, "Expert unavailable", "EXPERT_UNAVAILABLE"),
        _ => rpc_err(1000, "Session expert operation failed", "INTERNAL"),
    }
}

pub(super) fn create(
    st: &AppState,
    method: &str,
    params: Value,
    options: sessions::SessionCreateOptions,
    default_title: bool,
) -> Result<sessions::SessionSummary, JsonRpcError> {
    if options.permission_mode.is_some()
        || params
            .get("projectPath")
            .is_some_and(|p| !p.is_null() && !p.is_string())
    {
        return Err(rpc_err(
            1002,
            "Expected a local user session",
            "INVALID_PARAMS",
        ));
    }
    let binding: Binding = serde_json::from_value(params["binding"].clone())
        .map_err(|_| rpc_err(1002, "Expected expert binding", "INVALID_PARAMS"))?;
    let kind = if method == "experts.createSession" {
        Creation::Declaration
    } else {
        Creation::Prompt
    };
    session_experts::create(&st.db, &st.plugins, options, default_title, binding, kind)
        .map_err(map_error)
}

pub(super) fn read(st: &AppState, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    if method == "experts.list" {
        let project = match params.get("projectId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.as_str()),
            _ => return Err(rpc_err(1002, "Invalid project id", "INVALID_PARAMS")),
        };
        let experts = session_experts::list(&st.db, &st.plugins, project).map_err(map_error)?;
        return Ok(json!({"experts":experts}));
    }
    let id = params["sessionId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    if method == "experts.forTurn" {
        let expert = session_experts::for_turn(&st.db, &st.plugins, id).map_err(map_error)?;
        return Ok(json!({"expert":expert}));
    }
    let result = session_experts::resolve(&st.db, &st.plugins, id).map_err(map_error)?;
    Ok(json!(result))
}
