use super::*;
use crate::activation::ActivationMode;
use tempfile::tempdir;

mod composer_transforms;
mod launcher_triggers;
mod ui_slots;

/// Serializes tests that repoint `ASTERDESK_PLUGIN_MARKET_URL`.
///
/// The marketplace source is process-global, so two tests pointing it at
/// different catalogs — or one clearing it while another is mid-fetch —
/// read each other's value.
static MARKET_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_market_env() -> std::sync::MutexGuard<'static, ()> {
    MARKET_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn with_local_market<T>(f: impl FnOnce() -> T) -> T {
    let _guard = lock_market_env();
    // Force offline/local fallback path for deterministic unit tests.
    // Safety: test-only process env mutation.
    unsafe {
        std::env::set_var(
            "ASTERDESK_PLUGIN_MARKET_URL",
            "file:///nope/does-not-exist-catalog.json",
        );
    }
    let out = f();
    unsafe {
        std::env::remove_var("ASTERDESK_PLUGIN_MARKET_URL");
    }
    out
}

#[test]
fn install_market_package_and_check_update_metadata() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let search = mgr.market_search(Some("hello"), None).unwrap();
        assert!(!search.is_empty());
        let installed = mgr
            .install_from_market("demo.hello", None, true, true, None)
            .unwrap();
        assert_eq!(installed.plugin.id, "demo.hello");
        assert!(installed.plugin.path.unwrap().contains("installed"));
        assert_eq!(installed.plugin.source, "marketplace");
        let listed = mgr.list();
        assert!(
            listed.iter().any(|plugin| plugin.id == "demo.hello"),
            "installed marketplace plugin must be present in the registry"
        );
    });
}

#[test]
fn curl_diagnostic_decoding_preserves_utf8() {
    let diagnostic = "curl: (35) TLS handshake failed\n";
    assert_eq!(decode_curl_output(diagnostic.as_bytes()), diagnostic);
}

#[cfg(windows)]
#[test]
fn curl_diagnostic_decoding_handles_gbk() {
    // "你好" encoded as GBK, representative of localized curl output on
    // a Simplified Chinese Windows installation.
    let gbk = [0xC4, 0xE3, 0xBA, 0xC3];
    assert_eq!(decode_windows_code_page(&gbk, 936).as_deref(), Some("你好"));
}

#[test]
fn marketplace_install_refreshes_catalog_before_checksum_verification() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let package_bytes = bundled_package_bytes("demo.hello", "0.2.0").unwrap();
        let package_path = dir.path().join("fresh-demo.hello.piplug");
        fs::write(&package_path, &package_bytes).unwrap();

        let mut remote = built_in_catalog();
        let remote_version = &mut remote.plugins[0].versions[0];
        remote_version.url = format!("file://{}", package_path.to_string_lossy());
        remote_version.shasum = sha256_hex(&package_bytes);
        let remote_catalog_path = dir.path().join("remote-catalog.json");
        fs::write(
            &remote_catalog_path,
            serde_json::to_string_pretty(&remote).unwrap(),
        )
        .unwrap();

        // Simulate the UI's still-fresh cache from before the publisher
        // replaced the package at the mutable marketplace URL.
        let mut cached = remote.clone();
        cached.plugins[0].versions[0].shasum = "stale-checksum".into();
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&cached).unwrap(),
        )
        .unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({
                "fetchedAt": Utc::now().to_rfc3339()
            }))
            .unwrap(),
        )
        .unwrap();
        unsafe {
            std::env::set_var(
                "ASTERDESK_PLUGIN_MARKET_URL",
                format!("file://{}", remote_catalog_path.to_string_lossy()),
            );
        }

        let installed = mgr
            .install_from_market("demo.hello", None, true, false, None)
            .expect("install should use the refreshed checksum");
        assert_eq!(installed.plugin.id, "demo.hello");
        assert_eq!(installed.plugin.version, "0.2.0");
    });
}

#[test]
fn marketplace_uses_highest_semver_when_catalog_versions_are_unsorted() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let entry = MarketCatalogEntry {
            id: "pi.todo".into(),
            name: "Fresh Todo".into(),
            description: "Todo plugin".into(),
            author: "AsterDesk".into(),
            icon_url: None,
            categories: vec![],
            verified: true,
            downloads: None,
            homepage: None,
            repository: None,
            readme_markdown: None,
            safety_notes: None,
            versions: vec![
                MarketVersion {
                    version: "0.5.0".into(),
                    published_at: "2026-08-12T00:00:00Z".into(),
                    changelog: None,
                    min_asterdesk: None,
                    shasum: "old".into(),
                    url: "old.piplug".into(),
                    size_bytes: 1,
                    permissions: vec!["ui.panel".into()],
                    ..Default::default()
                },
                MarketVersion {
                    version: "0.5.1".into(),
                    published_at: "2026-08-13T00:00:00Z".into(),
                    changelog: None,
                    min_asterdesk: None,
                    shasum: "new".into(),
                    url: "new.piplug".into(),
                    size_bytes: 1,
                    permissions: vec!["ui.panel".into(), "notify".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let summary = mgr.to_market_summary(&entry);
        assert_eq!(summary.latest_version, "0.5.1");
        assert!(!summary.update_available);
        assert_eq!(
            latest_market_version(&entry.versions)
                .expect("latest version")
                .version,
            "0.5.1"
        );
        assert_eq!(compare_plugin_versions("0.5.1", "0.5.0"), Ordering::Greater);
        assert_eq!(
            compare_plugin_versions("0.5.1", "0.5.1-beta.1"),
            Ordering::Greater
        );
    });
}

#[test]
fn market_entry_offers_an_update_only_when_the_catalog_is_newer() {
    with_local_market(|| {
        let ship = tempdir().unwrap();
        write_plugin(
            &ship.path().join("pi.todo"),
            json!({
                "schemaVersion": 1,
                "id": "pi.todo",
                "name": "Todo",
                "version": "0.6.0",
                "main": "main.js",
                "permissions": ["ui.panel"],
            }),
            &[],
        );

        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.sync_builtin(Some(ship.path())).unwrap();
        assert_eq!(mgr.get("pi.todo").unwrap().version, "0.6.0");

        // Same catalog shape at three versions, so the only difference between
        // the assertions is which side the installed version sits on.
        let entry = |latest: &str| MarketCatalogEntry {
            id: "pi.todo".into(),
            name: "Todo".into(),
            description: "Todo plugin".into(),
            author: "AsterDesk".into(),
            versions: vec![MarketVersion {
                version: latest.into(),
                published_at: "2026-08-12T00:00:00Z".into(),
                shasum: "a".repeat(64),
                url: "pi.todo.piplug".into(),
                size_bytes: 1,
                permissions: vec!["ui.panel".into()],
                ..Default::default()
            }],
            ..Default::default()
        };

        // A catalog that is behind the installed plugin must not present the
        // older version as an update: that would be a downgrade wearing the
        // update affordance.
        assert!(!mgr.to_market_summary(&entry("0.5.0")).update_available);
        assert!(mgr.to_market_summary(&entry("0.7.0")).update_available);
        // Same version is not an update either.
        assert!(!mgr.to_market_summary(&entry("0.6.0")).update_available);

        // The data directory is process-global; leaving it set would leak into
        // whichever test runs next.
        unsafe {
            std::env::remove_var("ASTERDESK_DATA_DIR");
        }
    });
}

#[test]
fn announced_version_without_a_package_is_visible_but_not_installable() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.install_from_market("demo.hello", None, true, true, None)
            .unwrap();

        // The publisher announced 0.9.0 but has not uploaded its package.
        let mut catalog = built_in_catalog();
        let announced = MarketVersion {
            version: "0.9.0".into(),
            published_at: "2026-08-13T00:00:00Z".into(),
            changelog: None,
            min_asterdesk: None,
            shasum: String::new(),
            url: String::new(),
            size_bytes: 0,
            permissions: catalog.plugins[0].versions[0].permissions.clone(),
            ..Default::default()
        };
        catalog.plugins[0].versions.push(announced);
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&catalog).unwrap(),
        )
        .unwrap();

        // Discovery still shows the newest version, flagged as unbuyable.
        let summary = &mgr.market_search(Some("Hello"), None).unwrap()[0];
        assert_eq!(summary.latest_version, "0.9.0");
        assert!(!summary.installable);
        assert!(mgr
            .market_get("demo.hello")
            .unwrap()
            .versions
            .iter()
            .any(|v| v.version == "0.9.0"));

        // The install seam refuses it, and a batch update skips it instead
        // of failing the whole run.
        let err = mgr
            .market_download_info("demo.hello", Some("0.9.0"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_MARKET_INVALID"), "{err}");
        let updates = mgr.check_updates(false).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].version, "0.9.0");
        assert!(mgr.apply_updates(false).unwrap().is_empty());
        assert_eq!(mgr.get("demo.hello").unwrap().version, "0.2.0");
    });
}

#[test]
fn silent_update_check_uses_cached_catalog_without_refreshing_remote() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        mgr.install_from_market("demo.hello", None, true, false, None)
            .unwrap();

        let mut cached = built_in_catalog();
        cached.plugins[0].versions[0].version = "0.3.0".into();
        fs::write(
            mgr.catalog_path(),
            serde_json::to_string_pretty(&cached).unwrap(),
        )
        .unwrap();

        let mut remote = cached.clone();
        remote.plugins[0].versions[0].version = "0.9.0".into();
        let remote_path = dir.path().join("remote-catalog.json");
        fs::write(&remote_path, serde_json::to_string_pretty(&remote).unwrap()).unwrap();
        unsafe {
            std::env::set_var(
                "ASTERDESK_PLUGIN_MARKET_URL",
                format!("file://{}", remote_path.to_string_lossy()),
            );
        }

        let updates = mgr.check_updates(false).unwrap();
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].version, "0.3.0");
        assert_eq!(
            mgr.market_search(Some("Hello"), None).unwrap()[0].latest_version,
            "0.3.0"
        );
        assert_eq!(
            mgr.market_get("demo.hello").unwrap().summary.latest_version,
            "0.3.0"
        );

        unsafe {
            std::env::remove_var("ASTERDESK_DATA_DIR");
            std::env::remove_var("ASTERDESK_PLUGIN_MARKET_URL");
        }
    });
}

#[test]
fn package_path_traversal_rejected() {
    // ASTERDESK_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    unsafe {
        std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
    }
    let bad = make_zip(&[("../evil.js", b"alert(1)")]);
    let pkg = dir.path().join("bad.piplug");
    fs::write(&pkg, bad).unwrap();
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let err = mgr
        .install_from_package(
            pkg.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                marketplace: None,
                expected_shasum: None,
                auto_update: false,
                ..Default::default()
            },
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("path traversal") || err.contains("PLUGIN_INVALID"));
    unsafe {
        std::env::remove_var("ASTERDESK_DATA_DIR");
    }
}

#[test]
fn high_risk_permissions_roundtrip_on_notes_plugin() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        // Clean up any existing packages to ensure fresh generation
        let packages_dir = dir.path().join("plugins/market/packages");
        if packages_dir.exists() {
            let _ = fs::remove_dir_all(&packages_dir);
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        let installed = mgr
            .install_from_market("demo.workspace-notes", None, true, false, None)
            .unwrap();
        assert!(installed
            .plugin
            .permissions
            .iter()
            .any(|p| p == "fs.write.workspace"));
        assert!(installed
            .plugin
            .permissions
            .iter()
            .any(|p| p == "net.fetch"));
    });
}

#[test]
fn resolve_relative_package_urls_against_catalog() {
    let resolved = PluginManager::resolve_package_url(
        GITHUB_BACKUP_CHANNEL_CATALOG_URL,
        None,
        "packages/demo.hello-0.2.0.piplug",
    );
    assert_eq!(
        resolved,
        "https://raw.githubusercontent.com/AIUO-Net/asterdesk-plugins/main/packages/demo.hello-0.2.0.piplug"
    );
}

#[test]
fn refresh_catalog_from_the_github_backup_when_network_available() {
    let _guard = lock_market_env();
    // Skip cleanly if offline / rate-limited.
    let url = GITHUB_BACKUP_CHANNEL_CATALOG_URL;
    if download_url(url).is_err() {
        return;
    }
    let dir = tempdir().unwrap();
    unsafe {
        std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        std::env::set_var("ASTERDESK_PLUGIN_MARKET_URL", url);
    }
    let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let Ok(meta) = mgr.refresh_market(true) else {
        // The repository answered the probe above and then rate limited or
        // dropped the real refresh: a network hiccup is not a client defect.
        return;
    };
    assert_eq!(meta["providerId"], "official");
    assert!(meta["pluginCount"].as_u64().unwrap_or(0) >= 1);
    assert!(meta["sourceUrl"]
        .as_str()
        .unwrap_or("")
        .contains("asterdesk-plugins"));
    // Which plugins the repository publishes is the publisher's business; that
    // the catalog is readable and reaches the search path is the client's.
    let search = mgr.market_search(None, None).unwrap();
    assert!(
        !search.is_empty(),
        "a published catalog lists at least one installable plugin"
    );
    unsafe {
        std::env::remove_var("ASTERDESK_DATA_DIR");
        std::env::remove_var("ASTERDESK_PLUGIN_MARKET_URL");
    }
}

