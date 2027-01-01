use super::*;
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

pub(super) fn setup(root: &Path) -> (AppState, Value, std::path::PathBuf) {
    let mut state = AppState::open(root).unwrap();
    state.handshook = true;
    let plugin = root.join("test-extension");
    std::fs::create_dir_all(&plugin).unwrap();
    std::fs::write(plugin.join("main.js"), "export function onLoad() {}").unwrap();
    std::fs::write(plugin.join("agent.ts"), "export default function() {}").unwrap();
    std::fs::write(
        plugin.join("manifest.json"),
        json!({
            "schemaVersion":1,"id":"demo.notes","name":"Notes","version":"1.0.0","main":"main.js",
            "permissions":["agent.extension"],"contributes":{"agentExtensions":["agent.ts"],
            "contextStrategies":[{"id":"notes","name":"Notes","apiVersion":1}]}
        })
        .to_string(),
    )
    .unwrap();
    state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
    state
        .db
        .set_setting("app", &json!({"contextStrategy":"plugin:demo.notes/notes"}))
        .unwrap();
    let session = sessions::create_session(&state.db, None, None, None, None, None).unwrap();
    append(&state, &session.id, "first", "hello");
    let owner = json!({"sessionId":session.id,"pluginId":"demo.notes","strategyId":"notes",
        "leaseId":uuid::Uuid::new_v4().to_string(),"operationId":uuid::Uuid::new_v4().to_string(),
        "sourceGeneration":1,"leaseGeneration":1,"operationGeneration":1});
    acquire(&mut state, &owner);
    (state, owner, plugin)
}
pub(super) fn append(state: &AppState, session: &str, id: &str, text: &str) {
    let message = serde_json::from_value(
        json!({"id":id,"role":"user","content":text,"createdAt":"2027-01-01T00:00:00Z"}),
    )
    .unwrap();
    sessions::append_message(&state.db, session, &message, None).unwrap();
}
fn acquire(state: &mut AppState, owner: &Value) {
    dispatch(state, "contextStrategy.open", owner).unwrap();
    dispatch(state, "contextStrategy.begin", owner).unwrap();
}
fn read(state: &mut AppState, owner: &Value) -> Value {
    dispatch(state, "contextStrategy.read", owner).unwrap()
}
pub(super) fn write_request(state: &mut AppState, owner: &Value) -> Value {
    let snapshot = read(state, owner);
    let mut request = owner.clone();
    request["history"] = snapshot["history"].clone();
    request["revision"] = snapshot["revision"].clone();
    request["values"] = json!({"note":"cache-only"});
    request
}

#[tokio::test]
async fn public_rpc_load_select_read_write_validate_history_and_restart() {
    let root = tempfile::tempdir().unwrap();
    let (state, owner, _) = setup(root.path());
    assert_eq!(
        state.plugins.get("demo.notes").unwrap().context_strategies[0]["id"],
        "notes"
    );
    let state = Arc::new(Mutex::new(state));
    let call = |method: &'static str, input: Value| {
        let state = state.clone();
        async move {
            let (tx, _rx) = mpsc::unbounded_channel();
            super::super::handle_request(state, method, input, tx).await
        }
    };
    call("contextStrategy.open", owner.clone()).await.unwrap();
    call("contextStrategy.begin", owner.clone()).await.unwrap();
    let snapshot = call("contextStrategy.read", owner.clone()).await.unwrap();
    let mut write = owner.clone();
    write["history"] = snapshot["history"].clone();
    write["revision"] = snapshot["revision"].clone();
    write["values"] = json!({"note":"cache-only"});
    assert_eq!(
        call("contextStrategy.validate", write.clone())
            .await
            .unwrap()["ok"],
        true
    );
    assert_eq!(
        call("contextStrategy.write", write.clone()).await.unwrap()["ok"],
        true
    );
    assert!(call("contextStrategy.write", write).await.is_err());
    assert_eq!(
        call("contextStrategy.history", owner.clone())
            .await
            .unwrap()["messages"][0]["text"],
        "hello"
    );
    call("contextStrategy.cancel", owner.clone()).await.unwrap();
    assert!(call("contextStrategy.read", owner.clone()).await.is_err());
    call("contextStrategy.close", owner.clone()).await.unwrap();
    assert!(call("contextStrategy.open", owner.clone()).await.is_err());
    drop(state);
    let mut state = AppState::open(root.path()).unwrap();
    acquire(&mut state, &owner);
    assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
}

