use super::*;
use crate::session_artifacts::query;
pub(super) async fn handle(
    state: &RequestState<AppState>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request = query::Request::parse(method, params)
        .map_err(|_| rpc_err(1002, "Invalid session artifact query", "INVALID_PARAMS"))?;
    {
        let current = state.lock().await;
        let visible = query::visible(&current, request.session())
            .map_err(|_| rpc_err(1000, "Session lookup failed", "INTERNAL"))?;
        if !visible {
            return Err(rpc_err(1007, "Session unavailable", "SESSION_NOT_FOUND"));
        }
    }
    let state = state.artifact_state().clone();
    tokio::task::spawn_blocking(move || request.execute(&state))
        .await
        .map_err(|_| rpc_err(1000, "Session artifact query interrupted", "INTERNAL"))?
        .map_err(|_| rpc_err(1000, "Session artifact query failed", "INTERNAL"))
}
