use super::*;

#[tokio::test]
async fn process_rpc_enforces_permissions_shell_identity_and_cancellation_ownership() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(
        &app.db,
        Some("Process test".into()),
        Some("agent".into()),
        None,
        None,
        Some(dir.path().to_string_lossy().into_owned()),
    )
    .unwrap();
    sessions::configure_session_with_thinking(
        &app.db,
        &session.id,
        "agent",
        None,
        None,
        None,
        Some("auto"),
    )
    .unwrap();
    let shell = command_shell_catalog(&app).unwrap().effective.unwrap();
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    #[cfg(windows)]
    let command = "Write-Output READY; Start-Sleep -Seconds 60";
    #[cfg(not(windows))]
    let command = "echo READY; sleep 60";
    let args = json!({"sessionId":session.id,"toolCallId":"start","toolName":"Process",
        "mode":"agent","args":{"action":"start","command":command},
        "expectedCommandShellId":shell.id,"expectedCommandShellDialect":shell.dialect});
    let mut wrong = args.clone();
    wrong["expectedCommandShellDialect"] = json!("wrong");
    let mismatch = handle_request(state.clone(), "tools.execute", wrong, tx.clone())
        .await
        .unwrap();
    assert_eq!(mismatch["errorCode"], "COMMAND_SHELL_CHANGED");
    {
        let st = state.lock().await;
        sessions::configure_session_with_thinking(
            &st.db,
            &session.id,
            "plan",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
    }
    let denied = handle_request(state.clone(), "tools.execute", args.clone(), tx.clone())
        .await
        .unwrap();
    assert_eq!(denied["denied"], true);
    {
        let st = state.lock().await;
        let slot = st.plans.task_slot(&st.db, &session.id).unwrap().unwrap();
        st.plans
            .cancel_task(&st.db, &session.id, &slot.id, slot.version)
            .unwrap();
        sessions::configure_session_with_thinking(
            &st.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
    }
    handle_request(
        state.clone(),
        "tools.abort",
        json!({"sessionId":session.id,"toolCallId":"cancelled"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let mut cancelled = args.clone();
    cancelled["toolCallId"] = json!("cancelled");
    let cancelled = handle_request(state.clone(), "tools.execute", cancelled, tx.clone())
        .await
        .unwrap();
    assert_eq!(cancelled["errorCode"], "TOOL_ABORTED");
    let started = handle_request(state.clone(), "tools.execute", args, tx.clone())
        .await
        .unwrap();
    assert_eq!(started["ok"], true, "{started}");
    let id = started["content"]["processId"].clone();
    assert!(state.lock().await.active_bash_cancellations.is_empty());
    // No active call remains for a later Stop-on-turn to kill.
    handle_request(
        state.clone(),
        "tools.abort",
        json!({"sessionId":session.id,"toolCallId":"start"}),
        tx.clone(),
    )
    .await
    .unwrap();
    let stopped = handle_request(
        state.clone(),
        "tools.execute",
        json!({"sessionId":session.id,"toolCallId":"stop",
        "toolName":"Process","mode":"agent","args":{"action":"stop","processId":id}}),
        tx,
    )
    .await
    .unwrap();
    assert_eq!(stopped["content"]["status"], "stopped");
    state.lock().await.shutdown();
}