/// The official channel's install path, against the deployment that serves it.
///
/// Everything the test needs comes from the published catalog, so it does not
/// pin a version a later release removes. It skips when the platform or the
/// catalog cannot be reached, like the refresh above: the unit suite has to stay
/// green on a machine with no route to either.
#[test]
fn the_plugin_center_resolves_a_published_package() {
    let _guard = lock_market_env();
    let Ok(bytes) = download_url(OFFICIAL_CHANNEL_CATALOG_URL) else {
        return;
    };
    let catalog: MarketCatalogFile =
        serde_json::from_slice(&bytes).expect("the published catalog parses");
    // A device id of the shape the platform is sent, so a failure here is the
    // interface's and not the identifier's.
    let device = "0".repeat(64);
    for plugin in &catalog.plugins {
        for version in &plugin.versions {
            if version.shasum.trim().is_empty() {
                continue;
            }
            let Ok(resolved) = super::resolve::request(
                OFFICIAL_CHANNEL_CATALOG_URL,
                &device,
                &plugin.id,
                &version.version,
            ) else {
                // Not published yet, withdrawn since, or the deployment cannot
                // answer: none of those is what this test is about.
                continue;
            };
            assert_eq!(
                resolved.sha256.trim().to_ascii_lowercase(),
                version.shasum.trim().to_ascii_lowercase(),
                "the platform answers with the digest the catalog carries for {}",
                plugin.id
            );
            assert!(
                !resolved.downloads.is_empty(),
                "a 200 carries at least one mirror for {}",
                plugin.id
            );
            for mirror in &resolved.downloads {
                assert!(
                    mirror.url.starts_with("https://"),
                    "a mirror is fetched over https: {}",
                    mirror.url
                );
            }
            return;
        }
    }
}

#[test]
fn market_channel_from_settings_selects_the_configured_channel() {
    // Nothing saved, and the legacy `official`, both mean the official channel:
    // it is the default, so a later default change reaches a user who never
    // switched away.
    assert_eq!(
        market_channel_from_settings(None).0,
        MarketChannel::Official
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({}))).0,
        MarketChannel::Official
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({"pluginMarketSource": "official"}))).0,
        MarketChannel::Official
    );
    // An unrecognised value falls back to the official channel rather than
    // stranding the marketplace on an empty endpoint.
    assert_eq!(
        market_channel_from_settings(Some(&json!({"pluginMarketSource": "nonsense"}))).0,
        MarketChannel::Official
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({"pluginMarketSource": "github"}))).0,
        MarketChannel::Github
    );
    assert_eq!(
        market_channel_from_settings(Some(&json!({"pluginMarketSource": "mirror"}))).0,
        MarketChannel::Mirror
    );
    let (channel, url) = market_channel_from_settings(Some(&json!({
        "pluginMarketSource": "custom",
        "pluginMarketCustomUrl": "  https://example.test/catalog.json  ",
    })));
    assert_eq!(channel, MarketChannel::Custom);
    assert_eq!(url.as_deref(), Some("https://example.test/catalog.json"));
    // A custom channel with no URL must not strand the marketplace on an
    // empty endpoint.
    assert_eq!(
        market_channel_from_settings(Some(&json!({
            "pluginMarketSource": "custom",
            "pluginMarketCustomUrl": "   ",
        })))
        .1,
        None
    );
}

#[test]
fn cached_catalog_is_scoped_to_the_source_that_fetched_it() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
        // A bundled offline snapshot records no source and stays usable
        // whichever provider is selected.
        let _ = fs::remove_file(mgr.market_cache_meta_path());
        assert!(mgr.cached_catalog_matches_source(OFFICIAL_CHANNEL_CATALOG_URL));
        assert!(mgr.cached_catalog_matches_source(MIRROR_MARKET_CATALOG_URL));

        fs::create_dir_all(dir.path().join("plugins/market")).unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({"sourceUrl": MIRROR_MARKET_CATALOG_URL})).unwrap(),
        )
        .unwrap();
        assert!(mgr.cached_catalog_matches_source(MIRROR_MARKET_CATALOG_URL));
        assert!(!mgr.cached_catalog_matches_source(OFFICIAL_CHANNEL_CATALOG_URL));
    });
}

#[test]
fn switching_source_ignores_the_previous_providers_snapshot() {
    with_local_market(|| {
        let local_source = std::env::var("ASTERDESK_PLUGIN_MARKET_URL").unwrap();
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);

        // A snapshot carrying a plugin the built-in catalog does not have,
        // written while a different provider was selected.
        let mut foreign = built_in_catalog();
        foreign.provider_id = "mirror".into();
        foreign.plugins.truncate(1);
        foreign.plugins[0].id = "mirror.only".into();
        foreign.plugins[0].name = "Mirror Only".into();
        fs::create_dir_all(dir.path().join("plugins/market")).unwrap();
        fs::write(mgr.catalog_path(), serde_json::to_string(&foreign).unwrap()).unwrap();
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({"sourceUrl": MIRROR_MARKET_CATALOG_URL})).unwrap(),
        )
        .unwrap();

        // Package URLs in that snapshot resolve against the provider that
        // served it, so search must fall back to the built-in catalog.
        let results = mgr.market_search(None, None).unwrap();
        assert!(!results.iter().any(|p| p.id == "mirror.only"));
        assert!(results.iter().any(|p| p.id == "demo.hello"));

        // Re-record the snapshot against the active source and it is used.
        fs::write(
            mgr.market_cache_meta_path(),
            serde_json::to_string(&json!({"sourceUrl": local_source})).unwrap(),
        )
        .unwrap();
        let results = mgr.market_search(None, None).unwrap();
        assert!(results.iter().any(|p| p.id == "mirror.only"));
    });
}

fn write_plugin(root: &Path, manifest: Value, extra: &[(&str, &str)]) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("main.js"), "export function onLoad() {}").unwrap();
    fs::write(
        root.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();
    for (rel, contents) in extra {
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }
}

fn capability_manifest(contributes: Value, permissions: Value) -> Value {
    json!({
        "schemaVersion": 1,
        "id": "demo.caps",
        "name": "Caps",
        "version": "0.1.0",
        "main": "main.js",
        "contributes": contributes,
        "permissions": permissions,
    })
}

fn read_manifest_err(root: &Path) -> String {
    PluginManager::read_manifest(root)
        .expect_err("manifest should be rejected")
        .to_string()
}

#[test]
fn session_collaboration_sidebar_is_a_data_free_opt_in() {
    let dir = tempdir().unwrap();
    for contributes in [json!({}), json!({"sessionCollaborationSidebar": true})] {
        write_plugin(dir.path(), capability_manifest(contributes, json!([])), &[]);
        assert!(PluginManager::read_manifest(dir.path()).is_ok());
    }
    for value in [
        json!(false),
        Value::Null,
        json!("true"),
        json!(1),
        json!({"renderer": "custom"}),
    ] {
        write_plugin(
            dir.path(),
            capability_manifest(json!({"sessionCollaborationSidebar": value}), json!([])),
            &[],
        );
        assert!(read_manifest_err(dir.path()).contains("sessionCollaborationSidebar"));
    }
}