#[test]
fn live_authorization_rechecks_permissions_scope_selection_owner_and_manifest() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, owner, plugin) = setup(root.path());
    for field in ["sessionId", "pluginId", "strategyId"] {
        let mut bad = owner.clone();
        bad[field] = json!("other");
        assert!(dispatch(&mut state, "contextStrategy.read", &bad).is_err());
    }
    let pending = write_request(&mut state, &owner);
    state.plugins.set_enabled("demo.notes", false).unwrap();
    assert!(state
        .plugins
        .get("demo.notes")
        .unwrap()
        .context_strategies
        .is_empty());
    assert!(dispatch(&mut state, "contextStrategy.write", &pending).is_err());
    state.plugins.set_enabled("demo.notes", true).unwrap();
    state
        .plugins
        .revoke_permissions("demo.notes", vec!["agent.extension".into()])
        .unwrap();
    assert!(state
        .plugins
        .get("demo.notes")
        .unwrap()
        .context_strategies
        .is_empty());
    assert!(dispatch(&mut state, "contextStrategy.history", &owner).is_err());
    state
        .plugins
        .grant_permissions("demo.notes", vec!["agent.extension".into()])
        .unwrap();
    state
        .plugins
        .set_scope(
            "demo.notes",
            serde_json::from_value(json!({"mode":"projects","projects":["D:/other"]})).unwrap(),
        )
        .unwrap();
    assert!(dispatch(&mut state, "contextStrategy.validate", &pending).is_err());
    state
        .plugins
        .set_scope("demo.notes", Default::default())
        .unwrap();
    state
        .db
        .set_setting("app", &json!({"contextStrategy":"pi-desktop"}))
        .unwrap();
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_ok());
    assert!(dispatch(&mut state, "contextStrategy.open", &owner).is_err());
    state
        .db
        .set_setting("app", &json!({"contextStrategy":"plugin:demo.notes/notes"}))
        .unwrap();
    std::fs::write(plugin.join("manifest.json"), "{}").unwrap();
    assert!(state
        .plugins
        .get("demo.notes")
        .unwrap()
        .context_strategies
        .is_empty());
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_err());
}

#[test]
fn revisions_reject_same_size_rewrites_and_cache_quotas_are_enforced() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, owner, _) = setup(root.path());
    let pending = write_request(&mut state, &owner);
    let path =
        transcripts::transcript_path(root.path(), owner["sessionId"].as_str().unwrap()).unwrap();
    let original = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, original.replace("hello", "world")).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.write", &pending).is_err());
    let valid = write_request(&mut state, &owner);
    for values in [
        json!({"":"bad"}),
        json!({"note":false}),
        json!({"note":"x".repeat(256*1024)}),
        json!({"x".repeat(129):"bad"}),
        Value::Object((0..129).map(|n| (format!("k{n}"), json!("v"))).collect()),
    ] {
        let mut input = valid.clone();
        input["values"] = values;
        assert!(dispatch(&mut state, "contextStrategy.write", &input).is_err());
    }
    dispatch(&mut state, "contextStrategy.write", &valid).unwrap();
    let pending = write_request(&mut state, &owner);
    append(
        &state,
        owner["sessionId"].as_str().unwrap(),
        "second",
        "next",
    );
    assert!(dispatch(&mut state, "contextStrategy.validate", &pending).is_err());
    assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
    state
        .db
        .conn()
        .execute(
            "UPDATE messages SET text='edited' WHERE session_id=?1 AND role='user'",
            [owner["sessionId"].as_str().unwrap()],
        )
        .unwrap();
    assert_eq!(read(&mut state, &owner)["values"], json!({}));
}

#[test]
fn history_is_paged_text_only_and_unicode_bounded() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, owner, _) = setup(root.path());
    for n in 0..33 {
        append(
            &state,
            owner["sessionId"].as_str().unwrap(),
            &format!("m{n}"),
            &"🧭".repeat(8193),
        );
    }
    let page = dispatch(&mut state, "contextStrategy.history", &owner).unwrap();
    assert_eq!(page["messages"].as_array().unwrap().len(), 32);
    assert_eq!(page["messages"][0]["text"], "🧭".repeat(8192));
    assert_eq!(page["hasMoreBefore"], true);
    let mut previous = owner.clone();
    previous["beforeItemId"] = page["messages"][0]["id"].clone();
    let page = dispatch(&mut state, "contextStrategy.history", &previous).unwrap();
    assert_eq!(page["messages"].as_array().unwrap().len(), 2);
    assert_eq!(page["hasMoreBefore"], false);
    previous["beforeItemId"] = json!("missing");
    assert!(dispatch(&mut state, "contextStrategy.history", &previous).is_err());
}

