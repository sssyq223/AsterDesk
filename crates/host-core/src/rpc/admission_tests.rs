use super::*;
use admission::RpcAdmission;
use tokio::task::JoinSet;

async fn admitted_request(
    admission: &RpcAdmission,
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let permit = admission.try_acquire(method).expect(method);
    let state = state.clone();
    let method = method.to_string();
    tokio::spawn(async move {
        dispatch_request(
            None,
            permit.state(&state),
            &method,
            params,
            mpsc::unbounded_channel().0,
        )
        .await
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn pending_permissions_do_not_starve_empty_session_model_selection_or_replies() {
    let data_dir = tempfile::tempdir().unwrap();
    let project = data_dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let mut app_state = AppState::open(data_dir.path()).unwrap();
    app_state.handshook = true;
    let waiting_session = sessions::create_session(
        &app_state.db,
        Some("Permission waiters".into()),
        Some("agent".into()),
        None,
        None,
        Some(project.to_string_lossy().into_owned()),
    )
    .unwrap();
    let empty_session = sessions::create_session(
        &app_state.db,
        Some("Empty model selection".into()),
        Some("agent".into()),
        None,
        None,
        Some(project.to_string_lossy().into_owned()),
    )
    .unwrap();
    let state = Arc::new(Mutex::new(app_state));
    let admission = RpcAdmission::new();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut pending = JoinSet::new();
    for index in 0..27 {
        let permit = admission.try_acquire("tools.execute").unwrap();
        let state = state.clone();
        let tx = tx.clone();
        let params = json!({
            "sessionId": waiting_session.id,
            "toolCallId": format!("waiting-{index}"),
            "toolName": "Read",
            // Outside this session's workspace: permission is required before I/O.
            "args": { "path": data_dir.path().join("outside.txt") },
            "mode": "agent"
        });
        pending.spawn(async move {
            dispatch_request(None, permit.state(&state), "tools.execute", params, tx).await
        });
    }
    let mut request_ids = Vec::new();

    for _ in 0..27 {
        let notification = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("permission notification")
            .unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        request_ids.push(notification["params"]["requestId"].clone());
    }
    assert!(admission.lock_summary().holder.is_none());
    assert_eq!(admission.lock_summary().waiters, 0);
    assert!(admission.try_acquire("tools.execute").is_err());
    assert!(admission.try_acquire("session.getContext").is_err());

    // Exercise actual dispatch and persistence, not only allowlist membership.
    let configured = admitted_request(
        &admission,
        &state,
        "session.configure",
        json!({ "id": empty_session.id, "mode": "agent", "modelId": "admission-test-model" }),
    )
    .await
    .unwrap();
    assert_eq!(configured["session"]["modelId"], "admission-test-model");
    let settings = admitted_request(&admission, &state, "settings.get", json!({}))
        .await
        .unwrap();
    assert!(settings.is_object());
    let providers = admitted_request(&admission, &state, "providers.list", json!({}))
        .await
        .unwrap();
    assert!(providers["providers"].is_array());
    assert!(admission.try_acquire("tools.execute").is_err());

    // Plugin execution replies also unblock a request rather than start work.
    let (plugin_reply, plugin_result) = oneshot::channel();
    state
        .lock()
        .await
        .plugin_execs
        .insert("pending-plugin".into(), plugin_reply);
    admitted_request(
        &admission,
        &state,
        "plugins.resolveExecution",
        json!({ "executionId": "pending-plugin", "ok": true }),
    )
    .await
    .unwrap();
    assert_eq!(plugin_result.await.unwrap()["ok"], true);

    // Deny one permission through the reserve, then use the freed general slot
    // for another waiter so abort is also tested under general-slot exhaustion.
    admitted_request(
        &admission,
        &state,
        "permissions.resolve",
        json!({ "requestId": request_ids.remove(0), "decision": "deny" }),
    )
    .await
    .unwrap();
    let denied = pending.join_next().await.unwrap().unwrap().unwrap();
    assert_eq!(denied["errorCode"], "TOOL_DENIED");
    let replacement = admission.try_acquire("tools.execute").unwrap();
    assert!(admission.try_acquire("tools.execute").is_err());
    let target = state.lock().await.permissions.pending_requests(None)[0]
        .request
        .tool_call_id
        .clone();
    let aborted = admitted_request(
        &admission,
        &state,
        "tools.abort",
        json!({ "sessionId": waiting_session.id, "toolCallId": target }),
    )
    .await
    .unwrap();
    assert_eq!(aborted["aborted"], true);
    pending.join_next().await.unwrap().unwrap().unwrap();
    drop(replacement);

    let remaining = state.lock().await.permissions.pending_requests(None);
    for request in remaining {
        admitted_request(
            &admission,
            &state,
            "permissions.resolve",
            json!({ "requestId": request.request.request_id, "decision": "deny" }),
        )
        .await
        .unwrap();
    }
    while let Some(result) = pending.join_next().await {
        assert_eq!(result.unwrap().unwrap()["errorCode"], "TOOL_DENIED");
    }
    let recovered: Vec<_> = (0..27)
        .map(|_| admission.try_acquire("tools.execute").unwrap())
        .collect();
    assert_eq!(recovered.len(), 27);
    assert!(!data_dir.path().join("outside.txt").exists());
}

#[tokio::test(start_paused = true)]
async fn upstream_budget_releases_all_blocked_session_slots() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let guard = state.lock().await;
    let admission = RpcAdmission::new();
    let mut tasks = JoinSet::new();
    for _ in 0..27 {
        let permit = admission.try_acquire("session.assistant.is").unwrap();
        let state = state.clone();
        tasks.spawn(async move {
            super::request_budget::handle_request(
                permit,
                state,
                "session.assistant.is",
                json!({"sessionId":"one"}),
                mpsc::unbounded_channel().0,
            )
            .await
        });
    }
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(134)).await;
    assert!(admission.try_acquire("session.get").is_err());
    tokio::time::advance(Duration::from_secs(2)).await;
    while let Some(task) = tokio::time::timeout(Duration::from_secs(1), tasks.join_next())
        .await
        .expect("stuck RPC did not release its slot")
    {
        let error = task.unwrap().unwrap_err();
        assert_eq!(error.code, -32030);
        assert_eq!(error.data.unwrap()["errorCode"], "HOST_RPC_TIMEOUT");
    }
    assert!(admission.active_summary().is_empty());
    drop(guard);
    assert_eq!(
        admitted_request(&admission, &state, "app.health", json!({}))
            .await
            .unwrap()["ok"],
        true
    );
}