#[test]
fn plugin_session_high_risk_permissions_require_separate_explicit_grants() {
    for permission in [
        "net.anyHost",
        "agent.expert",
        "agent.modelContext",
        "session.autoTitle",
        "session.artifacts.read",
        "session.artifacts.preview",
        "projects.read",
        "session.read.history",
        "session.update.all",
        "session.delete.all",
    ] {
        let dir = tempdir().unwrap();
        let mut manager = identity_manager(dir.path());
        let root = dir.path().join("package");
        write_plugin(
            &root,
            capability_manifest(json!({}), json!([permission])),
            &[],
        );
        for granted_permissions in [
            None,
            Some(vec![
                "project.create".into(),
                "session.read.all".into(),
                "session.update.own".into(),
                "session.delete.own".into(),
            ]),
        ] {
            let denied = manager
                .install_from_path(
                    &root.to_string_lossy(),
                    InstallOptions {
                        granted_permissions,
                        ..Default::default()
                    },
                )
                .unwrap_err();
            assert!(denied.to_string().starts_with("PLUGIN_PERMISSION_DENIED"));
            assert!(manager.get("demo.caps").is_none());
        }
        let installed = manager
            .install_from_path(
                &root.to_string_lossy(),
                InstallOptions {
                    expected_plugin_id: Some("demo.caps".into()),
                    expected_version: Some("0.1.0".into()),
                    granted_permissions: Some(vec![permission.into()]),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(installed.plugin.permissions, [permission]);
    }
}

#[test]
fn plugin_session_review_preserves_legacy_installs_and_marketplace_grants() {
    let dir = tempdir().unwrap();
    let mut manager = identity_manager(dir.path());
    let root = dir.path().join("source");
    let path = root.to_str().unwrap();
    let legacy = capability_manifest(json!({}), json!(["session.read.own"]));
    write_plugin(&root, legacy, &[]);
    assert_eq!(
        manager.load_dev(path).unwrap().permissions,
        ["session.read.own"]
    );
    let installed = manager
        .install_from_path(path, InstallOptions::default())
        .unwrap();
    assert_eq!(installed.plugin.permissions, ["session.read.own"]);
    let high = capability_manifest(json!({}), json!(["session.update.all"]));
    write_plugin(&root, high, &[]);
    let approved = InstallOptions {
        source: "marketplace".into(),
        granted_permissions: Some(vec![
            "session.update.all".into(),
            "session.delete.all".into(),
            "projects.read".into(),
            "agent.modelContext".into(),
            "session.autoTitle".into(),
            "session.artifacts.read".into(),
            "session.artifacts.preview".into(),
        ]),
        ..Default::default()
    };
    let installed = manager.install_from_path(path, approved).unwrap();
    assert_eq!(installed.plugin.permissions, ["session.update.all"]);
}

#[test]
fn plugin_projects_read_requires_review_even_for_legacy_registry_entries() {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(dir.path());
    let root = dir.path().join("source");
    let path = root.to_str().unwrap();
    let grants = vec!["session.read.history".into(), "projects.read".into()];
    write_plugin(&root, capability_manifest(json!({}), json!(grants)), &[]);
    let row = mgr.load_dev_with_grants(path, Some(&grants)).unwrap();
    // Earlier hosts copied arbitrary permission strings from the manifest.
    fs::write(mgr.registry_path(), serde_json::to_vec(&[row]).unwrap()).unwrap();
    mgr.reload_from_disk().unwrap();
    let legacy = mgr.get("demo.caps").unwrap();
    assert_eq!(legacy.permissions, ["session.read.history"]);
    assert!(mgr
        .load_dev_with_grants(path, Some(&legacy.permissions))
        .is_err());
    mgr.load_dev_with_grants(path, Some(&grants)).unwrap();
    mgr.reload_from_disk().unwrap();
    assert_eq!(mgr.get("demo.caps").unwrap().permissions, grants);
    mgr.revoke_permissions("demo.caps", vec!["projects.read".into()])
        .unwrap();
    mgr.reload_from_disk().unwrap();
    assert_eq!(
        mgr.get("demo.caps").unwrap().permissions,
        legacy.permissions
    );
}

#[test]
fn plugin_session_auto_title_legacy_rows_need_separate_approval() {
    assert_legacy_grant_needs_approval(
        "session.autoTitle",
        "sessionAutoTitleApproved",
        "projects.read",
    );
}

#[test]
fn plugin_expert_needs_independent_review_even_on_upgrades() {
    assert_legacy_grant_needs_approval("agent.expert", "agentExpertApproved", "agent.modelContext");
    assert_update_requires_individual_review("agent.expert");
    assert_legacy_grant_needs_approval("net.anyHost", "netAnyHostApproved", "agent.expert");
    assert_update_requires_individual_review("net.anyHost");
}

#[test]
fn plugin_model_context_legacy_rows_need_separate_approval() {
    assert_legacy_grant_needs_approval(
        "agent.modelContext",
        "agentModelContextApproved",
        "projects.read",
    );
}

#[test]
fn plugin_session_artifact_legacy_rows_need_separate_approval() {
    assert_legacy_grant_needs_approval(
        "session.artifacts.read",
        "sessionArtifactsReadApproved",
        "session.artifacts.preview",
    );
    assert_legacy_grant_needs_approval(
        "session.artifacts.preview",
        "sessionArtifactsPreviewApproved",
        "session.artifacts.read",
    );
}

fn assert_legacy_grant_needs_approval(permission: &str, marker: &str, approved: &str) {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(dir.path());
    let source = dir.path().join("source");
    let path = source.to_str().unwrap();
    let prior = vec!["session.update.all".into(), approved.into()];
    let mut grants = prior.clone();
    grants.push(permission.into());
    write_plugin(&source, capability_manifest(json!({}), json!(grants)), &[]);
    mgr.load_dev_with_grants(path, Some(&grants)).unwrap();
    // A previous host could store the unknown string alongside another valid approval.
    let mut rows: Value = serde_json::from_slice(&fs::read(mgr.registry_path()).unwrap()).unwrap();
    let row = rows
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["id"] == "demo.caps")
        .unwrap();
    assert_eq!(
        row.as_object_mut().unwrap().remove(marker),
        Some(json!(true))
    );
    fs::write(mgr.registry_path(), serde_json::to_vec(&rows).unwrap()).unwrap();
    mgr.reload_from_disk().unwrap();
    assert_eq!(mgr.get("demo.caps").unwrap().permissions, prior);
    assert!(mgr.load_dev_with_grants(path, Some(&prior)).is_err());
    mgr.grant_permissions("demo.caps", vec![permission.into()])
        .unwrap();
    mgr.reload_from_disk().unwrap();
    assert_eq!(mgr.get("demo.caps").unwrap().permissions, grants);
    mgr.revoke_permissions("demo.caps", vec![permission.into()])
        .unwrap();
    mgr.reload_from_disk().unwrap();
    assert_eq!(mgr.get("demo.caps").unwrap().permissions, prior);
}

#[test]
fn plugin_projects_read_update_requires_individual_review() {
    assert_update_requires_individual_review("projects.read");
}

#[test]
fn plugin_session_auto_title_update_requires_individual_review() {
    assert_update_requires_individual_review("session.autoTitle");
}

#[test]
fn plugin_model_context_update_requires_individual_review() {
    assert_update_requires_individual_review("agent.modelContext");
}

#[test]
fn plugin_session_artifacts_updates_require_individual_review() {
    assert_update_requires_individual_review("session.artifacts.read");
    assert_update_requires_individual_review("session.artifacts.preview");
}

#[test]
fn plugin_model_context_manifest_contribution_requires_explicit_grant() {
    let dir = tempdir().unwrap();
    let mut manager = identity_manager(dir.path());
    let root = dir.path().join("package");
    write_plugin(
        &root,
        capability_manifest(
            json!({ "modelContext": true }),
            json!(["agent.modelContext"]),
        ),
        &[],
    );
    let denied = manager
        .install_from_path(&root.to_string_lossy(), InstallOptions::default())
        .unwrap_err();
    assert!(denied.to_string().starts_with("PLUGIN_PERMISSION_DENIED"));
    let approved = manager
        .install_from_path(
            &root.to_string_lossy(),
            InstallOptions {
                expected_plugin_id: Some("demo.caps".into()),
                expected_version: Some("0.1.0".into()),
                granted_permissions: Some(vec!["agent.modelContext".into()]),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(approved.plugin.permissions, ["agent.modelContext"]);
}

#[test]
fn plugin_model_context_contribution_rejects_wrong_types_and_missing_grant() {
    for (contributes, permissions) in [
        (json!("true"), json!(["agent.modelContext"])),
        (
            json!({ "modelContext": "true" }),
            json!(["agent.modelContext"]),
        ),
        (json!({ "modelContext": 1 }), json!(["agent.modelContext"])),
        (json!({ "modelContext": true }), json!([])),
        (json!({ "modelContext": true }), json!(["projects.read"])),
    ] {
        let dir = tempdir().unwrap();
        let root = dir.path().join("package");
        write_plugin(&root, capability_manifest(contributes, permissions), &[]);
        let err = read_manifest_err(&root);
        assert!(err.starts_with("PLUGIN_INVALID"), "unexpected: {err}");
    }
}
fn assert_update_requires_individual_review(permission: &str) {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let source = dir.path().join("source");
    let id = "demo.caps";
    write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
    mgr.install_from_path(
        source.to_str().unwrap(),
        InstallOptions {
            auto_update: true,
            ..Default::default()
        },
    )
    .unwrap();
    let package = dir.path().join("update.piplug");
    let mut manifest = identity_manifest(id, "2.0.0");
    manifest["permissions"] = json!([permission]);
    let bytes = make_zip(&[
        ("manifest.json", manifest.to_string().as_bytes()),
        ("main.js", b"// code"),
    ]);
    fs::write(&package, &bytes).unwrap();
    let mut entry = identity_market_entry(id, &package, &bytes);
    entry.versions[0].permissions = vec![permission.into()];
    use_identity_catalog(&mut mgr, vec![entry]);
    for only_auto in [true, false] {
        assert!(mgr.apply_updates(only_auto).unwrap().is_empty());
        let row = mgr.get(id).unwrap();
        assert_eq!(row.version, "1.0.0");
        assert_eq!(row.update_available.unwrap().permission_diff, [permission]);
    }
    let approved = mgr
        .install_from_market(id, None, true, true, Some(vec![permission.into()]))
        .unwrap();
    assert_eq!(approved.plugin.version, "2.0.0");
    assert_eq!(approved.plugin.permissions, [permission]);
}

#[test]
fn plugin_session_review_validates_contributions_inside_the_archive() {
    let dir = tempdir().unwrap();
    let manager = identity_manager(dir.path());
    let path = dir.path().join("fixture.piplug");
    let manifest = capability_manifest(json!({"skills":["skill.md"]}), json!([])).to_string();
    let mut files = vec![
        ("manifest.json", manifest.as_bytes()),
        ("main.js", &b"// script"[..]),
    ];
    fs::write(&path, make_zip(&files)).unwrap();
    assert!(manager
        .review_install(&path)
        .unwrap_err()
        .to_string()
        .contains("skill file missing"));
    files.push(("skill.md", b"# Skill"));
    fs::write(&path, make_zip(&files)).unwrap();
    assert_eq!(manager.review_install(&path).unwrap()["id"], "demo.caps");
    assert!(manager.get("demo.caps").is_none());
}

fn identity_manager(data: &Path) -> PluginManager {
    let market = data.join("plugins/market");
    fs::create_dir_all(&market).unwrap();
    fs::write(market.join("catalog.json"), r#"{"plugins":[]}"#).unwrap();
    PluginManager::new(data, MarketChannel::Official, None)
}

fn identity_manifest(id: &str, version: &str) -> Value {
    json!({
        "schemaVersion": 1, "id": id, "name": "Identity fixture",
        "version": version, "main": "main.js"
    })
}

fn write_identity_package(path: &Path, entry: &str, id: &str, version: &str) -> Vec<u8> {
    let main = Path::new(entry).with_file_name("main.js");
    let bytes = make_zip(&[
        (entry, identity_manifest(id, version).to_string().as_bytes()),
        (
            main.to_str().unwrap().replace('\\', "/").as_str(),
            b"// package code",
        ),
    ]);
    fs::write(path, &bytes).unwrap();
    bytes
}

fn identity_market_entry(id: &str, path: &Path, bytes: &[u8]) -> MarketCatalogEntry {
    MarketCatalogEntry {
        id: id.into(),
        name: id.into(),
        versions: vec![MarketVersion {
            version: "2.0.0".into(),
            url: format!("file://{}", path.display()),
            shasum: sha256_hex(bytes),
            size_bytes: bytes.len() as u64,
            ..Default::default()
        }],
        ..Default::default()
    }
}

fn use_identity_catalog(mgr: &mut PluginManager, entries: Vec<MarketCatalogEntry>) {
    let catalog = MarketCatalogFile {
        plugins: entries,
        ..Default::default()
    };
    let path = mgr.data_dir.join("identity-catalog.json");
    let raw = serde_json::to_vec(&catalog).unwrap();
    fs::write(&path, &raw).unwrap();
    fs::write(mgr.catalog_path(), &raw).unwrap();
    mgr.set_market_channel(
        MarketChannel::Custom,
        Some(format!("file://{}", path.display())),
    );
}

#[test]
fn plugin_identity_directory_manifest_preflight_checks_type_and_size() {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let source = dir.path().join("source");
    let manifest = source.join("manifest.json");
    fs::create_dir_all(&manifest).unwrap();
    let install = |mgr: &mut PluginManager| {
        mgr.install_from_path(source.to_str().unwrap(), InstallOptions::default())
            .unwrap_err()
            .to_string()
    };
    assert!(install(&mut mgr).contains("regular file"));
    fs::remove_dir(&manifest).unwrap();
    fs::File::create(&manifest)
        .unwrap()
        .set_len(MAX_PACKAGE_BYTES + 1)
        .unwrap();
    assert!(install(&mut mgr).contains("50MB limit"));
    assert_eq!(
        fs::read_dir(mgr.data_dir.join("plugins/cache/download"))
            .unwrap()
            .count(),
        0
    );
}

#[cfg(unix)]
#[test]
fn plugin_identity_directory_manifest_preflight_refuses_symlink_and_fifo() {
    use std::os::unix::ffi::OsStrExt;
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let source = dir.path().join("source");
    let manifest = source.join("manifest.json");
    fs::create_dir_all(&source).unwrap();
    let other = dir.path().join("outside.json");
    fs::write(
        &other,
        identity_manifest("fixture.link", "1.0.0").to_string(),
    )
    .unwrap();
    std::os::unix::fs::symlink(other, &manifest).unwrap();
    let install = |mgr: &mut PluginManager| {
        mgr.install_from_path(source.to_str().unwrap(), InstallOptions::default())
            .unwrap_err()
            .to_string()
    };
    assert!(install(&mut mgr).contains("regular file"));
    fs::remove_file(&manifest).unwrap();
    let fifo = std::ffi::CString::new(manifest.as_os_str().as_bytes()).unwrap();
    // SAFETY: The NUL-terminated path points into this test's private tempdir.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    assert!(install(&mut mgr).contains("regular file"));
}

#[test]
fn plugin_identity_marketplace_rejects_manifest_id_mismatch_before_cache_write() {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let package = dir.path().join("fixture.piplug");
    let bytes = write_identity_package(&package, "manifest.json", "Identity.Catalog", "2.0.0");
    let id = "identity.catalog";
    use_identity_catalog(&mut mgr, vec![identity_market_entry(id, &package, &bytes)]);
    let cached = mgr
        .data_dir
        .join("plugins/cache/download/identity.catalog-2.0.0.piplug");
    fs::write(&cached, b"untouched cache entry").unwrap();
    let registry = fs::read(mgr.registry_path()).unwrap();
    let error = mgr
        .install_from_market(id, None, true, false, None)
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("PLUGIN_INTEGRITY") && error.contains("does not match"),
        "{error}"
    );
    assert_eq!(fs::read(cached).unwrap(), b"untouched cache entry");
    assert_eq!(fs::read(mgr.registry_path()).unwrap(), registry);
    assert!(mgr.get("Identity.Catalog").is_none());
}

#[test]
fn plugin_identity_auto_updates_skip_ineligible_rows_and_continue() {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let source = dir.path().join("source");
    let valid = "identity.valid";
    write_plugin(&source, identity_manifest(valid, "1.0.0"), &[]);
    let seed = mgr
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                auto_update: true,
                ..Default::default()
            },
        )
        .unwrap()
        .plugin;
    for (index, id) in [
        "identity.legacy!",
        "identity.collision",
        "Identity.Collision",
    ]
    .into_iter()
    .enumerate()
    {
        mgr.runtime.insert(
            index,
            PluginSummary {
                id: id.into(),
                path: None,
                ..seed.clone()
            },
        );
    }
    mgr.save().unwrap();
    let entries = ["identity.legacy!", "identity.collision", valid]
        .into_iter()
        .map(|id| {
            let package = dir.path().join(format!("{id}.piplug"));
            let bytes = write_identity_package(&package, "manifest.json", id, "2.0.0");
            identity_market_entry(id, &package, &bytes)
        })
        .collect();
    use_identity_catalog(&mut mgr, entries);
    let results = mgr.apply_updates(true).unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].plugin.id, valid);
    assert_eq!(mgr.get(valid).unwrap().version, "2.0.0");
    for id in ["identity.legacy!", "identity.collision"] {
        assert_eq!(mgr.get(id).unwrap().version, "1.0.0");
        assert!(mgr
            .install_from_market(id, None, true, false, None)
            .is_err());
    }
}

