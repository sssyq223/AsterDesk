use super::*;

fn slot(db: &Database, session: &str) -> PlanTaskSlot {
    PlanManager.task_slot(db, session).unwrap().unwrap()
}

fn proposal(db: &Database, root: &Path, session: &str, kind: &str) -> PlanProposal {
    let turn = live_turn(db, session);
    PlanManager
        .submit(
            db,
            PlanSubmitParams {
                workspace_root: root,
                session_id: session,
                turn_id: &turn,
                tool_call_id: &Uuid::new_v4().to_string(),
                kind,
                title: "Persistent task",
                markdown: "# Task\n- verify result",
                question: "Proceed?",
            },
        )
        .unwrap()
}

fn approve(db: &Database, root: &Path, p: &PlanProposal) -> PlanExecution {
    PlanManager
        .resolve(
            db,
            PlanResolveParams {
                workspace_root: Some(root),
                proposal_id: &p.id,
                session_id: &p.session_id,
                turn_id: &p.turn_id,
                tool_call_id: &p.tool_call_id,
                version: Some(p.version),
                action: "approve",
                target_permission_mode: Some("ask"),
            },
        )
        .unwrap()
        .execution
        .unwrap()
}

#[test]
fn persistent_task_slot_plan_and_goal_user_path_restart_resume_and_complete() {
    for kind in [KIND_PLAN, KIND_GOAL] {
        let (dir, db) = test_db();
        let root = dir.path().join("workspace");
        fs::create_dir_all(&root).unwrap();
        let session = sessions::create_session(
            &db,
            None,
            Some("agent".into()),
            None,
            None,
            Some(root.to_string_lossy().into_owned()),
        )
        .unwrap();
        let turn = live_turn(&db, &session.id);
        PlanManager
            .enter(&db, &session.id, &turn, "enter", kind)
            .unwrap();
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        let original = slot(&db, &session.id);
        assert_eq!(original.phase, "planning");
        let p = proposal(&db, &root, &session.id, kind);
        assert_eq!(slot(&db, &session.id).phase, "awaiting_approval");
        let execution = approve(&db, &root, &p);
        assert_eq!(slot(&db, &session.id).phase, "queued");
        sessions::end_turn(&db, &p.turn_id, "completed", None, None, false).unwrap();
        PlanManager.claim_execution(&db, &execution.id).unwrap();
        let run = live_turn(&db, &session.id);
        if kind == KIND_GOAL {
            PlanManager
                .record_goal_progress(
                    &db,
                    &execution.id,
                    &run,
                    1,
                    "progress",
                    json!({"saved":true}),
                )
                .unwrap();
        }
        sessions::end_turn(&db, &run, "aborted", None, None, false).unwrap();
        assert_eq!(slot(&db, &session.id).phase, "interrupted");
        drop(db);
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let interrupted = slot(&db, &session.id);
        assert_eq!(interrupted.id, original.id);
        assert_eq!(interrupted.phase, "interrupted");
        assert!(PlanManager
            .queued_executions(&db, Some(&session.id))
            .unwrap()
            .is_empty());
        assert_eq!(
            sessions::configure_session(&db, &session.id, kind, None, None)
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_OCCUPIED"
        );
        let turn = live_turn(&db, &session.id);
        assert_eq!(
            PlanManager
                .enter(&db, &session.id, &turn, "replacement", kind)
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_OCCUPIED"
        );
        assert_eq!(
            PlanManager
                .resume_task(
                    &db,
                    Some(&root),
                    &session.id,
                    &interrupted.id,
                    interrupted.version
                )
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_BUSY"
        );
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        let resumed = PlanManager
            .resume_task(
                &db,
                Some(&root),
                &session.id,
                &interrupted.id,
                interrupted.version,
            )
            .unwrap()
            .unwrap();
        assert_ne!(resumed.id, execution.id);
        assert_ne!(resumed.proposal_id, p.id);
        assert_eq!(
            get_proposal(&db, &p.id)
                .unwrap()
                .unwrap()
                .execution_id
                .as_deref(),
            Some(execution.id.as_str())
        );
        assert!(PlanManager
            .finish_execution(&db, &execution.id, EXECUTION_COMPLETED, None)
            .is_err());
        assert_eq!(
            slot(&db, &session.id).execution_id.as_deref(),
            Some(resumed.id.as_str())
        );
        assert_eq!(
            PlanManager
                .cancel_task(&db, &session.id, &interrupted.id, interrupted.version)
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_STALE"
        );
        let queued = slot(&db, &session.id);
        assert_eq!(
            PlanManager
                .cancel_task(&db, &session.id, &queued.id, queued.version)
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_BUSY"
        );
        PlanManager.claim_execution(&db, &resumed.id).unwrap();
        if kind == KIND_GOAL {
            let progress = PlanManager.goal_progress(&db, &resumed.id).unwrap();
            assert_eq!(progress["checkpoint"]["saved"], true);
            assert!(PlanManager
                .record_goal_completion(
                    &db,
                    &execution.id,
                    json!([{"id":"a","status":"met","evidence":"stale"}]),
                    "stale"
                )
                .is_err());
            assert_eq!(
                PlanManager
                    .finish_execution(&db, &resumed.id, EXECUTION_COMPLETED, None)
                    .unwrap_err()
                    .to_string(),
                "GOAL_COMPLETION_REQUIRED"
            );
            PlanManager
                .record_goal_completion(
                    &db,
                    &resumed.id,
                    json!([{"id":"a","status":"met","evidence":"verified"}]),
                    "done",
                )
                .unwrap();
        }
        PlanManager
            .finish_execution(&db, &resumed.id, EXECUTION_COMPLETED, None)
            .unwrap();
        assert!(PlanManager.task_slot(&db, &session.id).unwrap().is_none());
        sessions::configure_session(&db, &session.id, kind, None, None).unwrap();
        assert_ne!(slot(&db, &session.id).id, original.id);
    }
}

