use super::*;

fn discovery_manifest() -> Value {
    let mut value = serde_json::to_value(manifest()).unwrap();
    value["contributes"]["providers"][0]["models"] = json!([]);
    value
}

#[test]
fn discovery_only_accepts_explicit_and_default_api_key_auth() {
    let dir = tempfile::tempdir().unwrap();
    for url in ["https://api.example.com/v1", "http://127.0.0.1:1234/v1"] {
        for explicit_auth in [true, false] {
            let mut value = discovery_manifest();
            let provider = &mut value["contributes"]["providers"][0];
            provider["baseUrl"] = json!(url);
            if !explicit_auth {
                provider.as_object_mut().unwrap().remove("authKind");
            }
            write_plugin(dir.path(), value);
            let validated = PluginManager::read_manifest(dir.path()).unwrap();
            let declared = declared_providers(&validated);
            assert!(declared[0].models.is_empty());
            assert_eq!(declared[0].auth_kind, "api_key");
            assert_eq!(declared[0].base_url.as_deref(), Some(url));
        }
    }
}

#[test]
fn discovery_only_rejects_missing_endpoint_models_and_unsupported_auth() {
    let dir = tempfile::tempdir().unwrap();
    for (field, replacement, expected) in [
        ("baseUrl", None, "models"),
        ("baseUrl", Some(json!("")), "http(s) URL"),
        ("baseUrl", Some(json!("   ")), "http(s) URL"),
        ("baseUrl", Some(json!(null)), "models"),
        ("baseUrl", Some(json!(42)), "models"),
        ("baseUrl", Some(json!("file:///tmp/models")), "http(s) URL"),
        ("baseUrl", Some(json!("/v1")), "http(s) URL"),
        ("authKind", Some(json!("none")), "models"),
        ("authKind", Some(json!(null)), "models"),
        ("authKind", Some(json!(42)), "models"),
        (
            "authKind",
            Some(json!("oauth")),
            "unsupported authKind oauth",
        ),
        ("oauth", Some(json!({})), "not supported in this release"),
        ("models", None, "requires models"),
        ("models", Some(json!(null)), "must be an array"),
        ("models", Some(json!({})), "must be an array"),
    ] {
        let mut value = discovery_manifest();
        let provider = value["contributes"]["providers"][0]
            .as_object_mut()
            .unwrap();
        match replacement {
            Some(replacement) => {
                provider.insert(field.into(), replacement);
            }
            None => {
                provider.remove(field);
            }
        }
        write_plugin(dir.path(), value);
        let error = read_manifest_err(dir.path());
        assert!(error.contains(expected), "{field}: {error}");
    }
}

#[test]
fn discovery_only_keeps_provider_registration_permission_required() {
    let dir = tempfile::tempdir().unwrap();
    let mut value = discovery_manifest();
    value["permissions"] = json!([]);
    write_plugin(dir.path(), value);
    assert!(read_manifest_err(dir.path()).contains("provider.register"));
}

#[test]
fn discovery_only_keeps_provider_and_static_model_limits() {
    let dir = tempfile::tempdir().unwrap();
    let mut value = discovery_manifest();
    let mut providers = Vec::new();
    for i in 0..=MAX_PLUGIN_PROVIDERS {
        let mut provider = value["contributes"]["providers"][0].clone();
        provider["id"] = json!(format!("p{i}"));
        providers.push(provider);
    }
    value["contributes"]["providers"] = json!(&providers[..MAX_PLUGIN_PROVIDERS]);
    write_plugin(dir.path(), value.clone());
    assert!(PluginManager::read_manifest(dir.path()).is_ok());
    value["contributes"]["providers"] = json!(providers);
    write_plugin(dir.path(), value);
    assert!(read_manifest_err(dir.path()).contains("at most 8 entries"));

    let models: Vec<_> = (0..=MAX_PLUGIN_PROVIDER_MODELS)
        .map(|i| json!({"id": format!("m{i}")}))
        .collect();
    let mut value = serde_json::to_value(manifest_with_auth_kind("none")).unwrap();
    // Static models still work without an endpoint, including keyless providers.
    value["contributes"]["providers"][0]
        .as_object_mut()
        .unwrap()
        .remove("baseUrl");
    value["contributes"]["providers"][0]["models"] = json!(&models[..MAX_PLUGIN_PROVIDER_MODELS]);
    write_plugin(dir.path(), value.clone());
    assert!(PluginManager::read_manifest(dir.path()).is_ok());
    value["contributes"]["providers"][0]["models"] = json!(models);
    write_plugin(dir.path(), value);
    assert!(read_manifest_err(dir.path()).contains("64 models"));
}