#[test]
fn plugin_identity_archive_manifest_follows_platform_casing() {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let stage = mgr.data_dir.join("plugins/cache/download");
    fs::write(stage.join("case-probe"), b"").unwrap();
    let case_insensitive = stage.join("CASE-PROBE").is_file();
    for (entry, id) in [
        ("Manifest.json", "identity.archive"),
        ("wrapper/Manifest.json", "identity.wrapped"),
    ] {
        let package = dir.path().join(format!("{id}.piplug"));
        write_identity_package(&package, entry, id, "1.0.0");
        let result = mgr.install_from_package(package.to_str().unwrap(), InstallOptions::default());
        if case_insensitive {
            assert_eq!(result.unwrap().plugin.id, id);
        } else {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("manifest.json missing"));
        }
    }

    let package = dir.path().join("mixed-case-wrapper.piplug");
    fs::write(
        &package,
        make_zip(&[
            (
                "wrapper/manifest.json",
                identity_manifest("identity.first", "1.0.0")
                    .to_string()
                    .as_bytes(),
            ),
            (
                "Wrapper/manifest.json",
                identity_manifest("identity.last", "1.0.0")
                    .to_string()
                    .as_bytes(),
            ),
            ("Wrapper/main.js", b"// wrapper code"),
        ]),
    )
    .unwrap();
    let result = mgr.install_from_package(package.to_str().unwrap(), InstallOptions::default());
    if case_insensitive {
        assert_eq!(result.unwrap().plugin.id, "identity.last");
        assert!(mgr.get("identity.first").is_none());
    } else {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("multiple plugin roots"));
    }
}

#[test]
fn plugin_identity_archive_manifest_uses_nearest_existing_stage_parent() {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let cache = mgr.data_dir.join("plugins/cache");
    let download = cache.join("download");
    fs::remove_dir(&download).unwrap();
    fs::write(cache.join("case-probe"), b"").unwrap();
    let case_insensitive = cache.join("CASE-PROBE").is_file();
    let package = dir.path().join("mixed-case.piplug");
    let id = "identity.inherited";
    write_identity_package(&package, "Manifest.json", id, "1.0.0");
    let result = mgr.install_from_package(package.to_str().unwrap(), InstallOptions::default());
    if case_insensitive {
        assert_eq!(result.unwrap().plugin.id, id);
    } else {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("manifest.json missing"));
        assert!(!download.exists());
    }
}

#[cfg(windows)]
#[test]
fn plugin_identity_archive_manifest_uses_ntfs_download_case_flag() {
    let dir = tempdir().unwrap();
    let mut mgr = identity_manager(&dir.path().join("host"));
    let cache = mgr.data_dir.join("plugins/cache");
    let download = cache.join("download");
    fs::write(cache.join("case-probe"), b"").unwrap();
    if !cache.join("CASE-PROBE").is_file() {
        eprintln!("Skipping: test requires a case-insensitive parent directory");
        return;
    }
    let output = std::process::Command::new("fsutil.exe")
        .args(["file", "setCaseSensitiveInfo"])
        .arg(&download)
        .arg("enable")
        .output()
        .unwrap();
    if !output.status.success() {
        eprintln!(
            "Skipping: cannot set NTFS casing on the test directory: {}",
            String::from_utf8_lossy(&output.stdout)
        );
        return;
    }
    // Keep download empty: a probe must not depend on names inside it.
    let package = dir.path().join("mixed-case.piplug");
    write_identity_package(&package, "Manifest.json", "identity.case-flag", "1.0.0");
    let result = mgr.install_from_package(package.to_str().unwrap(), InstallOptions::default());
    assert_eq!(
        result.unwrap_err().to_string(),
        "PLUGIN_INVALID: manifest.json missing in package"
    );
    assert_eq!(fs::read_dir(download).unwrap().count(), 0);
}

#[test]
fn plugin_identity_rejects_unsafe_ids_before_staging() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let staging = data.join("plugins/cache/download");
    fs::remove_dir(&staging).unwrap();
    fs::write(&staging, b"no staging").unwrap();
    let source = dir.path().join("source");
    for id in [
        ".",
        "..",
        "...",
        "single",
        ".demo.tool",
        "demo.tool.",
        "demo..tool",
        "demo/tool",
        "demo\\tool",
        "demo.tool!",
        "NUL.tool",
        "COM1.tool",
        "lpt9.tool",
        "demo.tool\n",
    ] {
        write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
        let error = mgr
            .install_from_path(source.to_str().unwrap(), InstallOptions::default())
            .unwrap_err()
            .to_string();
        assert!(error.starts_with("PLUGIN_INVALID: id"), "{id:?}: {error}");
        let error = mgr
            .load_dev(source.to_str().unwrap())
            .unwrap_err()
            .to_string();
        assert!(error.starts_with("PLUGIN_INVALID: id"), "{id:?}: {error}");
    }
    assert_eq!(fs::read(&staging).unwrap(), b"no staging");
}

#[test]
fn plugin_identity_conflicts_leave_registry_and_disk_unchanged() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let source = dir.path().join("source");
    let id = "identity.tool-name";
    write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
    mgr.install_from_path(source.to_str().unwrap(), InstallOptions::default())
        .unwrap();
    let installed = mgr.installed_dir(id).join("manifest.json");
    let installed_bytes = fs::read(&installed).unwrap();
    let private = mgr.data_dir_for(id).join("retained.txt");
    fs::write(&private, b"user data").unwrap();
    let registry = fs::read(mgr.registry_path()).unwrap();
    let staging = data.join("plugins/cache/download");
    fs::remove_dir(&staging).unwrap();
    fs::write(&staging, b"no staging").unwrap();

    for alias in ["Identity.Tool-Name", "IDENTITY.TOOL-NAME"] {
        let manifest = identity_manifest(alias, "2.0.0");
        write_plugin(&source, manifest.clone(), &[]);
        let pkg = dir.path().join("alias.piplug");
        fs::write(
            &pkg,
            make_zip(&[
                ("manifest.json", manifest.to_string().as_bytes()),
                ("main.js", b"export function onLoad() {}"),
            ]),
        )
        .unwrap();
        let opts = InstallOptions::default();
        for error in [
            mgr.install_from_path(source.to_str().unwrap(), opts.clone())
                .unwrap_err(),
            mgr.install_from_package(pkg.to_str().unwrap(), opts)
                .unwrap_err(),
            mgr.load_dev(source.to_str().unwrap()).unwrap_err(),
            mgr.install_from_market(alias, None, true, false, None)
                .unwrap_err(),
        ] {
            let error = error.to_string();
            assert!(
                error.contains("would share storage") && error.contains(id),
                "{error}"
            );
        }
        assert!(mgr.get(alias).is_none(), "{alias}");
    }
    assert_eq!(fs::read(mgr.registry_path()).unwrap(), registry);
    assert_eq!(fs::read(installed).unwrap(), installed_bytes);
    assert_eq!(fs::read(private).unwrap(), b"user data");
    assert_eq!(fs::read(staging).unwrap(), b"no staging");
    assert_eq!(
        fs::read_dir(data.join("plugins/cache/backup"))
            .unwrap()
            .count(),
        0
    );
}

#[test]
fn plugin_identity_keeps_valid_punctuation_variants_independent() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let source = dir.path().join("source");
    let ids = [
        "com.example-plugin",
        "com.example_plugin",
        "com.example.plugin",
    ];
    for id in ids {
        write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
        mgr.install_from_path(source.to_str().unwrap(), InstallOptions::default())
            .unwrap();
        fs::write(mgr.data_dir_for(id).join("retained.txt"), id).unwrap();
    }
    mgr.reload_from_disk().unwrap();
    for id in ids {
        assert_eq!(mgr.get(id).unwrap().id, id);
        assert_eq!(
            fs::read_to_string(mgr.data_dir_for(id).join("retained.txt")).unwrap(),
            id
        );
    }
}

#[test]
fn plugin_identity_exact_upgrade_preserves_existing_data_path_after_reload() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let source = dir.path().join("source");
    let id = "Identity.Dev_Tool";
    write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
    let first = mgr
        .install_from_path(source.to_str().unwrap(), InstallOptions::default())
        .unwrap();
    let data_path = data.join("plugins/data").join(id);
    assert_eq!(mgr.data_dir_for(id), data_path);
    let private = data_path.join("retained.txt");
    fs::write(&private, b"user data").unwrap();

    let pkg = dir.path().join("upgrade.piplug");
    write_identity_package(&pkg, "wrapper/manifest.json", id, "2.0.0");
    let second = mgr
        .install_from_package(pkg.to_str().unwrap(), InstallOptions::default())
        .unwrap();
    assert!(second.upgraded);
    mgr.reload_from_disk().unwrap();
    let installed = mgr.get(id).unwrap();
    assert_eq!(installed.version, "2.0.0");
    assert_eq!(installed.path, first.plugin.path);
    assert_eq!(installed.installed_at, first.plugin.installed_at);
    assert_eq!(mgr.data_dir_for(id), data_path);
    assert_eq!(
        fs::read(data.join("plugins/installed").join(id).join("main.js")).unwrap(),
        b"// package code"
    );
    assert_eq!(fs::read(private).unwrap(), b"user data");
}

#[test]
fn plugin_identity_preserves_historical_registry_and_reserves_legacy_storage() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let source = dir.path().join("source");
    write_plugin(&source, identity_manifest("identity.seed", "1.0.0"), &[]);
    let seed = mgr.load_dev(source.to_str().unwrap()).unwrap();
    // Write rows and paths as older hosts did; admission must not retroactively
    // validate them on startup, but new ids must not take over their storage.
    let mut rows = Vec::new();
    for (id, alias) in [
        ("identity.legacy!name", "identity.legacy_name"),
        // JS replaces the two UTF-16 units; Rust's directory sanitizer uses
        // one underscore for the same scalar. This alias is partition-only.
        ("identity.legacy\u{1f4a1}part", "identity.legacy__part"),
        ("identity.legacy-dot.", "identity.legacy-dot"),
    ] {
        let installed = data.join("plugins/installed").join(sanitize_id(id));
        write_plugin(&installed, identity_manifest(id, "1.0.0"), &[]);
        let private = data.join("plugins/data").join(sanitize_id(id));
        fs::create_dir_all(&private).unwrap();
        fs::write(private.join("retained.txt"), b"legacy data").unwrap();
        let row = PluginSummary {
            id: id.into(),
            source: "installed".into(),
            path: Some(installed.to_string_lossy().into_owned()),
            ..seed.clone()
        };
        rows.push((row, alias, private));
    }
    fs::write(
        mgr.registry_path(),
        serde_json::to_vec(&rows.iter().map(|(row, _, _)| row).collect::<Vec<_>>()).unwrap(),
    )
    .unwrap();
    mgr.reload_from_disk().unwrap();
    let registry = fs::read(mgr.registry_path()).unwrap();
    for (row, alias, private) in rows {
        assert_eq!(mgr.get(&row.id).unwrap().path, row.path);
        assert_eq!(mgr.manifest_for(&row.id).unwrap().unwrap().id, row.id);
        for (candidate, message) in [
            (&*row.id, "PLUGIN_INVALID: id"),
            (alias, "would share storage"),
        ] {
            write_plugin(&source, identity_manifest(candidate, "2.0.0"), &[]);
            let error = mgr
                .install_from_path(source.to_str().unwrap(), InstallOptions::default())
                .unwrap_err()
                .to_string();
            assert!(error.contains(message), "{error}");
        }
        assert_eq!(
            fs::read(private.join("retained.txt")).unwrap(),
            b"legacy data"
        );
    }
    assert_eq!(fs::read(mgr.registry_path()).unwrap(), registry);
}

#[test]
fn plugin_identity_applies_to_bundled_and_dev_registrations() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let dev = dir.path().join("dev");
    write_plugin(&dev, identity_manifest("identity.dev-tool", "1.0.0"), &[]);
    mgr.load_dev(dev.to_str().unwrap()).unwrap();
    let bundled = dir.path().join("bundled");
    write_plugin(
        &bundled.join("one"),
        identity_manifest("Identity.Dev-Tool", "1.0.0"),
        &[],
    );
    write_plugin(
        &bundled.join("two"),
        identity_manifest("identity.bundled-tool", "1.0.0"),
        &[],
    );
    mgr.sync_builtin(Some(&bundled)).unwrap();
    assert!(mgr.get("identity.dev-tool").is_some());
    assert!(mgr.get("Identity.Dev-Tool").is_none());
    assert!(mgr.get("identity.bundled-tool").unwrap().bundled);
    write_plugin(
        &dev,
        identity_manifest("Identity.Bundled-Tool", "1.0.0"),
        &[],
    );
    let error = mgr.load_dev(dev.to_str().unwrap()).unwrap_err().to_string();
    assert!(error.contains("would share storage"), "{error}");
}

