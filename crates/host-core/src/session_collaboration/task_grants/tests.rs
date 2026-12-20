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
fn pathless_assistant_requires_explicit_authorized_project() {
    let (dir, db, _, worker) = setup(8);
    let source = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    let method = "session.collaboration.taskGrant.createDesktop";
    let mut input = json!({
        "sourceSessionId": source, "taskId": "pathless", "projectPath": dir.path(),
        "expiresAt": now_ms() + 60_000, "providerId": "provider", "modelId": "model",
    });
    db.ensure_project(dir.path().to_str().unwrap(), true)
        .unwrap();
    assert!(handle(&db, method, &input).is_err());
    crate::assistant_identity::register(&db, &source).unwrap();
    input.as_object_mut().unwrap().remove("projectPath");
    assert!(handle(&db, method, &input).is_err());
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    input["projectPath"] = json!(outside);
    assert!(handle(&db, method, &input).is_err());
    input["projectPath"] = json!(dir.path());
    let granted = handle(&db, method, &input).unwrap();
    let grant: Grant = serde_json::from_value(granted["grant"].clone()).unwrap();
    assert_eq!(grant.permission_ceiling, "ask");
    assert_eq!(grant.project_path, session_scope(&db, &worker).unwrap().0);
    assert!(session_scope(&db, &source).is_err());
    let result = dispatch(&db, &request(&grant, &worker, "task:work:0")).unwrap();
    assert_eq!(result["message"]["sourceSessionId"], source);
    assert_eq!(result["message"]["targetSessionId"], worker);
    db.conn()
        .execute("UPDATE sessions SET deleted_at=1 WHERE id=?1", [source])
        .unwrap();
    input["taskId"] = json!("deleted-source");
    assert!(handle(&db, method, &input).is_err());
    assert!(super::super::settlement::begin_turn(
        &db,
        &worker,
        result["message"]["id"].as_str().unwrap(),
        Some("provider"),
        Some("model")
    )
    .is_err());
}

#[test]
fn receipt_ownership_can_require_the_exact_delivery_key() {
    let (_dir, db, grant, worker) = setup(8);
    let delivery = dispatch(&db, &request(&grant, &worker, "task:work:1")).unwrap();
    let method = "session.collaboration.taskGrant.ownsReceipt";
    let mut check = json!({"grantId": grant.id, "messageId": delivery["message"]["id"]});
    assert_eq!(handle(&db, method, &check).unwrap(), json!({"owned":true}));
    check["idempotencyKey"] = json!("task:work:1");
    assert_eq!(handle(&db, method, &check).unwrap(), json!({"owned":true}));
    for key in ["task:work:0", "task:review:1"] {
        check["idempotencyKey"] = json!(key);
        assert_eq!(handle(&db, method, &check).unwrap(), json!({"owned":false}));
    }
    for invalid in [Value::Null, json!(" "), json!(12), json!("x".repeat(81))] {
        check["idempotencyKey"] = invalid;
        assert!(handle(&db, method, &check).is_err());
    }
}

