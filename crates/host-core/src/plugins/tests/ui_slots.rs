use super::*;

fn slot() -> Value {
    json!({"id":"status", "slot":"userAction", "position":"left", "title":"Status"})
}

fn patched(fields: Value) -> Value {
    let mut value = slot();
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    value
}

#[test]
fn controls_survive_install_and_reload_without_permissions() {
    let dir = tempdir().unwrap();
    let source = dir.path().join("src");
    let title = json!({"en":"Open", "zh-CN":"Open"});
    let items = vec![json!({"title":title, "command":"open"}); 12];
    let contributes = json!({
        "commands":[{"id":"open", "title":"Open"}],
        "uiSlots":[
            patched(json!({"order":-1000, "title":"\u{e9}".repeat(64)})),
            patched(json!({"id":"Go_1-a", "slot":"assistantAction", "position":"right",
                "order":1000, "title":title, "command":"open"})),
            patched(json!({"id":"menu", "slot":"composerControl", "items":items})),
            patched(json!({"id":"badge", "tone":"success"}))
        ]
    });
    write_plugin(
        &source,
        capability_manifest(contributes.clone(), json!([])),
        &[],
    );
    let installed = offline_manager(dir.path())
        .install_from_path(
            source.to_str().unwrap(),
            InstallOptions {
                source: "installed".into(),
                ..Default::default()
            },
        )
        .unwrap();
    assert!(installed.plugin.permissions.is_empty());
    assert_eq!(installed.plugin.capabilities, ["commands"]);
    let manager = offline_manager(dir.path());
    let loaded = manager.manifest_for("demo.caps").unwrap().unwrap();
    assert_eq!(loaded.contributes, Some(contributes));
    assert!(loaded.permissions.is_empty());
}

fn check(contributes: Value) -> Result<()> {
    let manifest = serde_json::from_value(capability_manifest(contributes, json!([])))?;
    validate_contributions(Path::new("."), &manifest)
}

#[test]
fn slot_count_and_malformed_entries() {
    check(json!({})).unwrap();
    check(json!({"uiSlots":[]})).unwrap();
    let mut slots: Vec<_> = (0..32)
        .map(|i| patched(json!({"id":format!("a{i:-<63}")})))
        .collect();
    check(json!({"uiSlots":slots})).unwrap();
    slots.push(slot());
    for value in [
        Value::Null,
        json!({}),
        json!("bad"),
        json!([null]),
        json!([1]),
        json!([[]]),
        json!([{}]),
        json!([slot(), slot()]),
        json!(slots),
    ] {
        let err = check(json!({"uiSlots":value})).unwrap_err();
        assert!(err.to_string().contains("contributes.uiSlots"), "{err}");
    }
}

#[test]
fn slot_shape_labels_and_control_kinds_are_strict() {
    let item = json!({"command":"open", "title":"Open"});
    for fields in [
        json!({"id":"1a"}),
        json!({"id":"a.b"}),
        json!({"id":"a".repeat(65)}),
        json!({"slot":"toolCard"}),
        json!({"position":"top"}),
        json!({"html":"<b>"}),
        json!({"title":" "}),
        json!({"title":"x\n"}),
        json!({"title":"x\x7f"}),
        json!({"title":"\u{e9}".repeat(65)}),
        json!({"title":{"en":"X"}}),
        json!({"title":{"en":"X", "zh-CN":"X", "fr":"X"}}),
        json!({"title":{"en":"", "zh-CN":"X"}}),
        json!({"order":-1001}),
        json!({"order":1001}),
        json!({"order":0.5}),
        json!({"order":null}),
        json!({"tone":"info"}),
        json!({"command":"open", "items":[item]}),
        json!({"command":"open", "tone":"error"}),
        json!({"items":[item], "tone":"neutral"}),
        json!({"command":null}),
        json!({"items":{}}),
        json!({"items":[]}),
        json!({"items":vec![item; 13]}),
        json!({"items":[null]}),
        json!({"items":[{"title":"X", "command":"open", "html":""}]}),
        json!({"items":[{"title":" ", "command":"open"}]}),
    ] {
        let err = check(json!({
            "uiSlots":[patched(fields)], "commands":[{"id":"open", "title":"Open"}]
        }))
        .unwrap_err();
        assert!(err.to_string().contains("contributes.uiSlots"), "{err}");
    }
}

#[test]
fn buttons_and_menu_items_require_owned_commands() {
    for command in ["missing", "builtin.open", "extension:open"] {
        let declared = if command == "missing" {
            "open"
        } else {
            command
        };
        for fields in [
            json!({"command":command}),
            json!({"items":[{"command":command, "title":"X"}]}),
        ] {
            assert!(check(json!({
                "uiSlots":[patched(fields)], "commands":[{"id":declared, "title":"Open"}]
            }))
            .is_err());
        }
    }
    for commands in [json!(null), json!({}), json!([null]), json!([{"id":1}])] {
        assert!(check(json!({
            "uiSlots":[patched(json!({"command":"open"}))], "commands":commands
        }))
        .is_err());
    }
}
