use super::*;

#[test]
fn desktop_scheduled_grant_freezes_thinking_level_and_allows_multi_day_horizon() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("scheduled-grant.sqlite")).unwrap();
    let source = session(&db, dir.path());
    // Assistant session itself defaults to "off", while scheduled task explicitly requests "high".
    let five_days_later = now_ms() + 5 * 24 * 60 * 60 * 1000;
    let value = handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "scheduled-high",
            "sourceSessionId": source,
            "expiresAt": five_days_later,
            "providerId": "deepseek",
            "modelId": "deepseek-reasoner",
            "thinkingLevel": "high",
            "maxDeliveries": 8
        }),
    )
    .unwrap();
    let grant = serde_json::from_value::<Grant>(value["grant"].clone()).unwrap();
    assert_eq!(grant.thinking_level.as_deref(), Some("high"));
    assert_eq!(
        get(&db, &grant.id).unwrap().thinking_level.as_deref(),
        Some("high")
    );

    // Invalid thinking level is rejected.
    assert!(handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "bad-thinking",
            "sourceSessionId": source,
            "expiresAt": now_ms() + 60_000,
            "providerId": "deepseek",
            "modelId": "deepseek-reasoner",
            "thinkingLevel": "turbo",
            "maxDeliveries": 8
        }),
    )
    .is_err());

    // Beyond 8 days is still rejected.
    assert!(handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "too-far",
            "sourceSessionId": source,
            "expiresAt": now_ms() + 9 * 24 * 60 * 60 * 1000,
            "providerId": "deepseek",
            "modelId": "deepseek-reasoner",
            "maxDeliveries": 8
        }),
    )
    .is_err());

    // Dispatch spawns a new worker with the frozen provider/model AND thinking level.
    let delivery = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "work:0",
            "content": "Merge branch and resolve conflicts"
        }),
    )
    .unwrap();
    let worker_id = delivery["message"]["targetSessionId"].as_str().unwrap();
    let worker_session = sessions::get_session_with_options(
        &db,
        worker_id,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(worker_session.summary.thinking_level, "high");
    assert_eq!(
        worker_session.summary.provider_id.as_deref(),
        Some("deepseek")
    );
    assert_eq!(
        worker_session.summary.model_id.as_deref(),
        Some("deepseek-reasoner")
    );

    // Direct session.collaboration.spawn also honors explicit thinkingLevel and falls back to parent when omitted.
    let direct_high = super::super::super::handle(
        &db,
        "session.collaboration.spawn",
        &json!({
            "sourceSessionId": source,
            "pluginId": "pi.session-orchestrator",
            "content": "Review plan deeply",
            "idempotencyKey": "direct-high",
            "providerId": "deepseek",
            "modelId": "deepseek-reasoner",
            "thinkingLevel": "xhigh"
        }),
    )
    .unwrap();
    let direct_id = direct_high["sessionId"].as_str().unwrap();
    let direct_session = sessions::get_session_with_options(
        &db,
        direct_id,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(direct_session.summary.thinking_level, "xhigh");
}

#[test]
fn desktop_scheduled_grant_notify_on_completion_triggers_assistant_callback() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("scheduled-callback.sqlite")).unwrap();
    let source = session(&db, dir.path());
    crate::assistant_identity::register(&db, &source).unwrap();
    let value = handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "scheduled-notify",
            "sourceSessionId": source,
            "expiresAt": now_ms() + 3_600_000,
            "providerId": "provider",
            "modelId": "model",
            "maxDeliveries": 8
        }),
    )
    .unwrap();
    let grant = serde_json::from_value::<Grant>(value["grant"].clone()).unwrap();
    let delivery = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "sched:work:0",
            "content": "Check git log",
            "title": "执行 · 查 git log",
            "notifyOnCompletion": true
        }),
    )
    .unwrap();
    let message_id = delivery["message"]["id"].as_str().unwrap();
    let worker_id = delivery["message"]["targetSessionId"].as_str().unwrap();
    let saved = repository::get(&db, message_id).unwrap().unwrap();
    assert!(saved.notify_on_completion);

    // Completing the worker turn automatically queues a completion callback back to the assistant.
    let turn_id = super::super::super::settlement::begin_turn(
        &db,
        worker_id,
        message_id,
        Some("provider"),
        Some("model"),
    )
    .unwrap();
    let answer: sessions::UiMessage = serde_json::from_value(json!({
        "id": "worker-answer-1",
        "role": "assistant",
        "status": "complete",
        "content": "最近 3 条提交已整理完毕。",
        "createdAt": "2026-12-17T10:00:00Z"
    }))
    .unwrap();
    sessions::append_message(&db, worker_id, &answer, Some(&turn_id)).unwrap();
    db.conn()
        .execute(
            "UPDATE turns SET status='completed' WHERE id=?1",
            params![turn_id],
        )
        .unwrap();
    let callback = super::super::super::settlement::settle_turn(&db, &turn_id)
        .unwrap()
        .expect("completion callback should be queued for assistant");
    assert_eq!(callback.kind, "completion");
    assert_eq!(callback.source_session_id, worker_id);
    assert_eq!(callback.target_session_id, source);
    assert_eq!(callback.plugin_id, DESKTOP_ASSISTANT);
    assert!(callback.content.contains("最近 3 条提交已整理完毕"));
}

