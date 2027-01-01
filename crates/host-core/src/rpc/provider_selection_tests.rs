use super::*;

fn write_manifest(root: &std::path::Path, value: &Value) {
    std::fs::create_dir_all(root).unwrap();
    std::fs::write(root.join("main.js"), "export function onLoad() {}").unwrap();
    std::fs::write(root.join("manifest.json"), value.to_string()).unwrap();
}

fn manifest() -> Value {
    json!({
        "schemaVersion": 1, "id": "test.selection", "name": "Selection", "version": "0.1.0",
        "main": "main.js", "permissions": ["provider.register"],
        "contributes": {"providers": [{
            "id": "demo", "name": "Demo", "baseUrl": "https://example.com/v1", "models": []
        }]}
    })
}

fn selection(id: &str) -> Value {
    json!({"id": id, "models": [
        {"id": "remote-a", "alias": "Selected A", "contextWindow": 128000, "maxTokens": 8192},
        {"id": "remote-b", "contextWindow": 256000, "maxTokens": 4096}
    ], "defaultModelId": "remote-b"})
}

async fn request(state: &Arc<Mutex<AppState>>, method: &str, params: Value) -> Value {
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_request(state.clone(), method, params, tx)
        .await
        .unwrap()
}

fn open_state(path: &std::path::Path) -> Arc<Mutex<AppState>> {
    let mut app = AppState::open(path).unwrap();
    app.handshook = true;
    Arc::new(Mutex::new(app))
}

