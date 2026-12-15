use super::*;

pub(super) async fn scope_request(
    state: &RequestState<'_, AppState>,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    let session = params["sessionId"]
        .as_str()
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let mut st = state.lock().await;
    if method == "tools.exec.end" {
        let token = params["scope"]
            .as_str()
            .ok_or_else(|| rpc_err(1002, "scope required", "INVALID_PARAMS"))?;
        if let Some(scope) = st.exec_reads.end(token, session) {
            st.cancel_pending_permission(session, &scope.call);
        }
        return Ok(json!({"ok":true}));
    }
    if st.shutting_down
        || sessions::session_mode(&st.db, session)
            .ok()
            .flatten()
            .as_deref()
            != Some("agent")
    {
        return Err(rpc_err(
            1003,
            "exec requires an active Agent session",
            "FORBIDDEN",
        ));
    }
    crate::assistant_identity::require_tool(&st.db, session, "exec")
        .map_err(|e| rpc_err(1003, e.to_string(), "FORBIDDEN"))?;
    let call = params["toolCallId"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 512)
        .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
    let code = params["code"]
        .as_str()
        .filter(|s| s.chars().count() <= 32768)
        .ok_or_else(|| rpc_err(1002, "bounded code required", "INVALID_PARAMS"))?;
    let scope = st
        .exec_reads
        .begin(session, call, code)
        .map_err(|e| rpc_err(1003, e, "LIMIT_EXCEEDED"))?;
    Ok(json!({"scope":scope}))
}

pub(super) async fn resolve_scope(
    state: &RequestState<'_, AppState>,
    p: &ToolsExecuteParams,
    mode: &str,
) -> Result<Option<crate::exec_reads::ExecReadScope>, JsonRpcError> {
    let Some(token) = &p.exec_scope else {
        return Ok(None);
    };
    let scope = state
        .lock()
        .await
        .exec_reads
        .get(token, &p.session_id)
        .ok_or_else(|| rpc_err(1003, "invalid or expired exec scope", "FORBIDDEN"))?;
    if mode != "agent"
        || p.permission_scope.is_some()
        || !matches!(p.tool_name.as_str(), "Read" | "Glob" | "Grep")
        || !p.tool_call_id.starts_with(&format!("{}/read/", scope.call))
    {
        return Err(rpc_err(
            1003,
            "exec scopes authorize only their own native reads",
            "FORBIDDEN",
        ));
    }
    Ok(Some(scope))
}