#[test]
fn discovery_only_catalog_survives_reload_disable_reenable_and_host_restart() {
    let (dir, db, secrets) = test_context();
    let root = dir.path().join("plugin");
    write_plugin(&root, discovery_manifest());
    let mut plugins = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let plugin = plugins.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(
        reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap(),
        1
    );
    let id = "plugin:demo.provider:demo";
    let row = providers::get_provider(&db, &secrets, id).unwrap().unwrap();
    assert_eq!(row.owner_plugin_id.as_deref(), Some(plugin.id.as_str()));
    assert!(row.models.is_empty());
    assert_eq!(row.default_model_id, None);
    assert!(providers::list_models(&db, Some(id)).unwrap().is_empty());

    // The real Electron discovery boundary reads the Host credential, performs
    // HTTP outside Rust, then supplies this cacheModels payload. No live HTTP is
    // performed by the Host and no internal collaborators are replaced here.
    providers::set_provider_secret(&db, &secrets, id, Some("fixture-api-key")).unwrap();
    assert_eq!(
        providers::get_secret_for_provider(&db, &secrets, id)
            .unwrap()
            .as_deref(),
        Some("fixture-api-key")
    );
    let discovered = serde_json::from_value::<Vec<providers::DiscoveredModelInput>>(json!([
        {"modelId": "remote-only", "displayName": "Remote Only", "contextWindow": 256000, "capabilities": ["vision"]},
        {"modelId": "remote-small", "displayName": "Remote Small"}
    ])).unwrap();
    assert_eq!(
        providers::cache_discovered_models(&db, id, &discovered).unwrap(),
        2
    );
    let catalog = providers::list_models(&db, Some(id)).unwrap();
    assert_eq!(catalog.len(), 2);
    assert_eq!(catalog[0].model_id, "remote-only");
    assert_eq!(catalog[0].context_window, Some(256000));
    assert_eq!(catalog[0].capabilities, ["vision"]);
    assert!(catalog.iter().all(|model| model.source == "discovered"));

    // Reload follows plugins.loadDev's validation and reconciliation path.
    plugins.load_dev(root.to_str().unwrap()).unwrap();
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);
    plugins.set_enabled(&plugin.id, false).unwrap();
    set_plugin_providers_enabled(&db, &plugin.id, false).unwrap();
    assert!(providers::list_providers(&db, &secrets, false)
        .unwrap()
        .is_empty());
    assert!(
        !providers::get_provider(&db, &secrets, id)
            .unwrap()
            .unwrap()
            .enabled
    );
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);
    assert!(secrets.has(&crate::secrets::secret_ref_for_provider(id)));

    // Reopen all durable state, then use the actual startup reconciler while
    // disabled. No in-memory provider or registry state carries this result.
    drop(plugins);
    drop(db);
    drop(secrets);
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let secrets = SecretStore::open(dir.path()).unwrap();
    let mut plugins = PluginManager::new(dir.path(), MarketChannel::Official, None);
    assert_eq!(reconcile_all(&db, &secrets, &plugins).unwrap(), 1);
    assert!(providers::list_providers(&db, &secrets, false)
        .unwrap()
        .is_empty());
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);
    plugins.set_enabled(&plugin.id, true).unwrap();
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    let listed = providers::list_providers(&db, &secrets, false).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, id);
    assert!(listed[0].has_secret);
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);
    assert_eq!(
        providers::get_secret_for_provider(&db, &secrets, id)
            .unwrap()
            .as_deref(),
        Some("fixture-api-key")
    );
    reconcile_all(&db, &secrets, &plugins).unwrap();
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);

    assert!(providers::delete_provider(&db, &secrets, id)
        .unwrap_err()
        .to_string()
        .contains("PROVIDER_OWNED_BY_PLUGIN"));
    assert!(plugins.uninstall(&plugin.id).unwrap());
    remove_plugin_providers(&db, &secrets, &plugin.id).unwrap();
    assert!(providers::get_provider(&db, &secrets, id)
        .unwrap()
        .is_none());
    assert!(providers::list_models(&db, Some(id)).unwrap().is_empty());
    assert!(!secrets.has(&crate::secrets::secret_ref_for_provider(id)));
    plugins.load_dev(root.to_str().unwrap()).unwrap();
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    assert!(
        !providers::get_provider(&db, &secrets, id)
            .unwrap()
            .unwrap()
            .has_secret
    );
    assert!(providers::list_models(&db, Some(id)).unwrap().is_empty());
}