#[test]
fn checkpoints_clear_disposable_cache_without_changing_existing_checkpoint_contract() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, owner, _) = setup(root.path());
    let pending = write_request(&mut state, &owner);
    dispatch(&mut state, "contextStrategy.write", &pending).unwrap();
    let record = serde_json::from_value(json!({"id":"cp","summary":"existing summary","throughMessageId":"first","tokensBefore":100,"createdAt":"2027-01-01T00:01:00Z"})).unwrap();
    sessions::append_compaction(&state.db, owner["sessionId"].as_str().unwrap(), &record).unwrap();
    assert_eq!(read(&mut state, &owner)["values"], json!({}));
}

#[test]
fn v38_upgrade_preserves_experts_and_sessions_then_uninstall_and_delete_clean_cache() {
    let root = tempfile::tempdir().unwrap();
    let (state, mut owner, _) = setup(root.path());
    let session = owner["sessionId"].as_str().unwrap();
    let prepared = json!({
        "version": 1, "id": "prepared-before-upgrade", "throughMessageId": "first",
        "phase": "prepared", "attempt": 2, "startedAt": "2027-01-01T12:00:00Z"
    });
    state
        .db
        .kv_set("session.compaction-progress.v1", session, &prepared)
        .unwrap();
    state.db.conn().execute_batch("DROP TABLE context_strategy_cache; DROP TRIGGER context_cache_delete; DROP TRIGGER context_cache_edit; PRAGMA user_version=38;").unwrap();
    drop(state);
    let mut state = AppState::open(root.path()).unwrap();
    acquire(&mut state, &owner);
    let mut interrupted = prepared;
    interrupted["phase"] = json!("interrupted");
    assert_eq!(
        state
            .db
            .kv_get("session.compaction-progress.v1", session)
            .unwrap(),
        Some(interrupted)
    );
    assert_eq!(
        state
            .db
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        39
    );
    assert!(
        sessions::get_session_summary(&state.db, owner["sessionId"].as_str().unwrap())
            .unwrap()
            .is_some()
    );
    state
        .db
        .conn()
        .prepare("SELECT * FROM expert_confirmations")
        .unwrap();
    let pending = write_request(&mut state, &owner);
    dispatch(&mut state, "contextStrategy.write", &pending).unwrap();
    state.db.conn().execute_batch("CREATE TRIGGER block_cleanup BEFORE DELETE ON context_strategy_cache BEGIN SELECT RAISE(ABORT,'blocked'); END;").unwrap();
    assert!(uninstall_plugin(&mut state, "demo.notes").is_err());
    assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
    state
        .db
        .conn()
        .execute_batch("DROP TRIGGER block_cleanup;")
        .unwrap();
    assert!(uninstall_plugin(&mut state, "demo.notes").unwrap());
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_err());
    assert_eq!(
        state
            .db
            .conn()
            .query_row("SELECT count(*) FROM context_strategy_cache", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let plugin = root.path().join("test-extension");
    state.plugins.load_dev(plugin.to_str().unwrap()).unwrap();
    owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    owner["leaseGeneration"] = json!(owner["leaseGeneration"].as_u64().unwrap() + 1);
    acquire(&mut state, &owner);
    let pending = write_request(&mut state, &owner);
    dispatch(&mut state, "contextStrategy.write", &pending).unwrap();
    sessions::delete_session(&state.db, owner["sessionId"].as_str().unwrap()).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.history", &owner).is_err());
    assert_eq!(
        state
            .db
            .conn()
            .query_row("SELECT count(*) FROM context_strategy_cache", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn selection_accepts_only_the_existing_default_and_namespaced_plugins() {
    for key in ["pi-desktop", "plugin:demo.notes/notes"] {
        assert!(validate_setting(&json!({"contextStrategy":key})).is_ok());
    }
    for key in [
        json!("codex"),
        json!(null),
        json!(42),
        json!("plugin:demo/a/b"),
    ] {
        assert!(validate_setting(&json!({"contextStrategy":key})).is_err());
    }
    assert!(validate_setting(&json!({})).is_ok());
}

#[test]
fn acquisition_selection_and_cancel_close_fence_late_writes() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, mut owner, _) = setup(root.path());
    owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    owner["leaseGeneration"] = json!(owner["leaseGeneration"].as_u64().unwrap() + 1);
    owner["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    dispatch(&mut state, "contextStrategy.open", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    let pending = write_request(&mut state, &owner);
    state
        .db
        .set_setting("app", &json!({"contextStrategy":"pi-desktop"}))
        .unwrap();
    assert!(dispatch(&mut state, "contextStrategy.open", &owner).is_err());
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.write", &pending).unwrap();
    let pending = write_request(&mut state, &owner);
    let mut foreign = owner.clone();
    foreign["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    dispatch(&mut state, "contextStrategy.cancel", &foreign).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.validate", &pending).is_ok());
    dispatch(&mut state, "contextStrategy.cancel", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.cancel", &owner).unwrap();
    for method in [
        "contextStrategy.read",
        "contextStrategy.validate",
        "contextStrategy.write",
        "contextStrategy.history",
    ] {
        assert!(dispatch(&mut state, method, &pending).is_err(), "{method}");
    }
    owner["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    owner["operationGeneration"] = json!(owner["operationGeneration"].as_u64().unwrap() + 1);
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    // Cancellation fences future writes, not cache writes accepted before it.
    assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
    let pending = write_request(&mut state, &owner);
    foreign["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    dispatch(&mut state, "contextStrategy.close", &foreign).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.validate", &pending).is_ok());
    dispatch(&mut state, "contextStrategy.close", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.close", &owner).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.write", &pending).is_err());
    assert!(dispatch(&mut state, "contextStrategy.begin", &owner).is_err());
}

#[test]
fn replacement_and_restart_reject_old_lease_and_invalid_ids() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, mut owner, _) = setup(root.path());
    owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    owner["leaseGeneration"] = json!(owner["leaseGeneration"].as_u64().unwrap() + 1);
    owner["operationId"] = json!(uuid::Uuid::new_v4().to_string());
    dispatch(&mut state, "contextStrategy.open", &owner).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_err());
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    let old = owner.clone();
    owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    owner["leaseGeneration"] = json!(owner["leaseGeneration"].as_u64().unwrap() + 1);
    dispatch(&mut state, "contextStrategy.open", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.cancel", &old).unwrap();
    dispatch(&mut state, "contextStrategy.close", &old).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.read", &old).is_err());
    assert!(dispatch(&mut state, "contextStrategy.begin", &old).is_err());
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_ok());
    for field in ["leaseId", "operationId"] {
        for value in [json!(null), json!(""), json!("not-a-uuid")] {
            let mut bad = owner.clone();
            bad[field] = value;
            assert!(dispatch(&mut state, "contextStrategy.begin", &bad).is_err());
        }
    }
    drop(state);
    let mut state = AppState::open(root.path()).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_err());
    dispatch(&mut state, "contextStrategy.open", &owner).unwrap();
    dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_ok());
}

