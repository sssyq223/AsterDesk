use super::{dispatch_request, rpc_err, AppState, JsonRpcError};
use crate::{permissions::PERMISSION_TIMEOUT_MS, tools::effective_timeout_ms};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex};

fn budget(method: &str, params: &Value) -> Option<Duration> {
    if method != "tools.execute" {
        return Some(Duration::from_secs(135));
    }
    let name = params
        .get("toolName")
        .or_else(|| params.get("tool_name"))?
        .as_str()?;
    let requested = params
        .get("timeoutMs")
        .or_else(|| params.get("timeout_ms"))
        .and_then(Value::as_u64);
    let execution = effective_timeout_ms(name, requested)?;
    Some(Duration::from_millis(
        execution
            .saturating_add(PERMISSION_TIMEOUT_MS)
            .saturating_add(90_000),
    ))
}

pub(super) async fn handle_request(
    permit: super::admission::RpcRequestPermit,
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    let state = permit.state(&state);
    let Some(limit) = budget(method, &params) else {
        return dispatch_request(None, state, method, params, tx).await;
    };
    if matches!(method, "tools.execute" | "experts.approveTool") {
        // A registered tool owns approval, audit and possibly a running mutation.
        // Signal that exact invocation and let it finish cleanup with its tool permit.
        let (registration, mut registered) = oneshot::channel();
        let mut work = Box::pin(dispatch_request(
            Some(registration),
            state.clone(),
            if method == "tools.execute" {
                "tools.execute"
            } else {
                "experts.approveTool"
            },
            params,
            tx,
        ));
        if let Ok(result) = tokio::time::timeout(limit, &mut work).await {
            return result;
        }
        if let Ok(cancel) = registered.try_recv() {
            let _ = cancel.send(true);
            tokio::spawn(async move {
                if let Err(error) = work.await {
                    tracing::warn!(code = error.code, "timed out tool cleanup failed");
                }
            });
        }
    } else if let Ok(result) =
        tokio::time::timeout(limit, dispatch_request(None, state, method, params, tx)).await
    {
        return result;
    }
    tracing::warn!(
        method = %super::admission::bounded_rpc_method_label(method),
        timeout_ms = limit.as_millis() as u64,
        "host RPC deadline exceeded"
    );
    Err(rpc_err(
        -32030,
        "host RPC deadline exceeded",
        "HOST_RPC_TIMEOUT",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn upstream_tool_budgets_preserve_unbounded_reads_and_shell_defaults() {
        let tool = |p| budget("tools.execute", &p);
        assert_eq!(tool(json!({"toolName":"Glob"})), None);
        assert_eq!(
            tool(json!({"toolName":"Bash"})),
            Some(Duration::from_secs(270))
        );
        assert_eq!(
            tool(json!({"tool_name":"Write","timeout_ms":5000})),
            Some(Duration::from_secs(215))
        );
        assert_eq!(
            tool(json!({"toolName":"Bash","timeoutMs":u64::MAX})),
            Some(Duration::from_millis(u64::MAX))
        );
    }
}
