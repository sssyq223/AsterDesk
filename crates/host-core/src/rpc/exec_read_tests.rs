use super::*;

async fn fixture() -> (tempfile::TempDir, Arc<Mutex<AppState>>, String, String) {
    let data = tempfile::tempdir().unwrap();
    let project = data.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join("inside.txt"), "inside").unwrap();
    let outside = data.path().join("outside.txt");
    std::fs::write(&outside, "outside").unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(
        &app.db,
        None,
        Some("agent".into()),
        None,
        None,
        Some(project.to_string_lossy().into_owned()),
    )
    .unwrap();
    sessions::configure_session_with_thinking(
        &app.db,
        &session.id,
        "agent",
        None,
        None,
        None,
        Some("ask"),
    )
    .unwrap();
    (
        data,
        Arc::new(Mutex::new(app)),
        session.id,
        outside.to_string_lossy().into_owned(),
    )
}

async fn begin(state: &Arc<Mutex<AppState>>, session: &str, call: &str) -> Value {
    handle_request(
        state.clone(),
        "tools.exec.begin",
        json!({"sessionId":session,"toolCallId":call,
        "code":"text(await tools.Read({path: externalPath}));"}),
        mpsc::unbounded_channel().0,
    )
    .await
    .unwrap()["scope"]
        .clone()
}

fn read(session: &str, scope: &Value, call: &str, path: &str) -> Value {
    json!({"sessionId":session,"toolCallId":call,"toolName":"Read","mode":"agent",
        "execScope":scope,"args":{"path":path}})
}

#[tokio::test]
async fn exec_reads_share_one_external_approval_and_revoke_on_end() {
    let (_data, state, session, outside) = fixture().await;
    let scope = begin(&state, &session, "batch").await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut calls = Vec::new();
    for i in 1..=3 {
        let state = state.clone();
        let tx = tx.clone();
        let params = read(&session, &scope, &format!("batch/read/{i}"), &outside);
        calls.push(tokio::spawn(async move {
            handle_request(state, "tools.execute", params, tx)
                .await
                .unwrap()
        }));
    }
    let notice: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(notice["params"]["toolName"], "exec");
    assert_eq!(notice["params"]["toolCallId"], "batch");
    assert!(notice["params"]["argsPreview"]["code"]
        .as_str()
        .unwrap()
        .contains("tools.Read"));
    handle_request(
        state.clone(),
        "permissions.resolve",
        json!({"requestId":notice["params"]["requestId"],
        "decision":"allow-once"}),
        tx.clone(),
    )
    .await
    .unwrap();
    for call in calls {
        assert_eq!(call.await.unwrap()["ok"], true);
    }
    assert!(rx.try_recv().is_err(), "only one permission card per exec");
    handle_request(
        state.clone(),
        "tools.exec.end",
        json!({"sessionId":session,"scope":scope}),
        tx.clone(),
    )
    .await
    .unwrap();
    assert!(handle_request(
        state,
        "tools.execute",
        read(&session, &scope, "batch/read/4", &outside),
        tx
    )
    .await
    .is_err());
}