#[test]
fn discovery_only_static_declarations_still_replace_bindings_not_the_catalog() {
    let (dir, db, secrets) = test_context();
    let root = dir.path().join("plugin");
    write_plugin(&root, discovery_manifest());
    let mut plugins = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let plugin = plugins.load_dev(root.to_str().unwrap()).unwrap();
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    let id = "plugin:demo.provider:demo";
    let discovered: Vec<providers::DiscoveredModelInput> =
        serde_json::from_value(json!([{"modelId": "remote", "displayName": "Remote"}])).unwrap();
    providers::cache_discovered_models(&db, id, &discovered).unwrap();
    let catalog = providers::list_models(&db, Some(id)).unwrap();

    write_plugin(&root, serde_json::to_value(manifest()).unwrap());
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    let static_row = providers::get_provider(&db, &secrets, id).unwrap().unwrap();
    assert_eq!(
        static_row
            .models
            .iter()
            .map(|model| model.id.as_str())
            .collect::<Vec<_>>(),
        ["demo-large", "demo-small"]
    );
    assert_eq!(static_row.default_model_id.as_deref(), Some("demo-large"));
    write_plugin(&root, discovery_manifest());
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    assert!(providers::get_provider(&db, &secrets, id)
        .unwrap()
        .unwrap()
        .models
        .is_empty());
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);

    // Dropping a declaration (not merely its static model list) removes both
    // the row and its catalog, just as uninstall does.
    let mut removed = discovery_manifest();
    removed["contributes"]["providers"] = json!([]);
    write_plugin(&root, removed);
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    assert!(providers::get_provider(&db, &secrets, id)
        .unwrap()
        .is_none());
    assert!(providers::list_models(&db, Some(id)).unwrap().is_empty());
}

fn assert_discovery_cache_invalidates_on_change(field: &str, value: &str) {
    for static_models in [false, true] {
        let (dir, db, secrets) = test_context();
        let root = dir.path().join("plugin");
        let mut manifest =
            serde_json::to_value(manifest_with_providers(&["demo", "other"])).unwrap();
        if !static_models {
            manifest["contributes"]["providers"][0]["models"] = json!([]);
        }
        write_plugin(&root, manifest.clone());
        let mut plugins = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let plugin = plugins.load_dev(root.to_str().unwrap()).unwrap();
        reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
        let id = "plugin:demo.provider:demo";
        let other = "plugin:demo.provider:other";
        let bindings = providers::get_provider(&db, &secrets, id).unwrap().unwrap();
        providers::set_provider_secret(&db, &secrets, id, Some("fixture-api-key")).unwrap();
        let discovered: Vec<providers::DiscoveredModelInput> =
            serde_json::from_value(json!([{"modelId": "remote", "displayName": "Remote"}]))
                .unwrap();
        providers::cache_discovered_models(&db, id, &discovered).unwrap();
        providers::cache_discovered_models(&db, other, &discovered).unwrap();
        db.conn()
            .execute(
                "INSERT INTO models (provider_id, model_id, display_name, source, updated_at)
             VALUES (?1, 'user-model', 'User Model', 'user', 0)",
                params![id],
            )
            .unwrap();
        let catalog = providers::list_models(&db, Some(id)).unwrap();
        let other_catalog = providers::list_models(&db, Some(other)).unwrap();

        // Omitted style is the same effective style; unrelated metadata
        // changes must not invalidate an otherwise current cache.
        let declared = manifest["contributes"]["providers"][0]
            .as_object_mut()
            .unwrap();
        declared.insert("name".into(), json!("Renamed"));
        declared.remove("apiStyle");
        write_plugin(&root, manifest.clone());
        plugins.load_dev(root.to_str().unwrap()).unwrap();
        reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
        assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);

        manifest["contributes"]["providers"][0][field] = json!(value);
        write_plugin(&root, manifest);
        plugins.load_dev(root.to_str().unwrap()).unwrap();
        reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
        let updated = providers::get_provider(&db, &secrets, id).unwrap().unwrap();
        assert_eq!(updated.models, bindings.models);
        assert_eq!(updated.default_model_id, bindings.default_model_id);
        assert_eq!(updated.owner_plugin_id, bindings.owner_plugin_id);
        assert!(updated.enabled);
        assert_eq!(
            providers::get_secret_for_provider(&db, &secrets, id)
                .unwrap()
                .as_deref(),
            Some("fixture-api-key")
        );
        assert_eq!(
            providers::list_models(&db, Some(other)).unwrap(),
            other_catalog
        );
        let retained = providers::list_models(&db, Some(id)).unwrap();
        assert_eq!(
            retained.len(),
            1,
            "{field} change must clear only discovered models"
        );
        assert_eq!(retained[0].model_id, "user-model");
        assert_eq!(retained[0].source, "user");
        // New discovery belongs to the new endpoint/style and survives startup.
        providers::cache_discovered_models(&db, id, &discovered).unwrap();
        let refreshed = providers::list_models(&db, Some(id)).unwrap();
        reconcile_all(&db, &secrets, &plugins).unwrap();
        assert_eq!(providers::list_models(&db, Some(id)).unwrap(), refreshed);
    }
}