#[test]
fn plugin_identity_bundled_alias_cannot_take_over_after_a_gap() {
    let dir = tempdir().unwrap();
    let data = dir.path().join("host");
    let mut mgr = identity_manager(&data);
    let bundled = dir.path().join("bundled");
    let source = bundled.join("plugin");
    let id = "identity.bundled";
    let alias = "Identity.Bundled";
    write_plugin(&source, identity_manifest(id, "1.0.0"), &[]);
    mgr.sync_builtin(Some(&bundled)).unwrap();
    let private = mgr.data_dir_for(id);
    fs::create_dir_all(&private).unwrap();
    let sentinel = private.join("data.txt");
    fs::write(&sentinel, b"original private data").unwrap();

    // Reuse the resource path so the old row must not point at the alias.
    for alias_shipped in [true, false, true] {
        if alias_shipped {
            write_plugin(&source, identity_manifest(alias, "2.0.0"), &[]);
        } else {
            fs::remove_dir_all(&source).unwrap();
        }
        mgr.sync_builtin(Some(&bundled)).unwrap();
        mgr.reload_from_disk().unwrap();
        assert!(mgr.get(alias).is_none());
        let reserved = mgr.get(id).unwrap();
        assert!(reserved.path.is_none());
        assert_eq!(reserved.version, "1.0.0");
        assert_eq!(fs::read(&sentinel).unwrap(), b"original private data");
    }
    assert!(mgr.uninstall(id).unwrap());
    mgr.reload_from_disk().unwrap();
    mgr.sync_builtin(Some(&bundled)).unwrap();
    assert!(mgr.get(alias).unwrap().bundled);
}

#[test]
fn accepts_and_summarizes_new_contributions() {
    // ASTERDESK_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "demo.caps",
            "name": "Caps",
            "version": "0.1.0",
            "main": "main.js",
            "ui": { "panel": "renderer/index.html" },
            "contributes": {
                "commands": [{ "id": "a", "title": "A" }],
                "views": [{ "id": "changes", "title": "Changes", "entry": "views/changes.html" }],
                "settings": [{
                    "key": "openShortcut",
                    "title": "Open shortcut",
                    "type": "shortcut",
                    "default": "Mod+Shift+A",
                    "command": "a",
                    "scope": "plugin"
                }],
                "agentTools": [{ "name": "t", "description": "d" }],
                "skills": ["./skills/a.md", { "path": "skills/b.md", "id": "b" }],
                "themes": [{ "id": "midnight", "label": "Midnight", "path": "themes/m.css", "base": "dark" }],
                "mcpServers": [
                    { "id": "local", "transport": "stdio", "command": "mcp-files", "args": ["--root", "."] },
                    { "id": "remote", "transport": "http", "url": "https://example.com/mcp" }
                ],
                "services": [{ "id": "watcher" }],
                "bus": { "publish": ["notes.created"], "subscribe": ["notes.**"] }
            },
            "permissions": [
                "ui.panel",
                "ui.view",
                "ui.theme",
                "agent.tool.register",
                "mcp.server.local",
                "mcp.server.remote",
                "background.service",
                "bus.publish",
                "bus.subscribe"
            ],
        }),
        &[
            ("renderer/index.html", "<html></html>"),
            ("views/changes.html", "<html></html>"),
            ("skills/a.md", "---\nname: A\n---\nbody"),
            ("skills/b.md", "body"),
            ("themes/m.css", ":root { --ds-bg: #000; }"),
        ],
    );
    let manifest = PluginManager::read_manifest(&root).unwrap();
    assert_eq!(
        derive_capabilities(&manifest),
        vec!["panel", "commands", "views", "tools", "skills", "themes", "mcp", "services", "bus"]
    );

    let data = tempdir().unwrap();
    unsafe {
        std::env::set_var("ASTERDESK_DATA_DIR", data.path());
    }
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    let summary = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert!(summary.capabilities.contains(&"mcp".to_string()));
    assert!(summary.capabilities.contains(&"bus".to_string()));
    assert_eq!(summary.settings.len(), 1);
    assert_eq!(summary.settings[0].scope, "plugin");
    unsafe {
        std::env::remove_var("ASTERDESK_DATA_DIR");
    }
}

#[test]
fn missing_contributed_files_are_rejected() {
    let dir = tempdir().unwrap();
    let skill_root = dir.path().join("skill");
    write_plugin(
        &skill_root,
        capability_manifest(json!({ "skills": ["skills/gone.md"] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&skill_root).contains("skill file missing"));

    let theme_root = dir.path().join("theme");
    write_plugin(
        &theme_root,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/gone.css" }] }),
            json!(["ui.theme"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&theme_root).contains("theme css missing"));
}

#[test]
fn contributed_paths_must_stay_inside_the_plugin() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        capability_manifest(json!({ "skills": ["../outside.md"] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&root).contains("traversal"));
}

#[test]
fn theme_contributions_require_permission_and_css() {
    let dir = tempdir().unwrap();
    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css" }] }),
            json!([]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.theme permission"));

    let wrong_ext = dir.path().join("wrong-ext");
    write_plugin(
        &wrong_ext,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.json" }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.json", "{}")],
    );
    assert!(read_manifest_err(&wrong_ext).contains(".css file"));
}

#[test]
fn theme_assets_are_absolute_paths_on_the_whitelist() {
    let dir = tempdir().unwrap();

    // A theme asset is an absolute path, so the files live outside the plugin package.
    let art = dir.path().join("shared/art");
    std::fs::create_dir_all(&art).unwrap();
    std::fs::write(art.join("bg.png"), "png").unwrap();
    let font_dir = dir.path().join("shared/font");
    std::fs::create_dir_all(&font_dir).unwrap();
    std::fs::write(font_dir.join("ui.woff2"), "woff").unwrap();
    let bg = art.join("bg.png").to_string_lossy().replace('\\', "/");
    let font = font_dir
        .join("ui.woff2")
        .to_string_lossy()
        .replace('\\', "/");

    // No longer assets: package-relative spellings, escapes, a wrong extension.
    for (name, asset) in [
        ("relative", "art/bg.png".to_string()),
        ("dot-relative", "./art/bg.png".to_string()),
        ("escape", "../bg.png".to_string()),
        ("traversal", format!("{bg}/../bg.png")),
        ("wrong-ext", bg.replace(".png", ".gif")),
    ] {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css", "assets": [asset] }] }),
                json!(["ui.theme"]),
            ),
            &[("themes/a.css", ":root {}")],
        );
        assert!(
            read_manifest_err(&root).contains("absolute image or font path"),
            "{name} was accepted"
        );
    }

    // An absolute path that is simply not there.
    let missing = dir.path().join("missing");
    write_plugin(
        &missing,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css", "assets": [format!("{bg}.gone.png")] }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(read_manifest_err(&missing).contains("asset missing"));

    // Two spellings of one file are one asset.
    let duplicated = dir.path().join("duplicated");
    write_plugin(
        &duplicated,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css", "assets": [bg.clone(), format!("file://{bg}")] }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(read_manifest_err(&duplicated).contains("twice"));

    // Absolute paths, including the file: spelling, are accepted.
    let ok = dir.path().join("ok");
    write_plugin(
        &ok,
        capability_manifest(
            json!({ "themes": [{ "id": "a", "label": "A", "path": "themes/a.css", "assets": [bg.clone(), format!("file://{font}")] }] }),
            json!(["ui.theme"]),
        ),
        &[("themes/a.css", ":root {}")],
    );
    assert!(PluginManager::read_manifest(&ok).is_ok());
}

#[test]
fn window_appearance_requires_permission_and_a_hex_colour() {
    let dir = tempdir().unwrap();

    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "dark": "#0d1424" } } }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.window.appearance permission"));

    let bad_colour = dir.path().join("bad-colour");
    write_plugin(
        &bad_colour,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "dark": "#0d1424ccc" } } }),
            json!(["ui.window.appearance"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_colour).contains("#rrggbb or #rrggbbaa"));

    let ok = dir.path().join("ok");
    write_plugin(
        &ok,
        capability_manifest(
            json!({ "windowAppearance": { "backgroundColor": { "light": "#f5f5f5", "dark": "#0d1424cc" } } }),
            json!(["ui.window.appearance"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&ok).is_ok());
}

#[test]
fn view_contributions_preserve_placement_and_scope() {
    let dir = tempdir().unwrap();
    let contributes = json!({ "views": [
        { "id": "legacy", "title": "Legacy", "entry": "view.html" },
        { "id": "notes", "title": "Notes", "entry": "view.html", "placement": "workPanel",
          "acceptsTranscriptSelection": true },
        { "id": "page", "title": "Page", "entry": "view.html", "placement": "sidebar",
          "acceptsTranscriptSelection": false },
        { "id": "app", "title": "App", "entry": "view.html", "placement": "sidebar", "scope": "global" },
        { "id": "files", "title": "Files", "entry": "view.html", "placement": "sidebar", "scope": "project" },
        { "id": "chat", "title": "Chat", "entry": "view.html", "placement": "sidebar", "scope": "session" }
    ] });
    write_plugin(
        dir.path(),
        capability_manifest(contributes.clone(), json!(["ui.view"])),
        &[("view.html", "<html></html>")],
    );
    let loaded = PluginManager::read_manifest(dir.path()).unwrap();
    assert_eq!(loaded.contributes, Some(contributes));
}

#[test]
fn view_contributions_reject_invalid_placement_and_sidebar_selection() {
    let dir = tempdir().unwrap();
    let error = |placement: Value, selection: bool, permissions: Value| {
        let contributes = json!({ "views": [{
            "id": "page", "title": "Page", "entry": "view.html",
            "placement": placement, "acceptsTranscriptSelection": selection
        }] });
        write_plugin(
            dir.path(),
            capability_manifest(contributes, permissions),
            &[("view.html", "<html></html>")],
        );
        read_manifest_err(dir.path())
    };
    for placement in [
        json!("composer"),
        json!(""),
        json!(null),
        json!(false),
        json!(1),
        json!({}),
        json!(["sidebar"]),
    ] {
        assert!(error(placement, false, json!(["ui.view"])).contains("view page placement"));
    }
    assert!(error(json!("sidebar"), false, json!([])).contains("ui.view permission"));
    assert!(error(json!("sidebar"), true, json!(["ui.view"]))
        .contains("cannot accept transcript selection in the sidebar"));
}

#[test]
fn view_contributions_preserve_optional_scopes() {
    let dir = tempdir().unwrap();
    let contributes = json!({ "views": [
        { "id": "legacy", "title": "Legacy", "entry": "view.html" },
        { "id": "app", "title": "App", "entry": "view.html", "scope": "global" },
        { "id": "files", "title": "Files", "entry": "view.html", "scope": "project" },
        { "id": "chat", "title": "Chat", "entry": "view.html", "scope": "session" }
    ] });
    write_plugin(
        dir.path(),
        capability_manifest(contributes.clone(), json!(["ui.view"])),
        &[("view.html", "<html></html>")],
    );
    let loaded = PluginManager::read_manifest(dir.path()).unwrap();
    assert_eq!(loaded.contributes, Some(contributes));
}

#[test]
fn view_contributions_reject_invalid_scopes() {
    let dir = tempdir().unwrap();
    for scope in [
        json!("workspace"),
        json!(null),
        json!(false),
        json!(1),
        json!({}),
        json!(["project"]),
    ] {
        let contributes = json!({ "views": [
            { "id": "files", "title": "Files", "entry": "view.html", "scope": scope }
        ] });
        write_plugin(
            dir.path(),
            capability_manifest(contributes, json!(["ui.view"])),
            &[("view.html", "<html></html>")],
        );
        assert!(read_manifest_err(dir.path()).contains("view files scope"));
    }
}

#[test]
fn view_contributions_preserve_optional_transcript_selection() {
    let dir = tempdir().unwrap();
    let contributes = json!({ "views": [
        { "id": "legacy", "title": "Legacy", "entry": "view.html" },
        { "id": "notes", "title": "Notes", "entry": "view.html", "scope": "session",
          "acceptsTranscriptSelection": true },
        { "id": "files", "title": "Files", "entry": "view.html", "acceptsTranscriptSelection": false }
    ] });
    write_plugin(
        dir.path(),
        capability_manifest(contributes.clone(), json!(["ui.view"])),
        &[("view.html", "<html></html>")],
    );
    let loaded = PluginManager::read_manifest(dir.path()).unwrap();
    let serialized = serde_json::to_value(loaded).unwrap();
    assert_eq!(serialized["contributes"], contributes);
}

#[test]
fn view_contributions_reject_non_boolean_transcript_selection() {
    let dir = tempdir().unwrap();
    for flag in [
        json!(null),
        json!("true"),
        json!(1),
        json!({}),
        json!([true]),
    ] {
        let contributes = json!({ "views": [{
            "id": "notes", "title": "Notes", "entry": "view.html", "acceptsTranscriptSelection": flag
        }] });
        write_plugin(
            dir.path(),
            capability_manifest(contributes, json!(["ui.view"])),
            &[("view.html", "<html></html>")],
        );
        assert!(read_manifest_err(dir.path())
            .contains("view notes acceptsTranscriptSelection must be a boolean"));
    }
}

#[test]
fn view_contributions_require_permission_and_an_existing_entry() {
    let dir = tempdir().unwrap();
    let view = |extra: Value| json!({ "views": [extra] });

    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            view(json!({ "id": "a", "title": "A", "entry": "views/a.html" })),
            json!([]),
        ),
        &[("views/a.html", "<html></html>")],
    );
    assert!(read_manifest_err(&no_perm).contains("ui.view permission"));

    let missing_entry = dir.path().join("missing-entry");
    write_plugin(
        &missing_entry,
        capability_manifest(
            view(json!({ "id": "a", "title": "A", "entry": "views/a.html" })),
            json!(["ui.view"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&missing_entry).contains("view entry missing"));

    let no_title = dir.path().join("no-title");
    write_plugin(
        &no_title,
        capability_manifest(
            view(json!({ "id": "a", "title": "  ", "entry": "views/a.html" })),
            json!(["ui.view"]),
        ),
        &[("views/a.html", "<html></html>")],
    );
    assert!(read_manifest_err(&no_title).contains("requires a title"));

    // A localized title is accepted, and the entry may not escape the root.
    let escaping = dir.path().join("escaping");
    write_plugin(
        &escaping,
        capability_manifest(
            view(json!({
                "id": "a",
                "title": { "en": "A", "zh-CN": "甲" },
                "entry": "../outside.html"
            })),
            json!(["ui.view"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&escaping).contains("traversal"));
}

#[test]
fn bundled_plugins_refresh_from_disk_but_keep_user_state() {
    let ship = tempdir().unwrap();
    let plugin_manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.files",
            "name": "Files",
            "version": version,
            "main": "main.js",
            "contributes": {
                "views": [{ "id": "tree", "title": "Files", "entry": "views/tree.html" }]
            },
            "permissions": ["ui.view"],
        })
    };
    let root = ship.path().join("pi.files");
    write_plugin(
        &root,
        plugin_manifest("1.0.0"),
        &[("views/tree.html", "<html></html>")],
    );

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let listed = mgr.get("pi.files").expect("bundled plugin is registered");
    assert_eq!(listed.source, "builtin");
    assert_eq!(listed.version, "1.0.0");
    assert!(listed.enabled, "a bundled plugin is on by default");
    assert!(listed.capabilities.contains(&"views".to_string()));

    // A bundled plugin is part of the app, so it cannot be uninstalled.
    assert!(mgr
        .uninstall("pi.files")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"),);

    // The user turning it off must survive the next launch, even though the
    // rest of the row is rebuilt from the shipped manifest.
    mgr.set_enabled("pi.files", false).unwrap();
    write_plugin(
        &root,
        plugin_manifest("2.0.0"),
        &[("views/tree.html", "<html></html>")],
    );
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.files").unwrap();
    assert_eq!(after.version, "2.0.0", "an app update refreshes the row");
    assert!(!after.enabled, "the user's choice is not overwritten");

    // A build that stops shipping it leaves no orphan row behind.
    fs::remove_dir_all(&root).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    assert!(mgr.get("pi.files").is_none());
}

#[test]
fn bundled_plugin_can_default_to_disabled_without_overwriting_user_state() {
    let ship = tempdir().unwrap();
    let root = ship.path().join("pi.opt-in");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "pi.opt-in",
            "name": "Opt In",
            "version": "1.0.0",
            "main": "main.js",
            "enabledByDefault": false,
            "permissions": ["ui.panel"],
        }),
        &[],
    );

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let listed = mgr.get("pi.opt-in").expect("bundled plugin is registered");
    assert!(!listed.enabled, "opt-in bundled plugins start disabled");
    assert_eq!(listed.status, "disabled");
    assert!(mgr
        .uninstall("pi.opt-in")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"),);

    mgr.set_enabled("pi.opt-in", true).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.opt-in").unwrap();
    assert!(after.enabled, "an explicit enable survives the next launch");
}