#[test]
fn desktop_delivery_lookup_is_read_only_and_reconciles_after_revocation_and_restart() {
    let (dir, db, prior, worker) = setup(8);
    let source = prior.source_session_id;
    let input = json!({
        "sourceSessionId": source, "taskId": "desktop-recovery", "maxDeliveries": 1,
        "expiresAt": now_ms() + 60_000, "providerId": "provider", "modelId": "model",
    });
    let granted = handle(&db, "session.collaboration.taskGrant.createDesktop", &input).unwrap();
    let grant: Grant = serde_json::from_value(granted["grant"].clone()).unwrap();
    let lookup = "session.collaboration.taskGrant.lookupDelivery";
    let plugin_input = json!({
        "grantId": prior.id, "sourceSessionId": source, "pluginId": prior.plugin_id,
        "idempotencyKey": "task:work:0"
    });
    assert!(handle(&db, lookup, &plugin_input).is_err());
    let params = json!({
        "grantId": grant.id, "sourceSessionId": source,
        "pluginId": DESKTOP_ASSISTANT, "idempotencyKey": "task:work:0"
    });
    assert_eq!(
        handle(&db, lookup, &params).unwrap(),
        json!({"receipt":null})
    );
    let delivery = dispatch(&db, &request(&grant, &worker, "task:work:0")).unwrap();
    let expected = json!({"receipt":{"sessionId":worker,"messageId":delivery["message"]["id"]}});
    assert_eq!(handle(&db, lookup, &params).unwrap(), expected);
    let id = delivery["message"]["id"].as_str().unwrap();
    assert_eq!(repository::get(&db, id).unwrap().unwrap().status, "queued");
    handle(&db, "session.collaboration.taskGrant.revoke", &params).unwrap();
    drop(db);
    let db = Database::open(&dir.path().join("tasks.sqlite")).unwrap();
    assert_eq!(handle(&db, lookup, &params).unwrap(), expected);
    let mut missing = params.clone();
    missing["idempotencyKey"] = json!("task:review:0");
    assert_eq!(
        handle(&db, lookup, &missing).unwrap(),
        json!({"receipt":null})
    );
    for field in ["grantId", "sourceSessionId", "pluginId", "idempotencyKey"] {
        let mut forged = params.clone();
        forged[field] = if field == "idempotencyKey" {
            Value::Null
        } else {
            json!("unrelated")
        };
        assert!(handle(&db, lookup, &forged).is_err());
    }
    assert!(get(&db, &grant.id).unwrap().revoked_at.is_some());
    // A queue-less delivery becomes interrupted at startup. Looking it up
    // must neither admit the work again nor manufacture a terminal success.
    assert_eq!(
        repository::get(&db, id).unwrap().unwrap().status,
        "interrupted"
    );
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET source_session_id='different' WHERE id=?1",
            [id],
        )
        .unwrap();
    assert!(handle(&db, lookup, &params).is_err());
    db.conn()
        .execute(
            "DELETE FROM session_collaboration_messages WHERE id=?1",
            [id],
        )
        .unwrap();
    let error = handle(&db, lookup, &params).unwrap_err();
    assert!(error.to_string().contains("NOT_FOUND"));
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
    let direct_high = super::super::handle(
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
    let turn_id = super::super::settlement::begin_turn(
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
    let callback = super::super::settlement::settle_turn(&db, &turn_id)
        .unwrap()
        .expect("completion callback should be queued for assistant");
    assert_eq!(callback.kind, "completion");
    assert_eq!(callback.source_session_id, worker_id);
    assert_eq!(callback.target_session_id, source);
    assert_eq!(callback.plugin_id, DESKTOP_ASSISTANT);
    assert!(callback.content.contains("最近 3 条提交已整理完毕"));
}

#[test]
fn desktop_projectless_grant_spawns_scratch_worker_and_blocks_project_targets() {
    let dir = tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap();
    let db = Database::open(&dir.path().join("projectless-grant.sqlite")).unwrap();
    // Create a pathless personal assistant session and register a separate project.
    let project_dir = dir.path().join("registered-project");
    std::fs::create_dir_all(&project_dir).unwrap();
    let project_str = project_dir.to_string_lossy().to_string();
    db.ensure_project(&project_str, true).unwrap();
    let source = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            project_path: None,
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

    // Without allowProjectless, omitting projectPath still fails closed.
    assert!(handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "no-opt-in",
            "sourceSessionId": source,
            "expiresAt": now_ms() + 3_600_000,
            "providerId": "provider",
            "modelId": "model",
            "maxDeliveries": 8
        }),
    )
    .is_err());

    // With explicit allowProjectless: true, a desktop grant succeeds with empty project_path.
    let value = handle(
        &db,
        "session.collaboration.taskGrant.createDesktop",
        &json!({
            "taskId": "daily-briefing",
            "sourceSessionId": source,
            "expiresAt": now_ms() + 3_600_000,
            "allowProjectless": true,
            "providerId": "provider",
            "modelId": "model",
            "maxDeliveries": 8
        }),
    )
    .unwrap();
    let grant = serde_json::from_value::<Grant>(value["grant"].clone()).unwrap();
    assert_eq!(grant.project_path, "");

    // Spawning via a projectless grant creates a scratch worker with project_path = None.
    let delivery = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "daily-briefing:work:0",
            "content": "Fetch daily AI headlines",
            "title": "执行 · 每日简报",
            "notifyOnCompletion": true
        }),
    )
    .unwrap();
    let worker_id = delivery["message"]["targetSessionId"].as_str().unwrap();
    let worker = sessions::get_session(&db, worker_id).unwrap().unwrap();
    assert_eq!(worker.summary.project_path, None);
    assert_eq!(
        permissions::effective_mode(&db, worker_id).unwrap(),
        "accept-edits"
    );

    // Complete occurrence 0, then verify session.list + session.collaboration.status + taskGrant.dispatch
    // can reuse the exact same projectless worker session for occurrence 1.
    let turn_id = super::super::settlement::begin_turn(
        &db,
        worker_id,
        delivery["message"]["id"].as_str().unwrap(),
        Some("provider"),
        Some("model"),
    )
    .unwrap();
    db.conn()
        .execute(
            "UPDATE turns SET status='completed' WHERE id=?1",
            params![turn_id],
        )
        .unwrap();
    super::super::settlement::settle_turn(&db, &turn_id).unwrap();
    let listed = sessions::list_sessions(&db).unwrap();
    let listed_worker = listed
        .iter()
        .find(|s| s.id == worker_id)
        .expect("projectless worker must appear in session.list");
    assert_eq!(listed_worker.project_path, None);
    let live = super::super::handle(
        &db,
        "session.collaboration.status",
        &json!({ "sessionId": worker_id }),
    )
    .unwrap();
    assert_eq!(live["status"].as_str(), Some("completed"));
    let second_delivery = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "daily-briefing:work:occ1:0",
            "sessionId": worker_id,
            "content": "Fetch next day AI headlines",
            "title": "执行 · 每日简报",
            "notifyOnCompletion": true
        }),
    )
    .unwrap();
    assert_eq!(
        second_delivery["message"]["targetSessionId"].as_str(),
        Some(worker_id)
    );

    // Least privilege: a projectless grant CANNOT target a project-bound session.
    let project_session = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            project_path: Some(project_str),
            title: Some("Project Session".into()),
            mode: Some("agent".into()),
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            permission_mode: Some("accept-edits".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    let denied = dispatch(
        &db,
        &json!({
            "grantId": grant.id,
            "idempotencyKey": "daily-briefing:cross-project",
            "sessionId": project_session,
            "content": "Should be rejected"
        }),
    );
    assert!(denied.is_err());
    assert!(denied
        .unwrap_err()
        .to_string()
        .contains("target outside task workspace"));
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
    super::super::handle(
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
    let turn2 = super::super::settlement::begin_turn(
        &db,
        &worker,
        second_id,
        Some("provider"),
        Some("model"),
    )
    .unwrap();
    sessions::end_turn(&db, &turn2, "aborted", None, None, false).unwrap();
    let cb2 = super::super::settlement::settle_turn(&db, &turn2)
        .unwrap()
        .expect("aborted turn with notifyOnCompletion should emit callback");
    assert!(cb2.content.contains("USER_CANCELLED: stopped by user"));
}
