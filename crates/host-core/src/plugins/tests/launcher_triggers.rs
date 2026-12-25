use super::*;

#[test]
fn launcher_triggers_preserve_metadata_and_require_panel_permission_only_when_used() {
    let dir = tempdir().unwrap();
    let triggers = json!([
        { "id": "calc", "pattern": r"^[0-9+\-*/(). ]+$", "title": {"en":"Calc","zh-CN":"Calc"} },
        { "id": "km", "pattern": r"^\d+\s*km$", "flags": "iu", "title": "Kilometres" },
        { "id": "pair", "pattern": r"(?:ab)+[()|]+\+" }
    ]);
    let root = dir.path();
    let manifest = |entries, permissions| {
        capability_manifest(json!({ "launcherTriggers": entries }), permissions)
    };
    write_plugin(root, manifest(json!([]), json!([])), &[]);
    PluginManager::read_manifest(root).unwrap();
    write_plugin(root, manifest(triggers.clone(), json!([])), &[]);
    assert!(read_manifest_err(root).contains("ui.panel permission"));
    write_plugin(root, manifest(triggers.clone(), json!(["ui.panel"])), &[]);
    let parsed = PluginManager::read_manifest(root).unwrap();
    assert_eq!(parsed.contributes.unwrap()["launcherTriggers"], triggers);
}

#[test]
fn launcher_triggers_validate_declarations_at_manifest_load() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let write = |entries: Value| {
        write_plugin(
            root,
            capability_manifest(json!({ "launcherTriggers": entries }), json!(["ui.panel"])),
            &[],
        );
    };
    let entries = (0..9)
        .map(|i| json!({"id":format!("t{i}"), "pattern":"a".repeat(200), "flags":"ismu", "title":"x".repeat(120)}))
        .collect::<Vec<_>>();
    write(json!(&entries[..8]));
    PluginManager::read_manifest(root).unwrap();
    for invalid in [
        json!(entries),
        json!(null),
        json!([1]),
        json!([entries[0], entries[0]]),
    ] {
        write(invalid);
        assert!(read_manifest_err(root).contains("launcher"));
    }
    for invalid in [
        json!({"id":"a.b"}),
        json!({"id":"1bad"}),
        json!({"id":"x".repeat(65)}),
        json!({"flags":"g"}),
        json!({"flags":"ii"}),
        json!({"flags":false}),
        json!({"title":" "}),
        json!({"title":{"en":"only"}}),
        json!({"title":"a".repeat(121)}),
        json!({"title":{"en":"ok","zh-CN":" "}}),
        json!({"pattern":"a".repeat(201)}),
        json!({"pattern":null}),
    ] {
        let mut entry = json!({"id":"calc", "pattern":"a"});
        entry
            .as_object_mut()
            .unwrap()
            .extend(invalid.as_object().unwrap().clone());
        write(json!([entry]));
        assert!(read_manifest_err(root).contains("launcher trigger"));
    }
    for pattern in [
        " ",
        "(a+)+",
        "((a+))+",
        "(.*)*",
        "(?:a|aa){1,2}",
        "(a?)+",
        "(a{2})?",
        "[",
        "(a",
        "a)",
        "a\\",
    ] {
        write(json!([{"id":"calc", "pattern":pattern}]));
        assert!(read_manifest_err(root).contains("pattern"), "{pattern}");
    }
}