#[test]
fn desktop_scheduled_direct_message_queues_into_busy_session_and_preserves_cancel_reasons() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let source = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            title: Some("Personal Assistant".into()),
            mode: Some("agent".into()),
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            permission_mode: Some("accept-edits".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    crate::assistant_identity::register(&db, &source).unwrap();
    let worker = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            title: Some("Busy Sleep Worker".into()),
            mode: Some("agent".into()),
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            permission_mode: Some("accept-edits".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    // Simulate a currently running turn in the target worker session.
    let running_turn = sessions::begin_turn(&db, &worker, Some("provider"), Some("model")).unwrap();

    let grant_res = handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "scheduled-direct-busy",
            "sourceSessionId": source,
            "allowProjectless": true,
            "expiresAt": now_ms() + 3_600_000,
            "providerId": "provider",
            "modelId": "model",
            "maxDeliveries": 4
        }),
    )
    .unwrap();
    let grant = serde_json::from_value::<Grant>(grant_res["grant"].clone()).unwrap();

    // Default dispatch still fails closed with SESSION_BUSY.
    let rejected = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "busy-default",
            "sessionId": worker,
            "content": "继续"
        }),
    );
    assert!(rejected.unwrap_err().to_string().contains("SESSION_BUSY"));

    // Desktop assistant scheduled direct message with allowBusy=true queues cleanly into the busy worker.
    let queued = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "busy-allow",
            "sessionId": worker,
            "content": "继续",
            "notifyOnCompletion": true,
            "allowBusy": true
        }),
    )
    .unwrap();
    let queued_id = queued["message"]["id"].as_str().unwrap();
    assert_eq!(queued["message"]["status"].as_str(), Some("queued"));

    // Cancelling from the queue bar records an explicit USER_CANCELLED reason in both message and callback.
    super::super::super::handle(
        &db,
        "session.collaboration.cancel",
        &json!({
            "sessionId": worker,
            "messageId": queued_id,
            "reason": "USER_CANCELLED: cancelled by user from target session queue"
        }),
    )
    .unwrap();
    let cancelled_msg = repository::get(&db, queued_id).unwrap().unwrap();
    assert_eq!(cancelled_msg.status, "cancelled");
    assert_eq!(
        cancelled_msg.error.as_deref(),
        Some("USER_CANCELLED: cancelled by user from target session queue")
    );
    let callbacks = repository::pending_callbacks(&db, Some(&source)).unwrap();
    assert!(callbacks.iter().any(|cb| cb
        .content
        .contains("USER_CANCELLED: cancelled by user from target session queue")));

    // Stopping a running dispatched turn (aborted with null error_code) also carries USER_CANCELLED.
    sessions::end_turn(&db, &running_turn, "completed", None, None, false).unwrap();
    let second = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "busy-abort-check",
            "sessionId": worker,
            "content": "继续",
            "notifyOnCompletion": true,
            "allowBusy": true
        }),
    )
    .unwrap();
    let second_id = second["message"]["id"].as_str().unwrap();
    let turn2 = super::super::super::settlement::begin_turn(
        &db,
        &worker,
        second_id,
        Some("provider"),
        Some("model"),
    )
    .unwrap();
    sessions::end_turn(&db, &turn2, "aborted", None, None, false).unwrap();
    let cb2 = super::super::super::settlement::settle_turn(&db, &turn2)
        .unwrap()
        .expect("aborted turn with notifyOnCompletion should emit callback");
    assert!(cb2.content.contains("USER_CANCELLED: stopped by user"));
}