#[tokio::test]
async fn exec_reads_in_workspace_and_full_access_never_prompt() {
    let (_data, state, session, outside) = fixture().await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let scope = begin(&state, &session, "inside").await;
    let result = handle_request(
        state.clone(),
        "tools.execute",
        read(&session, &scope, "inside/read/1", "inside.txt"),
        tx.clone(),
    )
    .await
    .unwrap();
    assert_eq!(result["ok"], true);
    {
        let app = state.lock().await;
        sessions::configure_session_with_thinking(
            &app.db,
            &session,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
    }
    for i in 0..2 {
        let call = format!("auto-{i}");
        let scope = begin(&state, &session, &call).await;
        let result = handle_request(
            state.clone(),
            "tools.execute",
            read(&session, &scope, &format!("{call}/read/1"), &outside),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], true);
        handle_request(
            state.clone(),
            "tools.exec.end",
            json!({"sessionId":session,"scope":scope}),
            tx.clone(),
        )
        .await
        .unwrap();
    }
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn exec_read_denial_is_shared_but_does_not_authorize_the_next_invocation() {
    let (_data, state, session, outside) = fixture().await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    for (index, decision) in ["deny", "allow-session", "allow-once"].iter().enumerate() {
        let call = format!("attempt-{index}");
        let scope = begin(&state, &session, &call).await;
        let mut tasks = Vec::new();
        for i in 1..=3 {
            let state = state.clone();
            let tx = tx.clone();
            let params = read(&session, &scope, &format!("{call}/read/{i}"), &outside);
            tasks.push(tokio::spawn(async move {
                handle_request(state, "tools.execute", params, tx)
                    .await
                    .unwrap()
            }));
        }
        let notice: Value = serde_json::from_str(
            &tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(notice["method"], "permissions.request");
        assert_eq!(notice["params"]["toolCallId"], call);
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({
                "requestId":notice["params"]["requestId"], "decision":decision,
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        for task in tasks {
            let result = task.await.unwrap();
            assert_eq!(result["ok"], *decision != "deny");
            if *decision == "deny" {
                assert_eq!(result["errorCode"], "TOOL_DENIED");
            }
        }
        assert!(rx.try_recv().is_err(), "one decision covers the batch");
        handle_request(
            state.clone(),
            "tools.exec.end",
            json!({
                "sessionId":session, "scope":scope,
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        let mut app = state.lock().await;
        assert!(!app.cancel_pending_permission(&session, &call));
        assert!(!app
            .session_grants
            .get(&session)
            .is_some_and(|tools| tools.iter().any(|tool| tool == "Read")));
    }
}

#[tokio::test]
async fn ending_exec_cancels_pending_approval_and_drains_concurrent_reads() {
    let (_data, state, session, outside) = fixture().await;
    let scope = begin(&state, &session, "cancelled").await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut tasks = Vec::new();
    for i in 1..=3 {
        let state = state.clone();
        let tx = tx.clone();
        let params = read(&session, &scope, &format!("cancelled/read/{i}"), &outside);
        tasks.push(tokio::spawn(async move {
            handle_request(state, "tools.execute", params, tx).await
        }));
    }
    let notice: Value = serde_json::from_str(
        &tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    for _ in 0..2 {
        handle_request(
            state.clone(),
            "tools.exec.end",
            json!({
                "sessionId":session, "scope":scope,
            }),
            tx.clone(),
        )
        .await
        .unwrap();
    }
    for task in tasks {
        // Calls already admitted return a denial; calls arriving after revocation fail closed.
        if let Ok(result) = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
        {
            assert_eq!(result["ok"], false);
        }
    }
    assert!(rx.try_recv().is_err());
    assert!(!state
        .lock()
        .await
        .cancel_pending_permission(&session, "cancelled"));
    assert!(
        handle_request(
            state,
            "permissions.resolve",
            json!({
                "requestId":notice["params"]["requestId"], "decision":"allow-once",
            }),
            tx
        )
        .await
        .is_err(),
        "cancelled permission cannot be approved later"
    );
}

#[tokio::test]
async fn exec_capabilities_reject_foreign_sessions_mutations_delegates_and_stale_modes() {
    let (_data, state, session, outside) = fixture().await;
    let scope = begin(&state, &session, "bound").await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    for patch in [
        json!({"sessionId":"missing-session"}),
        json!({"toolCallId":"another/read/1"}),
        json!({"toolName":"Write", "args":{"path":outside,"content":"overwrite"}}),
        json!({"permissionScope":"auto"}),
        json!({"execScope":"unknown-scope"}),
    ] {
        let mut params = read(&session, &scope, "bound/read/1", &outside);
        params
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(
            handle_request(state.clone(), "tools.execute", params, tx.clone())
                .await
                .is_err()
        );
    }
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "outside");
    assert!(rx.try_recv().is_err());
    {
        let app = state.lock().await;
        sessions::configure_session_with_thinking(
            &app.db,
            &session,
            "plan",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
    }
    assert!(handle_request(
        state.clone(),
        "tools.execute",
        read(&session, &scope, "bound/read/2", &outside),
        tx.clone()
    )
    .await
    .is_err());
    assert!(handle_request(
        state,
        "tools.exec.begin",
        json!({
            "sessionId":session, "toolCallId":"plan", "code":"return 1;",
        }),
        tx
    )
    .await
    .is_err());
}

#[test]
fn native_reads_yield_to_session_queries_and_cancellation() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (_data, state, session, _) = fixture().await;
        let other = sessions::create_session(
            &state.lock().await.db,
            None,
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        let budget = state.lock().await.tool_budget.clone();
        for (tool, args) in [
            ("Glob", json!({"pattern":"**/*.txt"})),
            ("Read", json!({"path":"inside.txt"})),
            ("Grep", json!({"pattern":"inside"})),
        ] {
            // Hold the only filesystem worker so progress cannot depend on disk speed.
            let (release, wait) = std::sync::mpsc::channel();
            let worker = tokio::task::spawn_blocking(move || wait.recv());
            let scope = begin(&state, &session, tool).await;
            let call = format!("{tool}/read/1");
            let params = json!({"sessionId":session,"toolCallId":call,"toolName":tool,
                "mode":"agent","execScope":scope,"args":args});
            let pending = handle_request(state.clone(), "tools.execute", params, tx.clone());
            tokio::pin!(pending);
            tokio::select! {
                biased;
                result = &mut pending => panic!("{tool} ran inline on the RPC thread: {result:?}"),
                _ = std::future::ready(()) => {}
            }
            assert_eq!(budget.snapshot().reads, 1);
            let identity = handle_request(
                state.clone(),
                "session.assistant.is",
                json!({"sessionId":other.id}),
                tx.clone(),
            )
            .await
            .unwrap();
            assert_eq!(identity["isAssistant"], false);
            handle_request(
                state.clone(),
                "session.get",
                json!({"id":other.id}),
                tx.clone(),
            )
            .await
            .unwrap();
            if tool == "Glob" {
                handle_request(
                    state.clone(),
                    "tools.exec.end",
                    json!({"sessionId":session,"scope":scope}),
                    tx.clone(),
                )
                .await
                .unwrap();
            } else {
                let abort = handle_request(
                    state.clone(),
                    "tools.abort",
                    json!({"sessionId":session,"toolCallId":call}),
                    tx.clone(),
                )
                .await
                .unwrap();
                assert_eq!(abort["found"], true);
            }
            release.send(()).unwrap();
            worker.await.unwrap().unwrap();
            assert_eq!(pending.await.unwrap()["errorCode"], "TOOL_ABORTED");
            assert_eq!(budget.snapshot().reads, 0);
        }
    });
}

#[test]
fn upstream_stop_prevents_mutations_waiting_for_a_worker() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (data,state,session,_) = fixture().await;
        sessions::configure_session_with_thinking(&state.lock().await.db,&session,"agent",None,None,None,Some("auto")).unwrap();
        let (tx,_rx) = mpsc::unbounded_channel();
        for tool in ["Write", "Edit"] {
            let (release, wait) = std::sync::mpsc::channel();
            let worker = tokio::task::spawn_blocking(move || wait.recv());
            let params = json!({"sessionId":session,"toolCallId":tool,"toolName":tool,"mode":"agent","args":{"path":"inside.txt","content":"changed"}});
            let pending = handle_request(state.clone(), "tools.execute",params,tx.clone());
            tokio::pin!(pending);
            tokio::select! {
                biased;
                result = &mut pending => panic!("{tool} ran inline: {result:?}"),
                _ = std::future::ready(()) => {}
            }
            let abort = handle_request(state.clone(),"tools.abort",json!({"sessionId":session,"toolCallId":tool,"toolName":tool}),tx.clone()).await.unwrap();
            assert_eq!(abort["found"],true);
            release.send(()).unwrap();worker.await.unwrap().unwrap();
            assert_eq!(pending.await.unwrap()["errorCode"],"TOOL_ABORTED");
            assert_eq!(std::fs::read_to_string(data.path().join("project/inside.txt")).unwrap(),"inside");
            assert_eq!(state.lock().await.tool_budget.snapshot().mutations,0);
        }
    });
}

#[test]
fn upstream_expired_write_keeps_the_permit_until_the_worker_retires() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .start_paused(true)
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let (data,state,session,_) = fixture().await;
        sessions::configure_session_with_thinking(&state.lock().await.db,&session,"agent",None,None,None,Some("auto")).unwrap();
        let (release, wait) = std::sync::mpsc::channel();
        let worker = tokio::task::spawn_blocking(move || wait.recv());
        let (tx,mut rx) = mpsc::unbounded_channel();
        let params = json!({"sessionId":session,"toolCallId":"deadline","toolName":"Write","timeoutMs":1,"mode":"agent","args":{"path":"inside.txt","content":"changed"}});
        let pending = handle_request(state.clone(), "tools.execute",params,tx);
        tokio::pin!(pending);
        tokio::select! {
            biased;
            result = &mut pending => panic!("write ran inline: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        tokio::time::advance(Duration::from_secs(211)).await;
        assert_eq!(pending.await.unwrap_err().code, -32030);
        assert_eq!(state.lock().await.tool_budget.snapshot().mutations,1);
        release.send(()).unwrap();
        worker.await.unwrap().unwrap();
        // The cleanup future owns the last notification sender until it exits.
        while rx.recv().await.is_some() {}
        let app = state.lock().await;
        assert!(app.active_bash_cancellations.is_empty());
        assert_eq!(app.tool_budget.snapshot().mutations,0);
        assert_eq!(std::fs::read_to_string(data.path().join("project/inside.txt")).unwrap(),"inside");
    });
}