#[test]
fn public_rpc_long_lifecycle_preserves_cache_and_fences_old_generations() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, mut owner, _) = setup(root.path());
    for generation in 2..=1201 {
        owner["operationGeneration"] = json!(generation);
        owner["operationId"] = json!(uuid::Uuid::new_v4().to_string());
        dispatch(&mut state, "contextStrategy.begin", &owner).unwrap();
        let pending = write_request(&mut state, &owner);
        dispatch(&mut state, "contextStrategy.write", &pending).unwrap();
        dispatch(&mut state, "contextStrategy.cancel", &owner).unwrap();
        assert!(dispatch(&mut state, "contextStrategy.write", &pending).is_err());
        assert!(dispatch(&mut state, "contextStrategy.begin", &owner).is_err());
    }
    let first = owner.clone();
    dispatch(&mut state, "contextStrategy.close", &owner).unwrap();
    for generation in 2..=151 {
        owner["leaseGeneration"] = json!(generation);
        owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
        owner["operationGeneration"] = json!(1);
        owner["operationId"] = json!(uuid::Uuid::new_v4().to_string());
        acquire(&mut state, &owner);
        assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
        dispatch(&mut state, "contextStrategy.cancel", &owner).unwrap();
        dispatch(&mut state, "contextStrategy.close", &owner).unwrap();
        assert!(dispatch(&mut state, "contextStrategy.open", &first).is_err());
    }
    let previous = owner.clone();
    owner["sourceGeneration"] = json!(2);
    owner["leaseGeneration"] = json!(1);
    owner["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
    acquire(&mut state, &owner);
    dispatch(&mut state, "contextStrategy.close", &previous).unwrap();
    assert!(dispatch(&mut state, "contextStrategy.open", &previous).is_err());
    assert_eq!(read(&mut state, &owner)["values"]["note"], "cache-only");
}

#[test]
fn ordered_rpc_identity_requires_positive_safe_integer_generations() {
    let root = tempfile::tempdir().unwrap();
    let (mut state, owner, _) = setup(root.path());
    for field in ["sourceGeneration", "leaseGeneration", "operationGeneration"] {
        for value in [
            json!(null),
            json!(0),
            json!(-1),
            json!(1.5),
            json!("1"),
            json!(9_007_199_254_740_992_u64),
        ] {
            let mut bad = owner.clone();
            bad[field] = value;
            assert!(
                dispatch(&mut state, "contextStrategy.begin", &bad).is_err(),
                "{field}"
            );
        }
        let mut missing = owner.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert!(dispatch(&mut state, "contextStrategy.begin", &missing).is_err());
    }
    assert!(dispatch(&mut state, "contextStrategy.read", &owner).is_ok());
}
