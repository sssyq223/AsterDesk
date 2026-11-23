use super::*;

#[test]
fn goal_finish_requires_a_durable_completion_audit() {
    let (dir, db) = test_db();
    let root = dir.path().join("workspace");
    fs::create_dir_all(&root).unwrap();
    let manager = PlanManager;
    let session = goal_session(&db, &root);
    let turn = live_turn(&db, &session.id);
    let proposal = manager
        .submit(
            &db,
            PlanSubmitParams {
                workspace_root: &root,
                session_id: &session.id,
                turn_id: &turn,
                tool_call_id: "goal-completion-call",
                kind: KIND_GOAL,
                title: "Ship durable goal",
                markdown: "# Goal\n## Acceptance criteria\n- tests pass\n- docs updated",
                question: "Approve this goal?",
            },
        )
        .unwrap();
    let execution = manager
        .resolve(
            &db,
            PlanResolveParams {
                workspace_root: Some(&root),
                proposal_id: &proposal.id,
                session_id: &proposal.session_id,
                turn_id: &proposal.turn_id,
                tool_call_id: &proposal.tool_call_id,
                version: Some(proposal.version),
                action: "approve",
                target_permission_mode: Some("accept-edits"),
            },
        )
        .unwrap()
        .execution
        .unwrap();
    let id = execution.id.clone();
    manager.claim_execution(&db, &id).unwrap();

    assert_eq!(
        manager
            .finish_execution(&db, &id, EXECUTION_COMPLETED, None)
            .unwrap_err()
            .to_string(),
        "GOAL_COMPLETION_REQUIRED"
    );
    assert_eq!(
        manager
            .record_goal_completion(
                &db,
                &id,
                serde_json::json!([
                    {"id": "tests", "status": "met", "evidence": "pnpm test"},
                    {"id": "docs", "status": "met", "evidence": "docs checked"}
                ]),
                "Both acceptance criteria are complete",
            )
            .unwrap()
            .state,
        EXECUTION_RUNNING
    );
    let completed = manager
        .finish_execution(&db, &id, EXECUTION_COMPLETED, None)
        .unwrap();
    assert_eq!(completed.state, EXECUTION_COMPLETED);

    let payload: String = db
        .conn()
        .query_row(
            "SELECT payload_json FROM audit_log WHERE kind = 'goal_completion_audit' ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let payload: serde_json::Value = serde_json::from_str(&payload).unwrap();
    assert_eq!(payload["executionId"], id);
    assert_eq!(payload["summary"], "Both acceptance criteria are complete");
    // Retries after a restart or transport timeout are idempotent.
    assert_eq!(
        manager
            .record_goal_completion(
                &db,
                &id,
                serde_json::json!([
                    {"id": "tests", "status": "met", "evidence": "pnpm test"},
                    {"id": "docs", "status": "met", "evidence": "docs checked"}
                ]),
                "Both acceptance criteria are complete",
            )
            .unwrap()
            .state,
        EXECUTION_COMPLETED
    );
}

#[test]
fn goal_progress_is_durable_idempotent_and_bounded() {
    let (dir, db) = test_db();
    let root = dir.path().join("workspace");
    fs::create_dir_all(&root).unwrap();
    let session = sessions::create_session(
        &db,
        Some("Goal".into()),
        Some("goal".into()),
        None,
        None,
        Some(root.to_string_lossy().into_owned()),
    )
    .unwrap();
    let turn = live_turn(&db, &session.id);
    let manager = PlanManager;
    let proposal = manager
        .submit(
            &db,
            PlanSubmitParams {
                workspace_root: &root,
                session_id: &session.id,
                turn_id: &turn,
                tool_call_id: "goal-progress-call",
                kind: KIND_GOAL,
                title: "Durable progress",
                markdown: "# Goal\n## Acceptance criteria\n- tests pass",
                question: "Approve?",
            },
        )
        .unwrap();
    let execution = manager
        .resolve(
            &db,
            PlanResolveParams {
                workspace_root: Some(&root),
                proposal_id: &proposal.id,
                session_id: &proposal.session_id,
                turn_id: &proposal.turn_id,
                tool_call_id: &proposal.tool_call_id,
                version: Some(proposal.version),
                action: "approve",
                target_permission_mode: Some("auto"),
            },
        )
        .unwrap()
        .execution
        .unwrap();
    manager.claim_execution(&db, &execution.id).unwrap();

    let first = manager
        .record_goal_progress(
            &db,
            &execution.id,
            "turn-1",
            1,
            "progress",
            json!({"phase": "working"}),
        )
        .unwrap();
    assert_eq!(first["continuationCount"], 1);
    assert_eq!(first["allowContinuation"], true);

    let claim = manager
        .claim_goal_continuation(&db, &execution.id, "turn-1", 1)
        .unwrap();
    assert_eq!(claim["admitted"], true);
    // A transport retry from the same turn reuses the original lease.
    assert_eq!(
        manager
            .claim_goal_continuation(&db, &execution.id, "turn-1", 1)
            .unwrap()["admitted"],
        true
    );
    // A second turn cannot issue the same continuation concurrently.
    assert_eq!(
        manager
            .claim_goal_continuation(&db, &execution.id, "turn-2", 1)
            .unwrap()["admitted"],
        false
    );

    // Replaying the same attempt after a bridge retry must not create a second
    // progress step or change the durable counters.
    let replay = manager
        .record_goal_progress(
            &db,
            &execution.id,
            "turn-1",
            1,
            "progress",
            json!({"phase": "working"}),
        )
        .unwrap();
    assert_eq!(replay["continuationCount"], 1);
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT COUNT(*) FROM audit_log WHERE kind = 'goal_progress'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );

    for attempt in 2..=4 {
        let state = manager
            .record_goal_progress(
                &db,
                &execution.id,
                &format!("turn-{attempt}"),
                attempt,
                "no_progress",
                json!({"phase": "blocked"}),
            )
            .unwrap();
        if attempt < 4 {
            assert_eq!(state["allowContinuation"], true);
        } else {
            assert_eq!(state["allowContinuation"], false);
            assert_eq!(state["stopReason"], "no_progress_threshold_reached");
        }
    }

    // A fresh manager reads the same state from the database.
    let restored = PlanManager.goal_progress(&db, &execution.id).unwrap();
    assert_eq!(restored["continuationCount"], 4);
    assert_eq!(restored["consecutiveNoProgress"], 3);
}
