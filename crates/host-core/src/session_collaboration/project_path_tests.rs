use super::*;

#[test]
fn spawn_project_path_validates_registered_projects_worktrees_and_caller_scope() {
    use std::process::Command;

    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("pi.sqlite")).unwrap();

    let repo_a = temp.path().join("repo-a");
    let worktree_a = temp.path().join("repo-a-wt");
    let repo_b = temp.path().join("repo-b");
    let unregistered = temp.path().join("unregistered");
    for dir in [&repo_a, &repo_b, &unregistered] {
        std::fs::create_dir(dir).unwrap();
    }
    let git = |root: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&repo_a, &["init"]);
    git(
        &repo_a,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    );
    git(
        &repo_a,
        &["worktree", "add", "-b", "wt", worktree_a.to_str().unwrap()],
    );

    db.ensure_project(repo_a.to_str().unwrap(), true).unwrap();
    db.ensure_project(repo_b.to_str().unwrap(), true).unwrap();

    let assistant = session(&db, "Assistant");
    crate::assistant_identity::register(&db, &assistant).unwrap();
    let assistant_turn = sessions::begin_turn(&db, &assistant, None, None).unwrap();

    // 1. Registered project path succeeds for assistant and binds worker workspace.
    let spawned_a = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let worker_a = spawned_a["sessionId"].as_str().unwrap();
    let worker_a_detail = sessions::get_session(&db, worker_a).unwrap().unwrap();
    let expected_a = crate::db::canonical_project_path(
        &std::fs::canonicalize(&repo_a).unwrap().to_string_lossy(),
    );
    assert_eq!(worker_a_detail.summary.project_path, expected_a);

    // 2. Verified linked Git worktree of a registered project succeeds for assistant.
    let spawned_wt = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review worktree",
            "idempotencyKey": "spawn-wt",
            "projectPath": worktree_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let worker_wt = spawned_wt["sessionId"].as_str().unwrap();
    let worker_wt_detail = sessions::get_session(&db, worker_wt).unwrap().unwrap();
    let expected_wt = crate::db::canonical_project_path(
        &std::fs::canonicalize(&worktree_a)
            .unwrap()
            .to_string_lossy(),
    );
    assert_eq!(worker_wt_detail.summary.project_path, expected_wt);

    // 3. Idempotent retry with same projectPath succeeds; different projectPath conflicts.
    let retry_ok = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_a.to_str().unwrap()
        }),
    )
    .unwrap();
    assert_eq!(retry_ok["sessionId"].as_str().unwrap(), worker_a);
    let retry_conflict = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_b.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(
        retry_conflict.contains("IDEMPOTENCY_CONFLICT"),
        "{retry_conflict}"
    );

    // 4. Unregistered directory and relative paths are rejected.
    let unreg_err = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Inspect outside",
            "idempotencyKey": "spawn-unreg",
            "projectPath": unregistered.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(unreg_err.contains("PERMISSION_DENIED"), "{unreg_err}");
    let rel_err = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Inspect relative",
            "idempotencyKey": "spawn-rel",
            "projectPath": "relative/path"
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(rel_err.contains("INVALID_ARGUMENT"), "{rel_err}");

    // 5. Ordinary project-bound session cannot cross-project spawn into repo B,
    //    but may spawn into its own verified linked worktree.
    let ordinary_a = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            title: Some("Ordinary A".into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            project_path: expected_a.clone(),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    let ordinary_turn = sessions::begin_turn(&db, &ordinary_a, None, None).unwrap();
    let cross_err = spawn(
        &db,
        &json!({
            "sourceSessionId": ordinary_a,
            "sourceTurnId": ordinary_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Cross project",
            "idempotencyKey": "spawn-cross",
            "projectPath": repo_b.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(cross_err.contains("PERMISSION_DENIED"), "{cross_err}");

    let same_repo_wt = spawn(
        &db,
        &json!({
            "sourceSessionId": ordinary_a,
            "sourceTurnId": ordinary_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Worktree sibling",
            "idempotencyKey": "spawn-same-wt",
            "projectPath": worktree_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let sibling_detail = sessions::get_session(&db, same_repo_wt["sessionId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(sibling_detail.summary.project_path, expected_wt);
}

#[test]
fn assistant_spawn_nudges_when_omitted_project_path_references_single_registered_project() {
    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("pi.sqlite")).unwrap();

    let parent_dir = temp.path().join("mold-agent");
    let child_repo = parent_dir.join("MoldPilot");
    let other_repo = temp.path().join("AsterDesk");
    std::fs::create_dir_all(&child_repo).unwrap();
    std::fs::create_dir_all(&other_repo).unwrap();

    db.ensure_project(parent_dir.to_str().unwrap(), true)
        .unwrap();
    db.ensure_project(child_repo.to_str().unwrap(), true)
        .unwrap();
    db.ensure_project(other_repo.to_str().unwrap(), true)
        .unwrap();

    let expected_child = crate::db::canonical_project_path(
        &std::fs::canonicalize(&child_repo)
            .unwrap()
            .to_string_lossy(),
    )
    .unwrap();

    let assistant = session(&db, "Assistant");
    crate::assistant_identity::register(&db, &assistant).unwrap();
    let assistant_turn = sessions::begin_turn(&db, &assistant, None, None).unwrap();

    // 1. Omitted projectPath referencing nested child project returns exact self-healing hint.
    let err = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": format!("请只读核查 {} 根目录有哪些文件", child_repo.display()),
            "idempotencyKey": "spawn-forgot-project"
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("INVALID_ARGUMENT"), "{err}");
    assert!(err.contains(&expected_child), "{err}");

    // 2. Explicit empty projectPath="" allows intentional non-project scratch session even if path is mentioned.
    let explicit_empty = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": format!("不要修改 {}，仅在 scratch 目录运行检查", child_repo.display()),
            "projectPath": "",
            "idempotencyKey": "spawn-explicit-nonproject"
        }),
    )
    .unwrap();
    let empty_detail = sessions::get_session(&db, explicit_empty["sessionId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(empty_detail.summary.project_path, None);

    // 3. Omitted projectPath mentioning multiple distinct projects (e.g. "do not touch A or B") is not rejected.
    let multi_ref = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": format!("不碰 {} 和 {}，仅运行 sleep 30", other_repo.display(), child_repo.display()),
            "idempotencyKey": "spawn-multi-ref"
        }),
    )
    .unwrap();
    let multi_detail = sessions::get_session(&db, multi_ref["sessionId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(multi_detail.summary.project_path, None);
}
