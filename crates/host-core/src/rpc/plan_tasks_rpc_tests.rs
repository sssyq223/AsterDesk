use super::*;
use crate::rpc::handle_request;

async fn call(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Value {
    handle_request(state.clone(), method, params, tx.clone())
        .await
        .unwrap()
}

fn drain(rx: &mut mpsc::UnboundedReceiver<String>) -> Vec<Value> {
    std::iter::from_fn(|| rx.try_recv().ok())
        .map(|raw| {
            let event: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(event["method"], "plans.changed");
            assert!(event["params"].get("taskSlot").is_some());
            event["params"].clone()
        })
        .collect()
}

fn transition(rx: &mut mpsc::UnboundedReceiver<String>, phase: Option<&str>) -> Value {
    let events = drain(rx);
    assert_eq!(events.len(), 1, "{events:?}");
    if let Some(phase) = phase {
        assert_eq!(events[0]["taskSlot"]["phase"], phase);
    } else {
        assert_eq!(events[0]["taskSlot"], Value::Null);
    }
    events.into_iter().next().unwrap()
}

async fn create(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    root: &Path,
    kind: &str,
    permission: &str,
) -> String {
    let result = call(
        state,
        tx,
        "session.create",
        json!({"mode":kind,"projectPath":root}),
    )
    .await;
    let id = result["session"]["id"].as_str().unwrap().to_owned();
    call(
        state,
        tx,
        "session.configure",
        json!({"id":id,"mode":kind,"permissionMode":permission}),
    )
    .await;
    id
}

#[tokio::test]
async fn persistent_task_slot_rpc_turn_abort_resume_finish_and_cancel_events() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = create(&state, &tx, dir.path(), "plan", "ask").await;
    let initial = transition(&mut rx, Some("planning"))["taskSlot"].clone();
    let turn = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({"sessionId":session}),
    )
    .await["turnId"]
        .clone();
    let submitted = call(&state, &tx, "plans.submit", json!({"sessionId":session,"turnId":turn,
        "toolCallId":"submit","title":"Slot events","markdown":"# Test\nVerify events","question":"Proceed?"})).await;
    let proposal = &submitted["proposal"];
    let pending = transition(&mut rx, Some("awaiting_approval"));
    assert_eq!(pending["proposal"]["id"], proposal["id"]);
    let approved = call(
        &state,
        &tx,
        "plans.resolve",
        json!({"sessionId":session,"turnId":turn,
        "toolCallId":"submit","proposalId":proposal["id"],"version":proposal["version"],
        "action":"approve","targetPermissionMode":"ask"}),
    )
    .await;
    let original = approved["execution"].clone();
    assert_eq!(transition(&mut rx, Some("queued"))["execution"], original);
    call(
        &state,
        &tx,
        "session.endTurn",
        json!({"turnId":turn,"status":"completed","createNotification":false}),
    )
    .await;
    assert!(drain(&mut rx).is_empty());
    call(
        &state,
        &tx,
        "plans.claimExecution",
        json!({"executionId":original["id"]}),
    )
    .await;
    transition(&mut rx, Some("running"));
    let run = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({"sessionId":session}),
    )
    .await["turnId"]
        .clone();
    call(
        &state,
        &tx,
        "session.endTurn",
        json!({"turnId":run,"status":"aborted","createNotification":false}),
    )
    .await;
    let stopped = transition(&mut rx, Some("interrupted"))["taskSlot"].clone();
    assert_eq!(stopped["id"], initial["id"]);
    let resumed = call(
        &state,
        &tx,
        "plans.resumeTask",
        json!({"sessionId":session,
        "taskId":stopped["id"],"version":stopped["version"]}),
    )
    .await;
    let execution = &resumed["execution"];
    let queued = transition(&mut rx, Some("queued"));
    assert_eq!(queued["execution"], *execution);
    assert_ne!(execution["id"], original["id"]);
    assert_ne!(execution["proposalId"], original["proposalId"]);
    // A late idempotent old report cannot emit a notification for the new attempt.
    call(
        &state,
        &tx,
        "plans.finishExecution",
        json!({"executionId":original["id"],"status":"interrupted"}),
    )
    .await;
    assert!(drain(&mut rx).is_empty());
    call(
        &state,
        &tx,
        "plans.claimExecution",
        json!({"executionId":execution["id"]}),
    )
    .await;
    transition(&mut rx, Some("running"));
    call(
        &state,
        &tx,
        "plans.finishExecution",
        json!({"executionId":execution["id"],"status":"completed"}),
    )
    .await;
    let released = transition(&mut rx, None);
    assert_eq!(released["execution"]["id"], execution["id"]);
    call(
        &state,
        &tx,
        "session.configure",
        json!({"id":session,"mode":"goal"}),
    )
    .await;
    let draft = transition(&mut rx, Some("planning"))["taskSlot"].clone();
    assert_ne!(draft["id"], initial["id"]);
    call(&state, &tx, "plans.abort", json!({"sessionId":session})).await;
    let draft = transition(&mut rx, Some("interrupted"))["taskSlot"].clone();
    call(
        &state,
        &tx,
        "plans.cancelTask",
        json!({"sessionId":session,"taskId":draft["id"],"version":draft["version"]}),
    )
    .await;
    transition(&mut rx, None);
}