#[tokio::test]
async fn plugin_provider_selection_survives_reload_restart_until_endpoint_or_style_changes() {
    for (field, changed) in [
        ("baseUrl", "https://changed.example.com/v1"),
        ("apiStyle", "responses"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("fixture");
        let mut manifest = manifest();
        write_manifest(&root, &manifest);
        let state = open_state(dir.path());
        request(
            &state,
            "plugins.loadDev",
            json!({"path": root, "grantedPermissions": ["provider.register"]}),
        )
        .await;
        let id = "plugin:test.selection:demo";
        request(
            &state,
            "providers.setSecret",
            json!({"id": id, "secretValue": "fixture-key"}),
        )
        .await;
        request(
            &state,
            "providers.cacheModels",
            json!({"providerId": id, "models": [
                {"modelId": "remote-a", "displayName": "Remote A"},
                {"modelId": "remote-b", "displayName": "Remote B"}
            ]}),
        )
        .await;
        let updated = request(&state, "providers.update", selection(id)).await;
        assert_eq!(updated["provider"]["defaultModelId"], "remote-b");
        assert_eq!(updated["provider"]["models"][0]["id"], "remote-b");
        assert_eq!(updated["provider"]["models"][1]["alias"], "Selected A");
        assert_eq!(updated["provider"]["pluginModelsEditable"], true);
        request(&state, "plugins.loadDev", json!({"path": root})).await;
        request(&state, "plugins.disable", json!({"id": "test.selection"})).await;
        let disabled = request(&state, "providers.get", json!({"id": id})).await;
        assert_eq!(disabled["provider"]["pluginModelsEditable"], false);
        assert_eq!(
            disabled["provider"]["models"],
            updated["provider"]["models"]
        );
        let (tx, _rx) = mpsc::unbounded_channel();
        assert!(
            handle_request(state.clone(), "providers.update", selection(id), tx)
                .await
                .is_err()
        );
        request(&state, "plugins.enable", json!({"id": "test.selection"})).await;
        drop(state);
        let state = open_state(dir.path());
        let reloaded = request(&state, "providers.get", json!({"id": id})).await;
        assert_eq!(
            reloaded["provider"]["models"],
            updated["provider"]["models"]
        );
        assert_eq!(reloaded["provider"]["defaultModelId"], "remote-b");
        assert_eq!(reloaded["provider"]["pluginModelsEditable"], true);
        let listed = request(&state, "providers.list", json!({})).await;
        let row = listed["providers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap();
        assert_eq!(row["pluginModelsEditable"], true);
        assert_eq!(
            request(&state, "providers.listModels", json!({"providerId": id})).await["models"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        manifest["contributes"]["providers"][0][field] = json!(changed);
        write_manifest(&root, &manifest);
        request(&state, "plugins.loadDev", json!({"path": root})).await;
        let changed = request(&state, "providers.get", json!({"id": id})).await;
        assert_eq!(changed["provider"]["models"], json!([]));
        assert!(changed["provider"]["defaultModelId"].is_null());
        assert_eq!(
            request(&state, "providers.listModels", json!({"providerId": id})).await["models"],
            json!([])
        );
        assert_eq!(
            request(&state, "providers.getSecret", json!({"id": id})).await["value"],
            "fixture-key"
        );
        drop(state);
        let state = open_state(dir.path());
        assert_eq!(
            request(&state, "providers.get", json!({"id": id})).await["provider"]["models"],
            json!([])
        );
    }
}

#[tokio::test]
async fn plugin_provider_selection_enforces_live_manifest_and_read_only_fields() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("fixture");
    let mut manifest = manifest();
    write_manifest(&root, &manifest);
    let state = open_state(dir.path());
    request(
        &state,
        "plugins.loadDev",
        json!({"path": root, "grantedPermissions": ["provider.register"]}),
    )
    .await;
    let id = "plugin:test.selection:demo";
    let saved = request(&state, "providers.update", selection(id)).await;
    let (tx, _rx) = mpsc::unbounded_channel();
    for (field, value) in [
        ("name", json!("changed")),
        ("vendorKey", json!("custom")),
        ("type", json!("openai_compatible")),
        ("protocol", json!("openai")),
        ("baseUrl", json!("https://changed.example.com")),
        ("authKind", json!("none")),
        ("apiStyle", json!("responses")),
        ("secretValue", json!("new-key")),
        ("oauthAccountLabel", json!("account")),
        ("headers", json!({})),
        ("enabled", json!(false)),
        ("supportsReasoning", json!(true)),
        ("supportedThinkingLevels", json!([])),
        ("contextWindow", json!(12)),
        ("maxOutputTokens", json!(12)),
        ("temperature", json!(0.5)),
    ] {
        let mut input = selection(id);
        input[field] = value;
        assert!(
            handle_request(state.clone(), "providers.update", input, tx.clone())
                .await
                .is_err(),
            "must reject {field}"
        );
    }
    for field in ["name", "unknownField", "pluginModelsEditable"] {
        let mut input = selection(id);
        input[field] = Value::Null;
        assert!(
            handle_request(state.clone(), "providers.update", input, tx.clone())
                .await
                .is_err()
        );
    }
    let mut invalid_alias = selection(id);
    invalid_alias["models"][0]["alias"] = json!("a".repeat(61));
    assert!(
        handle_request(state.clone(), "providers.update", invalid_alias, tx.clone())
            .await
            .is_err()
    );
    state
        .lock()
        .await
        .plugins
        .revoke_permissions("test.selection", vec!["provider.register".into()])
        .unwrap();
    assert!(
        handle_request(state.clone(), "providers.update", selection(id), tx.clone())
            .await
            .is_err()
    );
    assert_eq!(
        request(&state, "providers.get", json!({"id": id})).await["provider"]
            ["pluginModelsEditable"],
        false
    );
    state
        .lock()
        .await
        .plugins
        .grant_permissions("test.selection", vec!["provider.register".into()])
        .unwrap();
    assert_eq!(
        request(&state, "providers.get", json!({"id": id})).await["provider"]["models"],
        saved["provider"]["models"]
    );
    assert!(handle_request(
        state.clone(),
        "providers.update",
        json!({"id": id, "defaultModelId": "missing"}),
        tx.clone()
    )
    .await
    .is_err());
    let reordered = request(
        &state,
        "providers.update",
        json!({"id": id, "defaultModelId": "remote-a"}),
    )
    .await;
    assert_eq!(reordered["provider"]["models"][0]["id"], "remote-a");
    let cleared = request(&state, "providers.update", json!({"id": id, "models": []})).await;
    assert_eq!(cleared["provider"]["models"], json!([]));
    assert!(cleared["provider"]["defaultModelId"].is_null());
    request(&state, "providers.update", selection(id)).await;

    // Changing the live declaration blocks edits even before reconciliation.
    manifest["contributes"]["providers"][0]["models"] = json!([{"id": "static"}]);
    write_manifest(&root, &manifest);
    let mut forged = selection(id);
    forged["pluginModelsEditable"] = json!(true);
    assert!(handle_request(
        state.clone(),
        "providers.update",
        forged.clone(),
        tx.clone()
    )
    .await
    .is_err());
    assert!(
        handle_request(state.clone(), "providers.update", selection(id), tx.clone())
            .await
            .is_err()
    );
    assert_eq!(
        request(&state, "providers.get", json!({"id": id})).await["provider"]
            ["pluginModelsEditable"],
        false
    );
    request(&state, "plugins.loadDev", json!({"path": root})).await;
    assert_eq!(
        request(&state, "providers.get", json!({"id": id})).await["provider"]["models"][0]["id"],
        "static"
    );
    // Static -> discovery must not mislabel the old static bindings as a user selection.
    manifest["contributes"]["providers"][0]["models"] = json!([]);
    write_manifest(&root, &manifest);
    request(&state, "plugins.loadDev", json!({"path": root})).await;
    assert_eq!(
        request(&state, "providers.get", json!({"id": id})).await["provider"]["models"],
        json!([])
    );
    // Invalid/unreadable/foreign declarations never grant edit permission.
    for invalid in [
        json!({}),
        {
            let mut other = manifest.clone();
            other["id"] = json!("other.plugin");
            other
        },
        {
            let mut other = manifest.clone();
            other["permissions"] = json!([]);
            other
        },
    ] {
        write_manifest(&root, &invalid);
        assert!(
            handle_request(state.clone(), "providers.update", selection(id), tx.clone())
                .await
                .is_err()
        );
        assert_eq!(
            request(&state, "providers.get", json!({"id": id})).await["provider"]
                ["pluginModelsEditable"],
            false
        );
    }
}