#[test]
fn discovery_cache_endpoint_change_invalidates_only_its_discovered_models() {
    assert_discovery_cache_invalidates_on_change("baseUrl", "https://changed.example.com/v1");
}

#[test]
fn discovery_cache_style_change_invalidates_only_its_discovered_models() {
    assert_discovery_cache_invalidates_on_change("apiStyle", "responses");
}

#[test]
fn discovery_cache_invalidation_rolls_back_with_provider_update() {
    let (dir, db, secrets) = test_context();
    let root = dir.path().join("plugin");
    let mut manifest = discovery_manifest();
    write_plugin(&root, manifest.clone());
    let mut plugins = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let plugin = plugins.load_dev(root.to_str().unwrap()).unwrap();
    reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true).unwrap();
    let id = "plugin:demo.provider:demo";
    let discovered: Vec<providers::DiscoveredModelInput> =
        serde_json::from_value(json!([{"modelId": "remote", "displayName": "Remote"}])).unwrap();
    providers::cache_discovered_models(&db, id, &discovered).unwrap();
    let catalog = providers::list_models(&db, Some(id)).unwrap();
    let original = providers::get_provider(&db, &secrets, id).unwrap().unwrap();
    // Force the second half of reconciliation to fail after invalidation.
    db.conn()
        .execute_batch(
            "CREATE TEMP TRIGGER fail_provider_update BEFORE UPDATE ON providers
         BEGIN SELECT RAISE(ABORT, 'fixture update failure'); END;",
        )
        .unwrap();
    manifest["contributes"]["providers"][0]["baseUrl"] = json!("https://changed.example.com/v1");
    write_plugin(&root, manifest);
    assert!(reconcile_plugin(&db, &secrets, &plugins, &plugin.id, true)
        .unwrap_err()
        .to_string()
        .contains("fixture update failure"));
    assert_eq!(
        providers::get_provider(&db, &secrets, id)
            .unwrap()
            .unwrap()
            .base_url,
        original.base_url
    );
    assert_eq!(providers::list_models(&db, Some(id)).unwrap(), catalog);
}

#[test]
fn discovery_only_rejects_malformed_http_endpoints_without_changing_static_validation() {
    let dir = tempfile::tempdir().unwrap();
    for url in [
        "https://",
        "http://bad host",
        "http://localhost:invalid",
        "http://localhost:70000",
    ] {
        let mut value = discovery_manifest();
        value["contributes"]["providers"][0]["baseUrl"] = json!(url);
        write_plugin(dir.path(), value.clone());
        assert!(
            PluginManager::read_manifest(dir.path()).is_err(),
            "must reject {url}"
        );
        value["contributes"]["providers"][0]["models"] = json!([{"id": "static"}]);
        write_plugin(dir.path(), value);
        assert!(
            PluginManager::read_manifest(dir.path()).is_ok(),
            "static legacy behavior: {url}"
        );
    }
}