#[test]
fn bundled_plugins_load_from_multiple_directories_and_single_plugin_paths() {
    let shipped = tempdir().unwrap();
    write_plugin(
        &shipped.path().join("pi.bundled-one"),
        identity_manifest("pi.bundled-one", "1.0.0"),
        &[],
    );
    let single = tempdir().unwrap();
    write_plugin(
        single.path(),
        identity_manifest("pi.bundled-two", "1.0.0"),
        &[],
    );

    let data = tempdir().unwrap();
    let mut mgr = identity_manager(data.path());
    mgr.sync_builtin_dirs(&[shipped.path().to_path_buf(), single.path().to_path_buf()])
        .unwrap();

    let first = mgr
        .get("pi.bundled-one")
        .expect("entry in a plugins directory is bundled");
    let second = mgr
        .get("pi.bundled-two")
        .expect("single plugin directory is bundled");
    assert!(first.bundled && first.source == "builtin");
    assert!(second.bundled && second.source == "builtin");
    assert_eq!(Path::new(second.path.as_deref().unwrap()), single.path());
}

/// The user updates a bundled plugin; the update must outlive the next launch
/// while the plugin stays uninstallable (ADR 0241).
#[test]
fn a_bundled_plugin_keeps_the_update_the_user_installed() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let shipped_manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, shipped_manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    assert!(mgr.get("pi.view").unwrap().bundled);

    let update = data.path().join("package");
    write_plugin(&update, shipped_manifest("1.1.0"), &[]);
    let installed = mgr
        .install_from_path(
            update.to_str().unwrap(),
            InstallOptions {
                source: "marketplace".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(installed.plugin.source, "marketplace");
    assert!(
        installed.plugin.bundled,
        "updating does not stop a plugin from being bundled"
    );

    // The next launch reconciles against the shipped 1.0.0 again.
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").unwrap();
    assert_eq!(
        after.version, "1.1.0",
        "the user's update is not rolled back"
    );
    assert_eq!(after.source, "marketplace");
    assert!(after.bundled);
    assert_eq!(after.path, installed.plugin.path);

    // Updating is allowed; removing is still not.
    assert!(mgr
        .uninstall("pi.view")
        .unwrap_err()
        .to_string()
        .contains("cannot be uninstalled"));
}

/// The other direction: an app update that ships a newer version than the one
/// the user installed must win, otherwise a stale install would pin the plugin
/// for good.
#[test]
fn a_newer_shipped_version_replaces_an_older_user_install() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let update = data.path().join("package");
    write_plugin(&update, manifest("1.1.0"), &[]);
    mgr.install_from_path(
        update.to_str().unwrap(),
        InstallOptions {
            source: "marketplace".into(),
            enable: true,
            ..Default::default()
        },
    )
    .unwrap();

    // The app update ships 2.0.0.
    fs::remove_dir_all(&shipped).unwrap();
    write_plugin(&shipped, manifest("2.0.0"), &[]);
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").unwrap();
    assert_eq!(after.version, "2.0.0");
    assert_eq!(after.source, "builtin");
    assert!(after.bundled);
}

/// A build that stops shipping the plugin stops protecting it: the user's
/// install is left alone, and it becomes theirs to remove.
#[test]
fn a_plugin_a_build_stops_shipping_is_no_longer_bundled() {
    let ship = tempdir().unwrap();
    let shipped = ship.path().join("pi.view");
    let manifest = |version: &str| {
        json!({
            "schemaVersion": 1,
            "id": "pi.view",
            "name": "View",
            "version": version,
            "main": "main.js",
            "permissions": ["ui.panel"],
        })
    };
    write_plugin(&shipped, manifest("1.0.0"), &[]);

    let data = tempdir().unwrap();
    let mut mgr = PluginManager::new(data.path(), MarketChannel::Official, None);
    mgr.sync_builtin(Some(ship.path())).unwrap();

    let update = data.path().join("package");
    write_plugin(&update, manifest("1.1.0"), &[]);
    mgr.install_from_path(
        update.to_str().unwrap(),
        InstallOptions {
            source: "marketplace".into(),
            enable: true,
            ..Default::default()
        },
    )
    .unwrap();

    fs::remove_dir_all(&shipped).unwrap();
    mgr.sync_builtin(Some(ship.path())).unwrap();
    let after = mgr.get("pi.view").expect("the user's install survives");
    assert_eq!(after.version, "1.1.0");
    assert!(
        !after.bundled,
        "a plugin this build does not ship is not advertised as bundled"
    );
    assert!(mgr.uninstall("pi.view").unwrap());
}

#[test]
fn stdio_mcp_commands_may_not_escape_the_plugin() {
    let dir = tempdir().unwrap();
    for (name, command, expected) in [
        ("absolute", "/usr/bin/evil", "absolute"),
        ("traversal", "../evil.js", "traversal"),
        ("shell", "sh -c evil", "executable name"),
    ] {
        let root = dir.path().join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({ "mcpServers": [{ "id": "s", "transport": "stdio", "command": command }] }),
                json!(["mcp.server.local"]),
            ),
            &[],
        );
        assert!(
            read_manifest_err(&root).contains(expected),
            "command {command} should be rejected"
        );
    }
}

