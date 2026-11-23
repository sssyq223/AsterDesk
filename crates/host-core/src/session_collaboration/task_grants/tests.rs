use super::*;
fn session(db: &Database, path: &std::path::Path) -> String {
    sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            title: Some("task test".into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            project_path: Some(path.to_string_lossy().into()),
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id
}
fn setup(maximum: i64) -> (tempfile::TempDir, Database, Grant, String) {
    let dir = tempfile::tempdir_in(
        std::env::var("PI_SCRATCH_DIR")
            .unwrap_or_else(|_| std::env::temp_dir().to_string_lossy().into()),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("tasks.sqlite")).unwrap();
    let source = session(&db, dir.path());
    let worker = session(&db, dir.path());
    let turn = sessions::begin_turn(&db, &source, Some("provider"), Some("model")).unwrap();
    let result=create(&db,&json!({"sourceSessionId":source,"sourceTurnId":turn,"pluginId":"plugin","taskId":"task","providerId":"provider","modelId":"model","expiresAt":now_ms()+3_600_000,"maxDeliveries":maximum})).unwrap();
    let grant: Grant = serde_json::from_value(result["grant"].clone()).unwrap();
    (dir, db, grant, worker)
}
fn request(grant: &Grant, worker: &str, key: &str) -> Value {
    json!({"grantId":grant.id,"sessionId":worker,"content":"Continue project","idempotencyKey":key})
}
#[test]
fn task_grant_outlives_source_turn_and_survives_restart() {
    let (dir, db, grant, worker) = setup(8);
    db.conn()
        .execute(
            "UPDATE turns SET status='completed' WHERE id=?1",
            params![grant.source_turn_id],
        )
        .unwrap();
    drop(db);
    let db = Database::open(&dir.path().join("tasks.sqlite")).unwrap();
    let result = dispatch(&db, &request(&grant, &worker, "one")).unwrap();
    let id = result["message"]["id"].as_str().unwrap();
    let turn =
        super::super::settlement::begin_turn(&db, &worker, id, Some("provider"), Some("model"))
            .unwrap();
    assert!(!turn.is_empty());
    assert_eq!(
        get(&db, &grant.id).unwrap().source_turn_id,
        grant.source_turn_id
    );
}
#[test]
fn task_grant_delivery_is_idempotent_and_budgeted() {
    let (_dir, db, grant, worker) = setup(1);
    let input = request(&grant, &worker, "one");
    let first = dispatch(&db, &input).unwrap();
    assert_eq!(dispatch(&db, &input).unwrap(), first);
    let mut changed = input.clone();
    changed["content"] = json!("different");
    assert!(dispatch(&db, &changed)
        .unwrap_err()
        .to_string()
        .contains("IDEMPOTENCY_CONFLICT"));
    assert!(dispatch(&db, &request(&grant, &worker, "two"))
        .unwrap_err()
        .to_string()
        .contains("LIMIT_EXCEEDED"));
    db.conn()
        .execute(
            "DELETE FROM session_collaboration_messages WHERE id=?1",
            params![first["message"]["id"].as_str().unwrap()],
        )
        .unwrap();
    assert!(dispatch(&db, &input)
        .unwrap_err()
        .to_string()
        .contains("NOT_FOUND"));
    assert!(dispatch(&db, &request(&grant, &worker, "three"))
        .unwrap_err()
        .to_string()
        .contains("LIMIT_EXCEEDED"));
}
#[test]
fn task_grant_revoke_blocks_already_queued_delivery_but_keeps_receipt() {
    let (_dir, db, grant, worker) = setup(8);
    let input = request(&grant, &worker, "one");
    let receipt = dispatch(&db, &input).unwrap();
    assert!(handle(
        &db,
        "session.collaboration.taskGrant.revoke",
        &json!({"grantId":grant.id,"pluginId":"wrong","sourceSessionId":grant.source_session_id})
    )
    .is_err());
    handle(&db,"session.collaboration.taskGrant.revoke",&json!({"grantId":grant.id,"pluginId":grant.plugin_id,"sourceSessionId":grant.source_session_id})).unwrap();
    assert_eq!(dispatch(&db, &input).unwrap(), receipt);
    assert!(dispatch(&db, &request(&grant, &worker, "two")).is_err());
    assert!(super::super::settlement::begin_turn(
        &db,
        &worker,
        receipt["message"]["id"].as_str().unwrap(),
        Some("provider"),
        Some("model")
    )
    .unwrap_err()
    .to_string()
    .contains("revoked"));
}
#[test]
fn task_grant_enforces_scope_permissions_expiry_and_model_at_execution() {
    let (dir, db, grant, worker) = setup(8);
    let other = dir.path().join("other");
    std::fs::create_dir(&other).unwrap();
    let outsider = session(&db, &other);
    assert!(dispatch(&db, &request(&grant, &outsider, "outside")).is_err());
    let receipt = dispatch(&db, &request(&grant, &worker, "one")).unwrap();
    let id = receipt["message"]["id"].as_str().unwrap();
    assert!(super::super::settlement::begin_turn(
        &db,
        &worker,
        id,
        Some("provider"),
        Some("different")
    )
    .is_err());
    db.conn()
        .execute(
            "UPDATE sessions SET permission_mode='auto' WHERE id=?1",
            params![worker],
        )
        .unwrap();
    assert!(super::super::settlement::begin_turn(
        &db,
        &worker,
        id,
        Some("provider"),
        Some("model")
    )
    .is_err());
    db.conn()
        .execute(
            "UPDATE sessions SET permission_mode='ask' WHERE id=?1",
            params![worker],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE assistant_task_grants SET expires_at=0 WHERE id=?1",
            params![grant.id],
        )
        .unwrap();
    assert!(super::super::settlement::begin_turn(
        &db,
        &worker,
        id,
        Some("provider"),
        Some("model")
    )
    .is_err());
}
#[test]
fn task_grant_spawn_is_atomic_and_replay_does_not_duplicate_worker() {
    let (_dir, db, grant, _worker) = setup(8);
    let input =
        json!({"grantId":grant.id,"content":"Implement","title":"Worker","idempotencyKey":"spawn"});
    let first = dispatch(&db, &input).unwrap();
    assert_eq!(dispatch(&db, &input).unwrap(), first);
    let count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_collaboration_links",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
    let message = repository::get(&db, first["message"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(message.source_session_id, grant.source_session_id);
    assert!(!message.notify_on_completion);
}
#[test]
fn task_grant_creation_requires_live_turn_and_cannot_be_silently_extended() {
    let (_dir, db, grant, _) = setup(8);
    let original = json!({"sourceSessionId":grant.source_session_id,"sourceTurnId":grant.source_turn_id,"pluginId":grant.plugin_id,"taskId":grant.task_id,"providerId":grant.provider_id,"modelId":grant.model_id,"expiresAt":grant.expires_at,"maxDeliveries":grant.max_deliveries});
    assert_eq!(create(&db, &original).unwrap()["grant"]["id"], grant.id);
    let mut changed = original.clone();
    changed["expiresAt"] = json!(grant.expires_at + 1);
    assert!(create(&db, &changed)
        .unwrap_err()
        .to_string()
        .contains("IDEMPOTENCY_CONFLICT"));
    db.conn()
        .execute(
            "UPDATE turns SET status='completed' WHERE id=?1",
            params![grant.source_turn_id],
        )
        .unwrap();
    assert!(create(&db, &original).is_err());
}
#[test]
fn task_grant_v23_migration_preserves_existing_sessions() {
    let (dir, db, grant, _) = setup(8);
    let source = grant.source_session_id.clone();
    db.conn().execute_batch("DROP TABLE assistant_task_deliveries; DROP TABLE assistant_task_grants; PRAGMA user_version=23;").unwrap();
    drop(db);
    let db = Database::open(&dir.path().join("tasks.sqlite")).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert!(session_scope(&db, &source).is_ok());
    assert_eq!(
        db.conn()
            .query_row("SELECT COUNT(*) FROM assistant_task_grants", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn desktop_grant_has_no_fabricated_turn_and_cannot_be_forged_by_plugin() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("desktop.sqlite")).unwrap();
    let source = session(&db, dir.path());
    let input = json!({"taskId":"desktop-test","sourceSessionId":source,"expiresAt":now_ms()+60000,"maxDeliveries":8,"providerId":"provider","modelId":"model"});
    let value = handle(&db, "session.collaboration.taskGrant.createDesktop", &input).unwrap();
    let grant: Grant = serde_json::from_value(value["grant"].clone()).unwrap();
    assert_eq!(grant.plugin_id, DESKTOP_ASSISTANT);
    assert_eq!(grant.source_turn_id, "");
    assert_eq!(grant.permission_ceiling, "ask");
    let replay = handle(&db, "session.collaboration.taskGrant.createDesktop", &input).unwrap();
    assert_eq!(replay["grant"]["id"], value["grant"]["id"]);
    let mut forged = input.clone();
    forged["sourceTurnId"] = json!("fake");
    forged["pluginId"] = json!(DESKTOP_ASSISTANT);
    assert!(create(&db, &forged)
        .unwrap_err()
        .to_string()
        .contains("reserved"));
    let work = dispatch(
        &db,
        &json!({"grantId":grant.id,"idempotencyKey":"work","content":"implement"}),
    )
    .unwrap();
    let target = work["message"]["targetSessionId"].as_str().unwrap();
    let child = json!({"taskId":"child","sourceSessionId":target,"expiresAt":now_ms()+60000,"providerId":"provider","modelId":"model"});
    assert!(handle(&db, "session.collaboration.taskGrant.createDesktop", &child).is_err());
    handle(
        &db,
        "session.collaboration.taskGrant.revoke",
        &json!({"grantId":grant.id,"pluginId":DESKTOP_ASSISTANT,"sourceSessionId":source}),
    )
    .unwrap();
    assert!(dispatch(
        &db,
        &json!({"grantId":grant.id,"idempotencyKey":"again","content":"implement"})
    )
    .is_err());
}

#[test]
fn desktop_grant_accepts_verified_worktree_without_broadening_target_scope() {
    let temp = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let root = temp.path().join("repo");
    let linked = temp.path().join("linked workspace");
    std::fs::create_dir(&root).unwrap();
    let git = |args: &[&str]| {
        let result = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    };
    git(&["init"]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
    ]);
    git(&["worktree", "add", "-b", "linked", linked.to_str().unwrap()]);
    let db = Database::open(&temp.path().join("worktree.sqlite")).unwrap();
    let source = session(&db, temp.path());
    crate::assistant_identity::register(&db, &source).unwrap();
    db.ensure_project(root.to_str().unwrap(), true).unwrap();
    let canonical =
        canonical_project_path(&std::fs::canonicalize(&linked).unwrap().to_string_lossy()).unwrap();
    assert!(!db
        .list_projects()
        .unwrap()
        .iter()
        .any(|p| canonical_project_path(&p.path).as_ref() == Some(&canonical)));
    let input = json!({"taskId":"linked-task", "sourceSessionId":source, "projectPath":linked, "expiresAt":now_ms()+60000, "providerId":"provider", "modelId":"model"});
    let value = handle(&db, "session.collaboration.taskGrant.createDesktop", &input).unwrap();
    let grant: Grant = serde_json::from_value(value["grant"].clone()).unwrap();
    assert_eq!(grant.project_path, canonical);
    assert_eq!(grant.permission_ceiling, "ask");
    let main_worker = session(&db, &root);
    assert!(dispatch(&db, &request(&grant, &main_worker, "wrong-root")).is_err());
    let receipt = dispatch(
        &db,
        &json!({"grantId":grant.id,"idempotencyKey":"worktree-work","content":"inspect only"}),
    )
    .unwrap();
    let worker = receipt["message"]["targetSessionId"].as_str().unwrap();
    assert_eq!(session_scope(&db, worker).unwrap().0, canonical);
    let fake = temp.path().join("fake");
    std::fs::create_dir(&fake).unwrap();
    std::fs::copy(linked.join(".git"), fake.join(".git")).unwrap();
    let mut forged = input.clone();
    forged["taskId"] = json!("fake-task");
    forged["projectPath"] = json!(fake);
    assert!(handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &forged
    )
    .is_err());
}

#[test]
fn busy_target_blocks_new_delivery_but_replays_existing_receipt() {
    let (_dir, db, grant, worker) = setup(8);
    let first = dispatch(&db, &request(&grant, &worker, "first")).unwrap();
    let replay = dispatch(&db, &request(&grant, &worker, "first")).unwrap();
    assert_eq!(first["message"]["id"], replay["message"]["id"]);
    let error = dispatch(&db, &request(&grant, &worker, "second")).unwrap_err();
    assert!(error.to_string().contains("busy"));
    let count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM assistant_task_deliveries WHERE grant_id=?1",
            params![grant.id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn desktop_workers_inherit_explicit_source_permissions_without_upgrading_old_grants() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("permission-settings.sqlite")).unwrap();
    let source = session(&db, dir.path());
    let make_grant = |task: &str| {
        let value = handle(
            &db,
            "session.collaboration.taskGrant.createDesktop",
            &json!({
                "taskId": task, "sourceSessionId": source, "expiresAt": now_ms()+60000,
                "providerId": "provider", "modelId": "model", "maxDeliveries": 8
            }),
        )
        .unwrap();
        serde_json::from_value::<Grant>(value["grant"].clone()).unwrap()
    };
    let original = make_grant("original-ask");
    let work = dispatch(
        &db,
        &json!({"grantId":original.id,"idempotencyKey":"initial","content":"inspect"}),
    )
    .unwrap();
    let original_worker = work["message"]["targetSessionId"].as_str().unwrap();
    assert_eq!(
        permissions::effective_mode(&db, original_worker).unwrap(),
        "ask"
    );
    for mode in ["accept-edits", "auto"] {
        // Simulate the persisted result of an explicit desktop permission selection.
        db.conn()
            .execute(
                "UPDATE sessions SET permission_mode=?1 WHERE id=?2",
                params![mode, source],
            )
            .unwrap();
        assert!(dispatch(
            &db,
            &json!({"grantId":original.id,"idempotencyKey":mode,"content":"inspect"})
        )
        .is_err());
        assert_eq!(get(&db, &original.id).unwrap().permission_ceiling, "ask");
        assert_eq!(
            permissions::effective_mode(&db, original_worker).unwrap(),
            "ask"
        );
        let grant = make_grant(mode);
        assert_eq!(grant.permission_ceiling, mode);
        let delivery = dispatch(
            &db,
            &json!({"grantId":grant.id,"idempotencyKey":"new","content":"inspect"}),
        )
        .unwrap();
        let worker = delivery["message"]["targetSessionId"].as_str().unwrap();
        assert_eq!(permissions::effective_mode(&db, worker).unwrap(), mode);
        let message_id = delivery["message"]["id"].as_str().unwrap();
        super::super::settlement::begin_turn(
            &db,
            worker,
            message_id,
            Some("provider"),
            Some("model"),
        )
        .unwrap();
    }
}