#[tokio::test]
async fn persistent_task_slot_rpc_concurrent_automatic_actions_keep_complete_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut inputs = Vec::new();
    for i in 0..2 {
        let session = create(&state, &tx, dir.path(), "goal", "auto").await;
        transition(&mut rx, Some("planning"));
        let turn = call(
            &state,
            &tx,
            "session.beginTurn",
            json!({"sessionId":session}),
        )
        .await["turnId"]
            .clone();
        inputs.push(
            json!({"sessionId":session,"turnId":turn,"toolCallId":format!("submit-{i}"),
            "kind":"goal","title":"Auto goal","markdown":"# Goal\nTest","question":"Proceed?"}),
        );
    }
    // Queue both RPCs at a known lock boundary. Before the fix each action
    // dropped and reacquired this lock; the first drain consumed the other
    // action's event before its automatic/execution payload was attached.
    let gate = state.lock().await;
    let mut started = Vec::new();
    let mut tasks = Vec::new();
    for input in inputs {
        let (ready, waiting) = oneshot::channel();
        started.push(waiting);
        let state = state.clone();
        let tx = tx.clone();
        tasks.push(tokio::spawn(async move {
            ready.send(()).unwrap();
            handle_request(state, "plans.submit", input, tx)
                .await
                .unwrap()
        }));
    }
    for ready in started {
        ready.await.unwrap();
    }
    drop(gate);
    let mut results = Vec::new();
    for task in tasks {
        results.push(task.await.unwrap());
    }
    let events = drain(&mut rx);
    assert_eq!(events.len(), 4);
    for result in results {
        let execution = &result["execution"];
        let event = events
            .iter()
            .find(|event| event["execution"]["id"] == execution["id"])
            .unwrap();
        assert_eq!(event["automatic"], true);
        assert_eq!(event["execution"], *execution);
        assert_eq!(event["taskSlot"]["proposalId"], execution["proposalId"]);
        assert_eq!(event["taskSlot"]["executionId"], execution["id"]);
        assert_eq!(event["taskSlot"]["phase"], "queued");
    }
    let st = state.lock().await;
    publish_changes(&st, &tx).unwrap();
    assert!(rx.is_empty());
}