#[test]
fn remote_mcp_urls_accept_non_loopback_http() {
    let dir = tempdir().unwrap();
    let remote = dir.path().join("remote");
    write_plugin(
        &remote,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "http://example.com/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&remote).is_ok());

    let credentials = dir.path().join("credentials");
    write_plugin(
        &credentials,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "https://u:p@example.com/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&credentials).contains("credentials"));

    let loopback = dir.path().join("loopback");
    write_plugin(
        &loopback,
        capability_manifest(
            json!({ "mcpServers": [{ "id": "s", "transport": "http", "url": "http://127.0.0.1:8931/mcp" }] }),
            json!(["mcp.server.remote"]),
        ),
        &[],
    );
    assert!(PluginManager::read_manifest(&loopback).is_ok());
}

#[test]
fn services_and_bus_declarations_are_checked() {
    let dir = tempdir().unwrap();
    let service = dir.path().join("service");
    write_plugin(
        &service,
        capability_manifest(json!({ "services": [{ "id": "watcher" }] }), json!([])),
        &[],
    );
    assert!(read_manifest_err(&service).contains("background.service permission"));

    let topic = dir.path().join("topic");
    write_plugin(
        &topic,
        capability_manifest(
            json!({ "bus": { "publish": ["notes.*"] } }),
            json!(["bus.publish"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&topic).contains("not a valid topic"));

    let pattern = dir.path().join("pattern");
    write_plugin(
        &pattern,
        capability_manifest(
            json!({ "bus": { "subscribe": ["notes.**.x"] } }),
            json!(["bus.subscribe"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&pattern).contains("not valid"));
}

/// A scope is a user decision about reach, so it has to survive the two
/// things that rewrite a plugin record: a restart and a reinstall.
#[test]
fn a_project_scope_survives_a_reload_and_a_reinstall() {
    // ASTERDESK_DATA_DIR is process-wide; hold the same lock the market
    // tests use so two tests cannot point it at each other's directory.
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    unsafe {
        std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
    }

    let source = dir.path().join("src");
    write_plugin(
        &source,
        json!({
            "schemaVersion": 1,
            "id": "demo.scoped",
            "name": "Scoped",
            "version": "0.1.0",
            "main": "main.js",
        }),
        &[],
    );

    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let installed = mgr
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    // Anything installed before scopes existed reads as global, so that is
    // also what a fresh install has to be.
    assert_eq!(installed.plugin.scope.mode, ActivationMode::Global);

    let scoped = mgr
        .set_scope(
            "demo.scoped",
            ActivationScope {
                mode: ActivationMode::Projects,
                projects: vec!["/work/api".into()],
            },
        )
        .unwrap()
        .expect("plugin missing");
    assert_eq!(scoped.scope.projects, vec!["/work/api".to_string()]);

    // Off is a separate switch: it must not consume the project list.
    let disabled = mgr.set_enabled("demo.scoped", false).unwrap().unwrap();
    assert!(!disabled.enabled);
    assert_eq!(disabled.scope.projects, vec!["/work/api".to_string()]);

    let reloaded = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let after = reloaded.get("demo.scoped").expect("plugin missing");
    assert_eq!(after.scope.mode, ActivationMode::Projects);
    assert_eq!(after.scope.projects, vec!["/work/api".to_string()]);

    // Reinstalling over the top is an update, not a reset: widening a
    // project-scoped plugin back to everywhere would hand it reach the user
    // never granted.
    let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);
    let again = mgr
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                enable: true,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(again.plugin.scope.mode, ActivationMode::Projects);
    assert_eq!(again.plugin.scope.projects, vec!["/work/api".to_string()]);

    unsafe {
        std::env::remove_var("ASTERDESK_DATA_DIR");
    }
}

/// Build a manager whose catalog is already on disk.
///
/// `PluginManager::new` falls back to `built_in_catalog` when no catalog
/// exists, and that helper reads the process-wide `ASTERDESK_DATA_DIR` and
/// materializes packages under it. A test that triggers the fallback
/// therefore writes into whichever directory another test happens to have
/// set, which is how this suite becomes order-dependent. Pre-writing the
/// catalog keeps these tests off that path entirely.
fn offline_manager(dir: &Path) -> PluginManager {
    let catalog_path = dir.join("plugins/market/catalog.json");
    fs::create_dir_all(catalog_path.parent().unwrap()).unwrap();
    fs::write(
        &catalog_path,
        serde_json::to_string(&json!({
            "schemaVersion": 2,
            "providerId": "official",
            "plugins": [],
        }))
        .unwrap(),
    )
    .unwrap();
    PluginManager::new(dir, MarketChannel::Official, None)
}

/// Build a catalog v2 entry with one live and one withdrawn version.
fn v2_entry() -> MarketCatalogEntry {
    MarketCatalogEntry {
        id: "acme.todo".into(),
        name: "Todo".into(),
        description: "Publisher-owned plugin".into(),
        author: "acme".into(),
        publisher_id: Some("acme".into()),
        trust: Some("verified".into()),
        repository: Some("https://github.com/acme/pi-plugin-todo".into()),
        versions: vec![
            MarketVersion {
                version: "1.0.0".into(),
                published_at: "2026-08-01T00:00:00Z".into(),
                shasum: "a".repeat(64),
                url: "acme.todo@1.0.0/acme.todo-1.0.0.piplug".into(),
                size_bytes: 2048,
                permissions: vec!["ui.panel".into()],
                ..Default::default()
            },
            MarketVersion {
                version: "1.1.0".into(),
                published_at: "2026-08-10T00:00:00Z".into(),
                shasum: "b".repeat(64),
                url: "acme.todo@1.1.0/acme.todo-1.1.0.piplug".into(),
                size_bytes: 2048,
                permissions: vec!["ui.panel".into()],
                yanked: true,
                yanked_reason: Some("leaked a token in the bundle".into()),
                ..Default::default()
            },
        ],
        ..Default::default()
    }
}

fn v2_catalog(entry: MarketCatalogEntry) -> MarketCatalogFile {
    MarketCatalogFile {
        schema_version: 2,
        provider_id: "official".into(),
        artifact_base_url: Some(
            "https://github.com/sssyq223/pi-plugin-center/releases/download".into(),
        ),
        plugins: vec![entry],
        ..Default::default()
    }
}

#[test]
fn package_downloads_are_restricted_to_distribution_hosts() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    // GitHub release entry point and the storage hosts it redirects to.
    for url in [
            "https://github.com/sssyq223/pi-plugin-center/releases/download/acme.todo@1.0.0/acme.todo-1.0.0.piplug",
            "https://objects.githubusercontent.com/github-production-release-asset/1",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1",
            "https://codeload.github.com/acme/pi-plugin-todo/zip/refs/tags/v1.0.0",
            "https://cnb.cool/aixk/pi-plugin-center/-/releases/download/x.piplug",
        ] {
            package_host_allowed(url, catalog).unwrap_or_else(|e| panic!("{url}: {e}"));
        }

    // A publisher-supplied URL cannot send the request anywhere else, and a
    // near-miss domain must not satisfy the suffix rule.
    for url in [
        "https://evil.test/acme.todo-1.0.0.piplug",
        "https://notgithub.com/x.piplug",
        "https://github.com.evil.test/x.piplug",
        "https://cnb.cool.evil.test/x.piplug",
    ] {
        let err = package_host_allowed(url, catalog).unwrap_err().to_string();
        assert!(err.contains("PLUGIN_MARKET_UNTRUSTED_HOST"), "{url}: {err}");
    }
}

#[test]
fn a_private_catalog_is_trusted_only_for_its_own_host() {
    let catalog = "https://plugins.company.local/catalog.json";
    package_host_allowed("https://plugins.company.local/a.piplug", catalog).unwrap();
    assert!(package_host_allowed("https://other.company.local/a.piplug", catalog).is_err());
}

#[test]
fn package_urls_reject_credentials_and_plain_http() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    let err = package_host_allowed("https://user:pass@github.com/a.piplug", catalog)
        .unwrap_err()
        .to_string();
    assert!(err.contains("must not embed credentials"), "{err}");

    assert!(package_host_allowed("http://github.com/a.piplug", catalog).is_err());
    // A loopback development catalog stays usable.
    package_host_allowed(
        "http://127.0.0.1:8080/a.piplug",
        "http://127.0.0.1:8080/catalog.json",
    )
    .unwrap();
}

#[test]
fn relative_package_urls_resolve_against_the_declared_artifact_base() {
    let catalog = "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/catalog.json";
    // v2: the declared base wins, so a release asset is reachable even
    // though it does not live under the catalog directory.
    assert_eq!(
            PluginManager::resolve_package_url(
                catalog,
                Some("https://github.com/sssyq223/pi-plugin-center/releases/download"),
                "acme.todo@1.0.0/acme.todo-1.0.0.piplug",
            ),
            "https://github.com/sssyq223/pi-plugin-center/releases/download/acme.todo@1.0.0/acme.todo-1.0.0.piplug"
        );
    // v1: no declared base, so the catalog directory still anchors it.
    assert_eq!(
        PluginManager::resolve_package_url(catalog, None, "packages/x.piplug"),
        "https://raw.githubusercontent.com/vastsa/pi-plugin-center/main/packages/x.piplug"
    );
    // An absolute URL is passed through for the host allowlist to judge.
    assert_eq!(
        PluginManager::resolve_package_url(
            catalog,
            Some("https://base.test/"),
            "https://cnb.cool/x.piplug"
        ),
        "https://cnb.cool/x.piplug"
    );
}

/// The backup channels serve `catalog.json` from their tree root and packages
/// from `packages/`, so a relative URL needs no declared base. The official
/// channel does not use this path at all: an install asks the plugin center
/// where the package is.
#[test]
fn backup_channels_each_resolve_their_own_packages() {
    let relative = "packages/acme.todo-1.0.0.piplug";

    let github =
        PluginManager::resolve_package_url(GITHUB_BACKUP_CHANNEL_CATALOG_URL, None, relative);
    assert_eq!(
        github,
        "https://raw.githubusercontent.com/AIUO-Net/asterdesk-plugins/main/packages/acme.todo-1.0.0.piplug"
    );

    let mirror = PluginManager::resolve_package_url(MIRROR_MARKET_CATALOG_URL, None, relative);
    assert_eq!(
        mirror,
        "https://cnb.cool/aixk/asterdesk-plugins/-/git/raw/main/packages/acme.todo-1.0.0.piplug"
    );

    // Neither resolution leaves the source the user picked, and both hosts
    // are ones the download boundary already accepts.
    package_host_allowed(&github, GITHUB_BACKUP_CHANNEL_CATALOG_URL).unwrap();
    package_host_allowed(&mirror, MIRROR_MARKET_CATALOG_URL).unwrap();
    assert!(github.starts_with("https://raw.githubusercontent.com/AIUO-Net/"));
    assert!(mirror.starts_with("https://cnb.cool/"));
}

#[test]
fn a_yanked_version_is_never_offered_or_installed() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let entry = v2_entry();

        // 1.1.0 is newer but withdrawn, so the offered version is 1.0.0.
        assert_eq!(
            latest_market_version(&entry.versions)
                .expect("live version")
                .version,
            "1.0.0"
        );
        let summary = mgr.to_market_summary(&entry);
        assert_eq!(summary.latest_version, "1.0.0");

        // An explicit pick of the withdrawn version is refused with its reason.
        let catalog = v2_catalog(entry);
        let err = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", Some("1.1.0"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_MARKET_YANKED"), "{err}");
        assert!(err.contains("leaked a token"), "{err}");

        // The live version still resolves, carrying its source pin.
        let info = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", None)
            .unwrap();
        assert_eq!(info.version, "1.0.0");
        assert_eq!(info.publisher_id.as_deref(), Some("acme"));
    });
}

#[test]
fn a_version_requiring_a_newer_host_is_not_installable() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let mut entry = v2_entry();
        entry.versions.retain(|v| !v.yanked);
        entry.versions[0].min_asterdesk = Some("999.0.0".into());

        assert!(!mgr.to_market_summary(&entry).installable);
        let catalog = v2_catalog(entry.clone());
        let err = mgr
            .market_download_info_from_catalog(&catalog, "acme.todo", None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("PLUGIN_HOST_TOO_OLD"), "{err}");

        // A range expression is not a version bound this host can evaluate,
        // and an unreadable bound must not make a plugin uninstallable.
        entry.versions[0].min_asterdesk = Some(">=0.2.0".into());
        assert!(mgr.to_market_summary(&entry).installable);
    });
}

#[test]
fn a_package_url_off_the_allowlist_is_not_offered_for_install() {
    with_local_market(|| {
        let dir = tempdir().unwrap();
        let mgr = offline_manager(dir.path());
        let mut entry = v2_entry();
        entry.versions.retain(|v| !v.yanked);
        entry.versions[0].url = "https://evil.test/acme.todo-1.0.0.piplug".into();
        assert!(!mgr.to_market_summary(&entry).installable);
    });
}

#[test]
fn verified_trust_is_honoured_only_from_the_official_source() {
    let _guard = lock_market_env();
    let dir = tempdir().unwrap();

    // A catalog already on disk keeps manager construction offline. It is
    // written literally rather than from `built_in_catalog`, which reads
    // the process-wide ASTERDESK_DATA_DIR: borrowing another test's data
    // directory is exactly the kind of shared state that makes a suite
    // flaky.
    // Safety: test-only process env mutation, serialized by the market lock.
    unsafe {
        std::env::set_var("ASTERDESK_PLUGIN_MARKET_URL", OFFICIAL_CHANNEL_CATALOG_URL);
    }
    let official = offline_manager(dir.path());
    assert_eq!(official.resolve_trust(&v2_entry()), "verified");

    // The same claim from a source the user pointed at themselves cannot
    // promote itself past community.
    unsafe {
        std::env::set_var(
            "ASTERDESK_PLUGIN_MARKET_URL",
            "https://plugins.company.local/catalog.json",
        );
    }
    let custom = offline_manager(dir.path());
    assert_eq!(custom.resolve_trust(&v2_entry()), "community");

    // An unrecognised tier is not trusted, and a v1 entry keeps its meaning.
    let mut odd = v2_entry();
    odd.trust = Some("platinum".into());
    assert_eq!(custom.resolve_trust(&odd), "unknown");
    let mut v1 = v2_entry();
    v1.trust = None;
    v1.verified = false;
    assert_eq!(custom.resolve_trust(&v1), "community");

    unsafe {
        std::env::remove_var("ASTERDESK_PLUGIN_MARKET_URL");
    }
}

#[test]
fn global_shortcuts_require_permission_and_a_declared_command() {
    let dir = tempdir().unwrap();
    let commands = || json!([{ "id": "voice.pushToTalk", "title": "Push to talk" }]);

    // Accepted, and the contribution survives parsing.
    let ok = dir.path().join("ok");
    write_plugin(
        &ok,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{
                    "id": "voice.pushToTalk",
                    "command": "voice.pushToTalk",
                    "default": "Alt+Space"
                }]
            }),
            json!(["keyboard.globalShortcut"]),
        ),
        &[],
    );
    let manifest = PluginManager::read_manifest(&ok).unwrap();
    let contributes = manifest.contributes.as_ref().expect("contributes parsed");
    assert_eq!(
        contributes["globalShortcuts"],
        json!([{
            "id": "voice.pushToTalk",
            "command": "voice.pushToTalk",
            "default": "Alt+Space"
        }])
    );

    // A shortcut declared without the permission would register silently.
    let no_perm = dir.path().join("no-perm");
    write_plugin(
        &no_perm,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice.pushToTalk", "command": "voice.pushToTalk" }]
            }),
            json!([]),
        ),
        &[],
    );
    assert!(read_manifest_err(&no_perm)
        .contains("global shortcuts require the keyboard.globalShortcut permission"));

    // A shortcut may only reach a command this plugin declares.
    let undeclared = dir.path().join("undeclared");
    write_plugin(
        &undeclared,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice.pushToTalk", "command": "voice.other" }]
            }),
            json!(["keyboard.globalShortcut"]),
        ),
        &[],
    );
    assert!(read_manifest_err(&undeclared).contains("references an undeclared command"));
}

