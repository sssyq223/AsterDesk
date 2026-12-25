use super::*;

fn check(entries: Value) -> Result<()> {
    let manifest = serde_json::from_value(capability_manifest(
        json!({"composerTransforms": entries}),
        json!(["composer.transform"]),
    ))?;
    validate_contributions(Path::new("."), &manifest)
}

#[test]
fn install_requires_permission_and_exposes_the_capability() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("plugin");
    let contributes = json!({"composerTransforms": [{
        "id": "Rewrite_1-a", "title": {"en": "Rewrite", "zh-CN": "\u{6539}\u{5199}"}, "undoTitle": "Undo"
    }]});
    let write = |entries: Value, permissions: Value| {
        write_plugin(&root, capability_manifest(entries, permissions), &[]);
    };
    write(json!({"composerTransforms": []}), json!([]));
    assert!(derive_capabilities(&PluginManager::read_manifest(&root).unwrap()).is_empty());
    write(contributes.clone(), json!(["composer.suggest"]));
    assert!(read_manifest_err(&root).contains("composer.transform permission"));
    write(contributes.clone(), json!(["composer.transform"]));
    let installed = offline_manager(dir.path())
        .install_from_path(
            root.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(installed.plugin.capabilities, ["composerTransform"]);
    let loaded = offline_manager(dir.path())
        .manifest_for("demo.caps")
        .unwrap()
        .unwrap();
    assert_eq!(loaded.contributes, Some(contributes));
}

#[test]
fn bounds_declaration_count_ids_and_label_bytes() {
    let mut entries: Vec<_> = (0..32)
        .map(|i| {
            json!({
                "id": format!("a{i:-<63}"), "title": "x".repeat(128),
                "undoTitle": {"en": "Undo", "zh-CN": "\u{e9}".repeat(64)}
            })
        })
        .collect();
    check(json!(entries)).unwrap();
    entries.push(json!({"id": "another", "title": "T"}));
    assert!(check(json!(entries)).is_err());
    let entry = json!({"id":"a", "title":"T"});
    for value in [
        Value::Null,
        json!({}),
        json!([null]),
        json!([[]]),
        json!([{}]),
        json!([{"id":"a"}]),
        json!([entry, entry]),
        json!([{"id":"a", "title":"T", "command":"run"}]),
    ] {
        assert!(check(value).is_err());
    }
    for id in [
        json!(1),
        json!(""),
        json!("1bad"),
        json!("a.b"),
        json!("\u{e9}"),
        json!("a".repeat(65)),
    ] {
        assert!(check(json!([{"id": id, "title": "T"}])).is_err());
    }
}

#[test]
fn rejects_invalid_plain_and_localized_labels() {
    for value in [
        Value::Null,
        json!(1),
        json!([]),
        json!(" "),
        json!("a\n"),
        json!("x".repeat(129)),
        json!("\u{e9}".repeat(65)),
        json!({"en":"A"}),
        json!({"en":" ", "zh-CN":"B"}),
        json!({"en":"A", "zh-CN":"\u{e9}".repeat(65)}),
        json!({"en":"A", "zh-CN":"B", "fr":"C"}),
    ] {
        assert!(check(json!([{"id":"a", "title":value}])).is_err());
        assert!(check(json!([{"id":"a", "title":"T", "undoTitle":value}])).is_err());
    }
}