#[tokio::test]
async fn persistent_task_slot_rpc_recovery_discards_old_actions_and_emits_current_slot() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = create(&state, &tx, dir.path(), "goal", "auto").await;
    let slot = transition(&mut rx, Some("planning"))["taskSlot"].clone();
    let turn = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({"sessionId":session}),
    )
    .await["turnId"]
        .clone();
    drop(rx);
    let submitted = call(&state, &tx, "plans.submit", json!({"sessionId":session,"turnId":turn,
        "kind":"goal","toolCallId":"auto","title":"Recovery","markdown":"# Goal\nTest","question":"Proceed?"})).await;
    assert_eq!(submitted["status"], "approved");
    {
        let st = state.lock().await;
        let payload: String = st
            .db
            .conn()
            .query_row(
                "SELECT payload_json FROM plan_task_slot_changes WHERE phase='queued'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&payload).unwrap()["automatic"],
            true
        );
    }
    drop(state);
    let state = Arc::new(Mutex::new(AppState::open(dir.path()).unwrap()));
    let (tx, mut rx) = mpsc::unbounded_channel();
    call(
        &state,
        &tx,
        "app.handshake",
        json!({"protocolVersion":PROTOCOL_VERSION}),
    )
    .await;
    let recovered = transition(&mut rx, Some("interrupted"));
    assert_eq!(recovered["taskSlot"]["id"], slot["id"]);
    assert!(recovered.get("execution").is_none());
    assert!(recovered.get("automatic").is_none());
    let pending = call(&state, &tx, "plans.pending", json!({"sessionId":session})).await;
    assert_eq!(pending["taskSlot"], recovered["taskSlot"]);
    assert!(drain(&mut rx).is_empty());
    assert!(
        call(&state, &tx, "plans.queuedExecutions", json!({})).await["executions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn persistent_task_slot_rpc_expiry_on_error_emits_same_task_planning() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = create(&state, &tx, dir.path(), "plan", "ask").await;
    let slot = transition(&mut rx, Some("planning"))["taskSlot"].clone();
    let turn = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({"sessionId":session}),
    )
    .await["turnId"]
        .clone();
    let submitted = call(
        &state,
        &tx,
        "plans.submit",
        json!({"sessionId":session,"turnId":turn,
        "toolCallId":"expire","title":"Expiry","markdown":"# Plan\nTest","question":"Proceed?"}),
    )
    .await;
    transition(&mut rx, Some("awaiting_approval"));
    let p = &submitted["proposal"];
    state
        .lock()
        .await
        .db
        .conn()
        .execute(
            "UPDATE plan_approvals SET expires_at=1 WHERE request_id=?1",
            params![p["id"].as_str().unwrap()],
        )
        .unwrap();
    let error = handle_request(
        state.clone(),
        "plans.resolve",
        json!({"sessionId":session,"turnId":turn,
        "toolCallId":"expire","proposalId":p["id"],"version":p["version"],"action":"reject"}),
        tx,
    )
    .await
    .unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "PLAN_APPROVAL_TIMEOUT");
    let expired = transition(&mut rx, Some("planning"));
    assert_eq!(expired["taskSlot"]["id"], slot["id"]);
}

#[tokio::test]
async fn persistent_task_slot_rpc_rejection_retains_complete_legacy_payload() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let session = create(&state, &tx, dir.path(), "goal", "ask").await;
    let slot = transition(&mut rx, Some("planning"))["taskSlot"].clone();
    let turn = call(
        &state,
        &tx,
        "session.beginTurn",
        json!({"sessionId":session}),
    )
    .await["turnId"]
        .clone();
    let submitted = call(&state, &tx, "plans.submit", json!({"sessionId":session,"turnId":turn,
        "kind":"goal","toolCallId":"reject","title":"Rejected","markdown":"# Goal\nTest","question":"Proceed?"})).await;
    transition(&mut rx, Some("awaiting_approval"));
    let p = &submitted["proposal"];
    call(&state, &tx, "plans.resolve", json!({"sessionId":session,"turnId":turn,
        "toolCallId":"reject","proposalId":p["id"],"version":p["version"],"action":"reject","feedback":"Revise"})).await;
    let rejected = transition(&mut rx, Some("planning"));
    assert_eq!(rejected["taskSlot"]["id"], slot["id"]);
    assert_eq!(rejected["action"], "reject");
    assert_eq!(rejected["kind"], "goal");
    assert_eq!(rejected["proposalId"], p["id"]);
    assert_eq!(rejected["proposal"]["status"], "rejected");
}