#[test]
fn global_shortcut_entries_are_validated() {
    let dir = tempdir().unwrap();
    let commands = || json!([{ "id": "voice.pushToTalk", "title": "Push to talk" }]);
    let grant = || json!(["keyboard.globalShortcut"]);

    let duplicate = dir.path().join("duplicate");
    write_plugin(
        &duplicate,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [
                    { "id": "voice.pushToTalk", "command": "voice.pushToTalk" },
                    { "id": "voice.pushToTalk", "command": "voice.pushToTalk" }
                ]
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&duplicate).contains("duplicate global shortcut id voice.pushToTalk"));

    let bad_id = dir.path().join("bad-id");
    write_plugin(
        &bad_id,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": [{ "id": "voice push", "command": "voice.pushToTalk" }]
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&bad_id).contains("global shortcut id is missing or invalid"));

    let bad_default = dir.path().join("bad-default");
    for (name, default) in [("text", json!("Ctrl+")), ("number", json!(42))] {
        let root = bad_default.join(name);
        write_plugin(
            &root,
            capability_manifest(
                json!({
                    "commands": commands(),
                    "globalShortcuts": [{
                        "id": "voice.pushToTalk",
                        "command": "voice.pushToTalk",
                        "default": default
                    }]
                }),
                grant(),
            ),
            &[],
        );
        assert!(read_manifest_err(&root)
            .contains("global shortcut voice.pushToTalk has an invalid default"));
    }

    let too_many = dir.path().join("too-many");
    write_plugin(
        &too_many,
        capability_manifest(
            json!({
                "commands": commands(),
                "globalShortcuts": (0..9)
                    .map(|index| json!({ "id": format!("voice.slot{index}"), "command": "voice.pushToTalk" }))
                    .collect::<Vec<_>>()
            }),
            grant(),
        ),
        &[],
    );
    assert!(read_manifest_err(&too_many)
        .contains("contributes.globalShortcuts allows at most 8 entries"));

    let not_an_object = dir.path().join("not-an-object");
    write_plugin(
        &not_an_object,
        capability_manifest(json!({ "globalShortcuts": ["voice.pushToTalk"] }), grant()),
        &[],
    );
    assert!(read_manifest_err(&not_an_object)
        .contains("contributes.globalShortcuts entry must be an object"));
}

#[test]
fn plugin_rows_read_the_i18n_block_for_the_active_locale() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.todo",
            "name": "小清新待办",
            "version": "0.1.0",
            "description": "作者原话",
            "main": "main.js",
            "i18n": {
                "en": { "name": "Todo List", "description": "A calm todo list" },
                "zh-CN": { "name": "小清新待办", "description": "轻盈的待办清单" }
            }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("en");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "Todo List");
    assert_eq!(row.description.as_deref(), Some("A calm todo list"));

    // Every reader resolves the same way: `list()` and `get()` are what the
    // Extensions page and the plugin launcher actually draw.
    mgr.set_locale("zh-CN");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "小清新待办");
    let listed = mgr
        .list()
        .into_iter()
        .find(|candidate| candidate.id == "acme.todo")
        .expect("row missing from the list");
    assert_eq!(listed.description.as_deref(), Some("轻盈的待办清单"));

    // `zh-Hans` is Simplified Chinese. `zh-TW` is not part of the plugin
    // contract, so it reads English rather than half a translation (ADR 0182).
    mgr.set_locale("zh-Hans");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "小清新待办");
    mgr.set_locale("zh-TW");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "Todo List");
    mgr.set_locale("de");
    assert_eq!(mgr.get("acme.todo").unwrap().name, "Todo List");
}

#[test]
fn a_partial_translation_falls_back_per_field() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.partial",
            "name": "Author name",
            "version": "0.1.0",
            "description": "Author description",
            "main": "main.js",
            "i18n": { "en": { "name": "English name", "description": "   " } }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("en");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "English name");
    // A blank translation must not blank out a usable author description.
    assert_eq!(row.description.as_deref(), Some("Author description"));

    // A locale with no entry at all falls back to English, not to nothing.
    mgr.set_locale("fr");
    assert_eq!(mgr.get("acme.partial").unwrap().name, "English name");
}

#[test]
fn a_plugin_without_an_i18n_block_keeps_the_authors_strings() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.plain",
            "name": "Plain",
            "version": "0.1.0",
            "description": "Plain description",
            "main": "main.js"
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("zh-CN");
    let row = mgr.load_dev(root.to_str().unwrap()).unwrap();
    assert_eq!(row.name, "Plain");
    assert_eq!(row.description.as_deref(), Some("Plain description"));
}

#[test]
fn the_registry_never_persists_the_i18n_block() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    write_plugin(
        &root,
        json!({
            "schemaVersion": 1,
            "id": "acme.stored",
            "name": "Stored",
            "version": "0.1.0",
            "main": "main.js",
            "i18n": { "en": { "name": "Stored" }, "zh-CN": { "name": "已存" } }
        }),
        &[],
    );
    let mut mgr = offline_manager(dir.path());
    mgr.set_locale("zh-CN");
    mgr.load_dev(root.to_str().unwrap()).unwrap();

    // The registry keeps the author's own language; only reads are localized,
    // so switching language never rewrites persisted rows.
    let raw = fs::read_to_string(mgr.registry_path()).unwrap();
    assert!(!raw.contains("\"i18n\""), "registry persisted i18n: {raw}");
    assert!(raw.contains("Stored"));

    // A restart re-reads each manifest, so rows are localized again without
    // the registry having carried anything.
    let mut reloaded = PluginManager::new(dir.path(), MarketChannel::Official, None);
    reloaded.set_locale("zh-CN");
    assert_eq!(reloaded.get("acme.stored").unwrap().name, "已存");
}

#[test]
fn market_cards_and_details_read_the_catalog_i18n_block() {
    let _env = lock_market_env();
    let dir = tempdir().unwrap();
    let mut mgr = offline_manager(dir.path());
    let mut entry = v2_entry();
    entry.safety_notes = Some("Reads nothing else".into());
    entry.i18n = Some(
        [
            (
                "en".to_string(),
                PluginDisplayI18n {
                    name: Some("Todo".into()),
                    description: Some("Publisher-owned plugin".into()),
                    safety_notes: Some("Reads nothing else".into()),
                },
            ),
            (
                "zh-CN".to_string(),
                PluginDisplayI18n {
                    name: Some("待办".into()),
                    description: Some("发布者自有的插件".into()),
                    safety_notes: Some("不读取其他内容".into()),
                },
            ),
        ]
        .into_iter()
        .collect(),
    );
    fs::write(
        mgr.catalog_path(),
        serde_json::to_string(&v2_catalog(entry)).unwrap(),
    )
    .unwrap();

    mgr.set_locale("zh-CN");
    let card = mgr.market_search(None, None).unwrap().remove(0);
    assert_eq!(card.name, "待办");
    assert_eq!(card.description, "发布者自有的插件");
    assert_eq!(
        mgr.market_get("acme.todo").unwrap().safety_notes.as_deref(),
        Some("不读取其他内容")
    );
    // Search matches either language: the card is drawn in one of them, and a
    // user typing the other must still find it.
    assert_eq!(
        mgr.market_search(Some("Publisher-owned"), None)
            .unwrap()
            .len(),
        1
    );

    mgr.set_locale("en");
    let card = mgr.market_search(None, None).unwrap().remove(0);
    assert_eq!(card.name, "Todo");
    assert_eq!(card.description, "Publisher-owned plugin");
    assert_eq!(
        mgr.market_get("acme.todo").unwrap().safety_notes.as_deref(),
        Some("Reads nothing else")
    );
}

/// An install reports the phases it passes through, and a user who cancels
/// stops it before anything is written.
#[test]
fn an_install_reports_progress_and_honours_a_cancel() {
    #[derive(Default)]
    struct InstallLog {
        phases: Vec<&'static str>,
        bytes: Vec<(u64, u64)>,
        errors: Vec<String>,
    }

    impl InstallObserver for InstallLog {
        fn progress(&mut self, event: InstallProgress) {
            self.phases.push(event.phase.as_str());
            if event.received_bytes > 0 {
                self.bytes.push((event.received_bytes, event.total_bytes));
            }
            if let Some(error) = event.error {
                self.errors.push(error);
            }
        }
    }

    struct CancelAfterFirstReport {
        seen: usize,
    }

    impl InstallObserver for CancelAfterFirstReport {
        fn progress(&mut self, _event: InstallProgress) {
            self.seen += 1;
        }

        fn cancelled(&self) -> bool {
            self.seen > 0
        }
    }

    with_local_market(|| {
        let dir = tempdir().unwrap();
        unsafe {
            std::env::set_var("ASTERDESK_DATA_DIR", dir.path());
        }
        let mut mgr = PluginManager::new(dir.path(), MarketChannel::Official, None);

        let mut log = InstallLog::default();
        let installed = mgr
            .install_from_market_observed("demo.workspace-notes", None, true, false, None, &mut log)
            .expect("the fixture package installs");
        assert_eq!(installed.plugin.id, "demo.workspace-notes");
        // The fixture catalog serves a local package, so resolution is skipped
        // and the phases are the ones a download has: bytes, verify, install.
        for phase in ["download", "verify", "install"] {
            assert!(
                log.phases.contains(&phase),
                "{phase} missing from {:?}",
                log.phases
            );
        }
        assert!(
            log.bytes
                .iter()
                .any(|(received, total)| *received > 0 && *total >= *received),
            "bytes were reported against the announced size: {:?}",
            log.bytes
        );
        assert!(log.errors.is_empty(), "{:?}", log.errors);

        // A cancel that arrives while the bytes arrive stops the install before
        // it is verified, written or registered.
        let mut cancelling = CancelAfterFirstReport { seen: 0 };
        let error = mgr
            .install_from_market_observed("demo.hello", None, true, false, None, &mut cancelling)
            .unwrap_err()
            .to_string();
        assert!(error.contains("PLUGIN_CANCELLED"), "{error}");
    });
}

#[test]
fn plugin_ui_meta_parses_the_floating_widget_placement() {
    let widget: PluginUiMeta = serde_json::from_value(json!({
        "panel": "renderer/index.html",
        "width": 200,
        "height": 200,
        "shape": "widget",
        "alwaysOnTop": true,
        "resizable": false
    }))
    .unwrap();
    assert_eq!(widget.shape.as_deref(), Some("widget"));
    assert_eq!(widget.always_on_top, Some(true));
    assert_eq!(widget.resizable, Some(false));

    // A manifest that never heard of widgets keeps deserializing untouched, and
    // the camelCase keys stay the wire contract.
    let panel: PluginUiMeta =
        serde_json::from_value(json!({ "panel": "renderer/index.html" })).unwrap();
    assert!(panel.shape.is_none());
    assert!(panel.always_on_top.is_none());
    assert!(panel.resizable.is_none());
}

#[test]
fn plugin_custom_settings_view_validation_and_wire_metadata() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("settings");
    let mut manifest = json!({
        "schemaVersion": 1, "id": "demo.settings", "name": "Settings",
        "version": "1.0.0", "main": "main.js", "permissions": ["ui.view"],
        "ui": { "settingsView": "settings" },
        "contributes": { "views": [{ "id": "settings", "title": "Settings", "entry": "settings.html" }] }
    });
    write_plugin(
        &root,
        manifest.clone(),
        &[("settings.html", "<html></html>")],
    );
    let admitted = PluginManager::read_manifest(&root).unwrap();
    assert_eq!(
        serde_json::to_value(admitted.ui).unwrap()["settingsView"],
        "settings"
    );
    manifest["ui"]["settingsView"] = json!("missing");
    write_plugin(
        &root,
        manifest.clone(),
        &[("settings.html", "<html></html>")],
    );
    assert!(read_manifest_err(&root).contains("must reference a contributed view"));
    manifest["ui"]["settingsView"] = json!("settings");
    manifest["permissions"] = json!([]);
    write_plugin(
        &root,
        manifest.clone(),
        &[("settings.html", "<html></html>")],
    );
    assert!(PluginManager::read_manifest(&root).is_err());
    manifest["permissions"] = json!(["ui.view"]);
    manifest["ui"] = json!({});
    write_plugin(&root, manifest, &[("settings.html", "<html></html>")]);
    let legacy = PluginManager::read_manifest(&root).unwrap();
    assert!(serde_json::to_value(legacy.ui)
        .unwrap()
        .get("settingsView")
        .is_none());
}