#[test]
fn persistent_task_slot_resume_revalidates_artifact_permissions_and_versions() {
    let (dir, db) = test_db();
    let p = submit(&PlanManager, &db, dir.path(), "permissions");
    let execution = approve(&db, dir.path(), &p);
    sessions::end_turn(&db, &p.turn_id, "completed", None, None, false).unwrap();
    PlanManager
        .finish_execution(&db, &execution.id, EXECUTION_INTERRUPTED, None)
        .unwrap();
    let current = slot(&db, &p.session_id);
    assert_eq!(
        PlanManager
            .resume_task(
                &db,
                Some(dir.path()),
                &p.session_id,
                "foreign",
                current.version
            )
            .unwrap_err()
            .to_string(),
        "TASK_SLOT_STALE"
    );
    sessions::configure_session_with_thinking(
        &db,
        &p.session_id,
        "agent",
        None,
        None,
        None,
        Some("auto"),
    )
    .unwrap();
    assert_eq!(
        PlanManager
            .resume_task(
                &db,
                Some(dir.path()),
                &p.session_id,
                &current.id,
                current.version
            )
            .unwrap_err()
            .to_string(),
        "TASK_SLOT_PERMISSION_CHANGED"
    );
    sessions::configure_session_with_thinking(
        &db,
        &p.session_id,
        "agent",
        None,
        None,
        None,
        Some("ask"),
    )
    .unwrap();
    let artifact = dir.path().join(&p.artifact.as_ref().unwrap().relative_path);
    fs::write(&artifact, "tampered").unwrap();
    assert!(PlanManager
        .resume_task(
            &db,
            Some(dir.path()),
            &p.session_id,
            &current.id,
            current.version
        )
        .is_err());
    assert_eq!(slot(&db, &p.session_id), current);
    PlanManager
        .cancel_task(&db, &p.session_id, &current.id, current.version)
        .unwrap();
    assert!(PlanManager.task_slot(&db, &p.session_id).unwrap().is_none());
    assert!(PlanManager
        .resume_task(
            &db,
            Some(dir.path()),
            &p.session_id,
            &current.id,
            current.version
        )
        .is_err());
    assert_eq!(
        get_proposal(&db, &p.id)
            .unwrap()
            .unwrap()
            .error_code
            .as_deref(),
        Some("TASK_CANCELLED")
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT count(*) FROM audit_log WHERE kind='plan_task_cancelled'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
}

#[test]
fn persistent_task_slot_draft_rejection_expiry_and_cancel_keep_identity() {
    for kind in [KIND_PLAN, KIND_GOAL] {
        let (dir, db) = test_db();
        let session =
            sessions::create_session(&db, None, Some(kind.into()), None, None, None).unwrap();
        let initial = slot(&db, &session.id);
        PlanManager.abort_session(&db, &session.id).unwrap();
        let interrupted = slot(&db, &session.id);
        assert!(PlanManager
            .resume_task(&db, None, &session.id, &interrupted.id, interrupted.version)
            .unwrap()
            .is_none());
        let p = proposal(&db, dir.path(), &session.id, kind);
        PlanManager
            .resolve(
                &db,
                PlanResolveParams {
                    workspace_root: None,
                    proposal_id: &p.id,
                    session_id: &session.id,
                    turn_id: &p.turn_id,
                    tool_call_id: &p.tool_call_id,
                    version: Some(p.version),
                    action: "reject",
                    target_permission_mode: None,
                },
            )
            .unwrap();
        assert_eq!(slot(&db, &session.id).id, initial.id);
        assert_eq!(slot(&db, &session.id).phase, "planning");
        sessions::end_turn(&db, &p.turn_id, "completed", None, None, false).unwrap();
        let expired = proposal(&db, dir.path(), &session.id, kind);
        db.conn()
            .execute(
                "UPDATE plan_approvals SET expires_at=1 WHERE request_id=?1",
                params![expired.id],
            )
            .unwrap();
        assert_eq!(slot(&db, &session.id).phase, "planning");
        assert_eq!(
            get_proposal(&db, &expired.id).unwrap().unwrap().status,
            STATUS_EXPIRED
        );
        let running = slot(&db, &session.id);
        assert_eq!(
            PlanManager
                .cancel_task(&db, &session.id, &running.id, running.version)
                .unwrap_err()
                .to_string(),
            "TASK_SLOT_BUSY"
        );
        sessions::end_turn(&db, &expired.turn_id, "error", Some("ERROR"), None, false).unwrap();
        let interrupted = slot(&db, &session.id);
        assert!(PlanManager
            .resume_task(&db, None, &session.id, &interrupted.id, interrupted.version)
            .unwrap()
            .is_none());
        let ready = slot(&db, &session.id);
        PlanManager
            .cancel_task(&db, &session.id, &ready.id, ready.version)
            .unwrap();
        assert!(PlanManager
            .cancel_task(&db, &session.id, &ready.id, ready.version)
            .is_err());
        assert_eq!(
            db.conn()
                .query_row(
                    "SELECT release_reason FROM plan_task_slots WHERE id=?1",
                    params![ready.id],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "cancelled"
        );
    }
}

#[test]
fn persistent_task_slot_fork_has_independent_planning_owner() {
    for kind in [KIND_PLAN, KIND_GOAL] {
        let (dir, db) = test_db();
        let source =
            sessions::create_session(&db, None, Some(kind.into()), None, None, None).unwrap();
        let original = proposal(&db, dir.path(), &source.id, kind);
        sessions::end_turn(&db, &original.turn_id, "completed", None, None, false).unwrap();
        let owner = slot(&db, &source.id);
        let sessions::ForkSessionResult::Created(child) =
            sessions::fork_session_through(&db, &source.id, None, None).unwrap()
        else {
            panic!("fork should create a session");
        };
        let child_owner = slot(&db, &child.summary.id);
        assert_ne!(child_owner.id, owner.id);
        assert_eq!(child_owner.kind, kind);
        assert_eq!(child_owner.phase, "planning");
        assert!(child_owner.proposal_id.is_none());
        assert!(child_owner.execution_id.is_none());
        let submitted = proposal(&db, dir.path(), &child.summary.id, kind);
        assert_ne!(submitted.id, original.id);
        assert_eq!(slot(&db, &source.id), owner);
        assert_eq!(
            get_proposal(&db, &original.id).unwrap().unwrap().status,
            STATUS_PENDING
        );
        sessions::end_turn(&db, &submitted.turn_id, "completed", None, None, false).unwrap();
        let child_owner = slot(&db, &child.summary.id);
        PlanManager
            .cancel_task(&db, &child.summary.id, &child_owner.id, child_owner.version)
            .unwrap();
        assert_eq!(slot(&db, &source.id), owner);
    }
}
