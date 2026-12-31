use super::*;
use crate::{
    activation::{ActivationMode, ActivationScope},
    plugins::MarketChannel,
};
use serde_json::json;
use std::fs;

mod approval;
mod resources;

fn publish(path: &Path, latest: &str, keep_old: bool) -> Result<()> {
    fs::create_dir_all(path)?;
    fs::write(path.join("main.js"), "module.exports = {};")?;
    fs::write(
        path.join("expert.mjs"),
        "throw new Error('must not execute');",
    )?;
    let mut versions = json!({"v2":{"entry":"expert.mjs"}});
    if keep_old {
        versions["v1"] = json!({"entry":"expert.mjs"});
    }
    let manifest = json!({"schemaVersion":1,"name":"Review","version":"1.0.0","id":"demo.review","main":"main.js","permissions":["agent.expert"],"contributes":{"experts":[{"id":"review","label":"Review","description":"Check changes","latest":latest,"versions":versions}]}});
    fs::write(path.join("manifest.json"), serde_json::to_vec(&manifest)?)?;
    Ok(())
}
fn selection(version: &str) -> Binding {
    Binding {
        plugin_id: "demo.review".into(),
        expert_id: "review".into(),
        bound_version: version.into(),
    }
}
fn scope(id: &str) -> state::StateScope<'_> {
    state::StateScope {
        session_id: id,
        plugin_id: "demo.review",
        expert_id: "review",
        bound_version: "v1",
    }
}
fn setup(root: &Path) -> Result<(Database, PluginManager)> {
    let db = Database::open(&root.join("pi.sqlite"))?;
    let mut mgr = PluginManager::new(root, MarketChannel::Official, None);
    let package = root.join("package");
    publish(&package, "v1", true)?;
    mgr.load_dev_with_grants(&package.to_string_lossy(), Some(&[AGENT_EXPERT.into()]))?;
    Ok((db, mgr))
}
#[test]
fn binding_survives_restart_and_reports_upgrade_without_rewriting_history() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mut mgr) = setup(dir.path())?;
    let id = create(
        &db,
        &mgr,
        SessionCreateOptions {
            mode: Some("plan".into()),
            ..Default::default()
        },
        false,
        selection("v1"),
        Creation::Declaration,
    )?
    .id;
    drop(db);
    let db = Database::open(&dir.path().join("pi.sqlite"))?;
    mgr.reload_from_disk()?;
    assert_eq!(
        sessions::get_session_summary(&db, &id)?.unwrap().mode,
        "plan"
    );
    let package = dir.path().join("package");
    publish(&package, "v2", true)?;
    assert_eq!(
        json!(resolve(&db, &mgr, &id)?),
        json!({"status":"exact","binding":selection("v1"),"latestVersion":"v2"})
    );
    publish(&package, "v2", false)?;
    assert_eq!(
        json!(resolve(&db, &mgr, &id)?),
        json!({"status":"upgraded","binding":selection("v1"),"latestVersion":"v2"})
    );
    publish(&package, "v2", true)?;
    assert!(
        matches!(resolve(&db,&mgr,&id)?,Resolution::Exact{binding,..} if binding==selection("v1"))
    );
    fs::remove_file(package.join("expert.mjs"))?;
    assert!(matches!(
        resolve(&db, &mgr, &id)?,
        Resolution::Unavailable {
            reason: "invalid_manifest",
            ..
        }
    ));
    Ok(())
}
#[test]
fn stale_selection_rolls_back_and_scope_and_revocation_are_live() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mut mgr) = setup(dir.path())?;
    let make = |m: &PluginManager, v| {
        create(
            &db,
            m,
            Default::default(),
            true,
            selection(v),
            Creation::Declaration,
        )
    };
    assert!(make(&mgr, "v2")
        .unwrap_err()
        .to_string()
        .contains("EXPERT_VERSION_STALE"));
    let id = make(&mgr, "v1")?.id;
    mgr.set_enabled("demo.review", false)?;
    assert!(make(&mgr, "v1").is_err());
    assert!(matches!(
        resolve(&db, &mgr, &id)?,
        Resolution::Unavailable {
            reason: "plugin_disabled",
            ..
        }
    ));
    mgr.set_enabled("demo.review", true)?;
    mgr.set_scope(
        "demo.review",
        ActivationScope {
            mode: ActivationMode::Projects,
            projects: vec!["/only".into()],
        },
    )?;
    assert!(make(&mgr, "v1").is_err());
    assert!(matches!(
        resolve(&db, &mgr, &id)?,
        Resolution::Unavailable {
            reason: "plugin_disabled",
            ..
        }
    ));
    mgr.set_scope("demo.review", Default::default())?;
    mgr.revoke_permissions("demo.review", vec![AGENT_EXPERT.into()])?;
    assert!(make(&mgr, "v1").is_err());
    assert!(matches!(
        resolve(&db, &mgr, &id)?,
        Resolution::Unavailable {
            reason: "permission_revoked",
            ..
        }
    ));
    assert_eq!(
        db.conn()
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}
#[test]
fn fork_deep_copies_state_and_purge_cascades() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = setup(dir.path())?;
    let id = create(
        &db,
        &mgr,
        Default::default(),
        false,
        selection("v1"),
        Creation::Declaration,
    )?
    .id;
    let source = scope(&id);
    source.set(db.conn(), "key", &json!(1))?;
    source.write_file(db.conn(), "memo", b"abc")?;
    let sessions::ForkSessionResult::Created(child) =
        sessions::fork_session_through(&db, &id, None, None)?
    else {
        panic!("fork expected")
    };
    let target = scope(&child.summary.id);
    assert_eq!(target.get(db.conn(), "key")?, Some(json!(1)));
    assert_eq!(target.read_file(db.conn(), "memo")?, Some(b"abc".to_vec()));
    target.set(db.conn(), "key", &json!(2))?;
    target.delete_file(db.conn(), "memo")?;
    assert_eq!(source.get(db.conn(), "key")?, Some(json!(1)));
    assert_eq!(source.read_file(db.conn(), "memo")?, Some(b"abc".to_vec()));
    assert!(sessions::delete_session(&db, &id)?);
    assert_eq!(target.get(db.conn(), "key")?, Some(json!(2)));
    assert!(sessions::delete_session(&db, &child.summary.id)?);
    let residual:i64=db.conn().query_row("SELECT (SELECT count(*) FROM session_experts)+(SELECT count(*) FROM session_expert_kv)+(SELECT count(*) FROM session_expert_files)",[],|r|r.get(0))?;
    assert_eq!(residual, 0);
    Ok(())
}

fn version(root: &Path, spec: Value) -> Result<()> {
    let path = root.join("package/manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path)?)?;
    manifest["contributes"]["experts"][0]["versions"]["v1"] = spec;
    fs::write(path, serde_json::to_vec(&manifest)?)?;
    Ok(())
}

#[test]
fn unsupported_capabilities_fail_closed_and_atomic() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = setup(dir.path())?;
    let make = || {
        create(
            &db,
            &mgr,
            SessionCreateOptions {
                project_path: Some(dir.path().to_string_lossy().into_owned()),
                ..Default::default()
            },
            true,
            selection("v1"),
            Creation::Prompt,
        )
    };
    for (field, value) in [
        ("baseModes", json!({})),
        ("roles", json!({"unknown":{}})),
        (
            "subagents",
            json!({"local":[{"name":"reader","description":"Read","prompt":"bad\0prompt"}]}),
        ),
        ("checks", json!([])),
        (
            "checks",
            json!([{"id":"x","appliesTo":["delivery","delivery"]}]),
        ),
        (
            "checks",
            json!([{"id":"revision_loop_guard","appliesTo":["delivery"]}]),
        ),
        (
            "checks",
            json!([{"id":"x","appliesTo":["delivery"],"extra":true}]),
        ),
        ("futureCapability", Value::Null),
    ] {
        let mut spec = json!({"entry":"expert.mjs", "prompt":"Review"});
        spec[field] = value;
        version(dir.path(), spec)?;
        assert!(list(&db, &mgr, None)?.is_empty(), "{field}");
        assert!(
            make()
                .unwrap_err()
                .to_string()
                .starts_with("EXPERT_UNAVAILABLE:"),
            "{field}"
        );
    }
    for spec in [
        json!({}),
        json!({"prompt":"Review", "checks":[{"id":"x","appliesTo":["delivery"]}]}),
        json!({"prompt":"Review", "privateTools":[]}),
        json!({"prompt":"Review", "privateTools":[{"name":"foo","description":"Foo"}]}),
        json!({"prompt":"  "}),
        json!({"prompt":"x\0y"}),
        json!({"prompt":"x".repeat(256*1024+1)}),
    ] {
        version(dir.path(), spec)?;
        assert!(list(&db, &mgr, None)?.is_empty());
        assert!(make().is_err());
    }
    assert!(db.list_projects()?.is_empty());
    assert_eq!(
        db.conn()
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get::<_, i64>(0))?,
        0
    );
    version(dir.path(), json!({"prompt":"Review"}))?;
    let id = make()?.id;
    assert_eq!(
        json!(for_turn(&db, &mgr, &id)?),
        json!({"binding":selection("v1"),"label":"Review","prompt":"Review"})
    );
    assert!(state_read(&db, &mgr, &id, &selection("v1"), "k").is_err());
    version(dir.path(), json!({"prompt":"Review","checks":[]}))?;
    assert!(for_turn(&db, &mgr, &id)
        .unwrap_err()
        .to_string()
        .starts_with("EXPERT_UNAVAILABLE:"));
    assert!(matches!(resolve(&db, &mgr, &id)?, Resolution::Exact { .. }));
    sessions::delete_session(&db, &id)?;
    assert!(for_turn(&db, &mgr, &id).is_err());
    Ok(())
}

#[test]
fn entry_admission_returns_only_internal_execution_metadata() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = setup(dir.path())?;
    let root = dir.path().join("package");
    let make = || {
        create(
            &db,
            &mgr,
            Default::default(),
            true,
            selection("v1"),
            Creation::Prompt,
        )
    };
    let choices = list(&db, &mgr, None)?;
    assert_eq!(
        json!(choices),
        json!([{"binding":selection("v1"),"label":"Review","description":"Check changes"}])
    );
    let id = make()?.id;
    assert_eq!(
        json!(resolve(&db, &mgr, &id)?),
        json!({"status":"exact","binding":selection("v1"),"latestVersion":"v1"})
    );
    let turn = json!(for_turn(&db, &mgr, &id)?);
    assert_eq!(turn["prompt"], "");
    assert_eq!(turn["execution"]["privateTools"], json!([]));
    let entry = Path::new(turn["execution"]["entry"].as_str().unwrap());
    assert!(entry.is_absolute());
    assert_eq!(
        entry.canonicalize()?,
        root.join("expert.mjs").canonicalize()?
    );
    let tools = json!([{"name":"inspect","description":"Inspect","risk":"low","schema":{"type":"object"},"planSafeActions":["view"]},{"name":"apply","description":"Apply"}]);
    for module in ["main.js", "expert.cjs"] {
        fs::write(root.join(module), "module.exports = {};")?;
        version(
            dir.path(),
            json!({"entry":module,"prompt":" Review ","privateTools":tools}),
        )?;
        let turn = json!(for_turn(&db, &mgr, &id)?);
        assert_eq!(turn["prompt"], "Review");
        assert_eq!(turn["execution"]["privateTools"], tools);
    }
    let outside = dir.path().join("outside.js");
    fs::write(&outside, "module.exports = {};")?;
    fs::hard_link(&outside, root.join("linked.js"))?;
    fs::write(root.join("wrong.ts"), "export {};")?;
    fs::create_dir(root.join("folder.js"))?;
    for path in [
        "../outside.js",
        "..\\outside.js",
        "C:/outside.js",
        "main.js:stream.js",
        "linked.js",
        "wrong.ts",
        "folder.js",
        "missing.js",
    ] {
        version(dir.path(), json!({"entry":path,"prompt":"Review"}))?;
        assert!(list(&db, &mgr, None)?.is_empty(), "{path}");
        assert!(make().is_err(), "{path}");
        assert!(for_turn(&db, &mgr, &id).is_err(), "{path}");
        assert!(state_read(&db, &mgr, &id, &selection("v1"), "k").is_err());
    }
    for tool in [
        json!({"name":"test","description":"Test","risk":"none"}),
        json!({"name":"test","description":"Test","schema":[]}),
        json!({"name":"test","description":"Test","planSafeActions":[""]}),
        json!({"name":"test","description":"Test","unknown":true}),
    ] {
        version(
            dir.path(),
            json!({"entry":"expert.mjs","privateTools":[tool]}),
        )?;
        assert!(list(&db, &mgr, None)?.is_empty());
        assert!(make().is_err());
        assert!(for_turn(&db, &mgr, &id).is_err());
    }
    Ok(())
}

#[test]
fn workspace_requires_registered_read_access_and_matching_live_scope() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mut mgr) = setup(dir.path())?;
    let root = dir.path().to_string_lossy().into_owned();
    let session = create(
        &db,
        &mgr,
        SessionCreateOptions {
            project_path: Some(root.clone()),
            ..Default::default()
        },
        true,
        selection("v1"),
        Creation::Prompt,
    )?;
    let workspace = |mgr: &PluginManager| -> Result<Value> {
        Ok(json!(for_turn(&db, mgr, &session.id)?)["execution"]["workspace"].clone())
    };
    assert!(workspace(&mgr)?.is_null());
    let package = dir.path().join("package");
    let file = package.join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&file)?)?;
    manifest["permissions"] = json!([AGENT_EXPERT, "fs.read"]);
    manifest["fs"] = json!({"read":{"scope":["docs/**"]}});
    fs::write(&file, serde_json::to_vec(&manifest)?)?;
    assert!(workspace(&mgr)?.is_null());
    mgr.load_dev_with_grants(
        &package.to_string_lossy(),
        Some(&[AGENT_EXPERT.into(), "fs.read".into()]),
    )?;
    assert_eq!(workspace(&mgr)?["root"], root.replace('\\', "/"));
    manifest["fs"]["read"]["scope"] = json!(["**/*"]);
    fs::write(&file, serde_json::to_vec(&manifest)?)?;
    assert!(workspace(&mgr)?.is_null());
    Ok(())
}

#[test]
fn executable_state_is_atomic_isolated_and_reauthorized() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mut mgr) = setup(dir.path())?;
    let make = || {
        create(
            &db,
            &mgr,
            Default::default(),
            true,
            selection("v1"),
            Creation::Prompt,
        )
    };
    let id = make()?.id;
    let other = make()?.id;
    let binding = selection("v1");
    let value = json!({"saved":[1,true,null]});
    state_batch(
        &db,
        &mgr,
        &id,
        &binding,
        &[
            json!({"key":"k","value":value}),
            json!({"key":"b","value":null}),
        ],
    )?;
    assert_eq!(scope(&id).get(db.conn(), "b")?, Some(Value::Null));
    drop(db);
    let db = Database::open(&dir.path().join("pi.sqlite"))?;
    mgr.reload_from_disk()?;
    assert_eq!(
        state_read(&db, &mgr, &id, &binding, "k")?,
        Some(value.clone())
    );
    assert_eq!(state_read(&db, &mgr, &other, &binding, "k")?, None);
    assert_eq!(state_list(&db, &mgr, &id, &binding)?, ["b", "k"]);
    assert!(state_list(&db, &mgr, &other, &binding)?.is_empty());
    let delete = json!({"key":"k","delete":true});
    for bad in [
        json!({"key":"b","delete":false}),
        json!({"key":"b","value":1,"delete":true}),
        json!({"key":"b","value":1,"sessionId":other}),
        json!({"key":"","value":1}),
        json!({"key":"b","value":"x".repeat(10*1024*1024)}),
    ] {
        assert!(state_batch(&db, &mgr, &id, &binding, &[delete.clone(), bad]).is_err());
        assert_eq!(
            state_read(&db, &mgr, &id, &binding, "k")?,
            Some(value.clone())
        );
    }
    assert!(state_batch(&db, &mgr, &id, &binding, &vec![delete.clone(); 65]).is_err());
    let denied = |mgr: &PluginManager, expected: Binding| {
        assert!(state_list(&db, mgr, &id, &expected).is_err());
        assert!(state_read(&db, mgr, &id, &expected, "k").is_err());
        assert!(state_batch(&db, mgr, &id, &expected, std::slice::from_ref(&delete)).is_err());
    };
    denied(&mgr, selection("v2"));
    denied(
        &mgr,
        Binding {
            expert_id: "different".into(),
            ..selection("v1")
        },
    );
    denied(
        &mgr,
        Binding {
            plugin_id: "other".into(),
            ..selection("v1")
        },
    );
    version(dir.path(), json!({"prompt":"Only"}))?;
    denied(&mgr, selection("v1"));
    publish(&dir.path().join("package"), "v2", false)?;
    denied(&mgr, selection("v1"));
    publish(&dir.path().join("package"), "v2", true)?;
    mgr.set_scope(
        "demo.review",
        ActivationScope {
            mode: ActivationMode::Projects,
            projects: vec!["/only".into()],
        },
    )?;
    denied(&mgr, selection("v1"));
    mgr.set_scope("demo.review", Default::default())?;
    assert_eq!(state_read(&db, &mgr, &id, &binding, "k")?, Some(value));
    state_batch(
        &db,
        &mgr,
        &id,
        &binding,
        &[json!({"key":"b","delete":true})],
    )?;
    assert_eq!(scope(&id).get(db.conn(), "b")?, None);
    mgr.revoke_permissions("demo.review", vec![AGENT_EXPERT.into()])?;
    denied(&mgr, selection("v1"));
    assert!(for_turn(&db, &mgr, &id).is_err());
    Ok(())
}

#[test]
fn prompt_reads_are_bounded_live_and_package_local() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = setup(dir.path())?;
    let file = dir.path().join("package/check.md");
    fs::write(&file, " Check changes.\n")?;
    version(
        dir.path(),
        json!({"prompt":"Review.","promptFile":"check.md"}),
    )?;
    let id = create(
        &db,
        &mgr,
        Default::default(),
        true,
        selection("v1"),
        Creation::Prompt,
    )?
    .id;
    assert_eq!(
        for_turn(&db, &mgr, &id)?.unwrap().prompt,
        "Review.\n\nCheck changes."
    );
    let unavailable = || -> Result<()> {
        assert!(list(&db, &mgr, None)?.is_empty());
        assert!(for_turn(&db, &mgr, &id)
            .unwrap_err()
            .to_string()
            .starts_with("EXPERT_UNAVAILABLE:"));
        Ok(())
    };
    for bytes in [vec![0xff], vec![0], vec![b'x'; 256 * 1024 + 1]] {
        fs::write(&file, bytes)?;
        unavailable()?;
    }
    fs::remove_file(&file)?;
    unavailable()?;
    let external = dir.path().join("outside.md");
    fs::write(&external, "not part of plugin")?;
    fs::hard_link(&external, &file)?;
    unavailable()?;
    #[cfg(unix)]
    {
        fs::remove_file(&file)?;
        std::os::unix::fs::symlink(&external, &file)?;
        unavailable()?;
    }
    for path in [
        "../outside.md",
        "..\\outside.md",
        "C:/outside.md",
        "check.md:stream",
    ] {
        version(dir.path(), json!({"promptFile":path}))?;
        unavailable()?;
    }
    Ok(())
}

#[test]
fn unbound_personal_assistants_run_without_expert_instructions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = setup(dir.path())?;
    let id = sessions::create_session_with_options(&db, Default::default())?.id;
    db.conn().execute(
        "INSERT INTO assistant_session_identities(session_id,created_at) VALUES (?1,1)",
        [&id],
    )?;
    assert!(for_turn(&db, &mgr, &id)?.is_none());
    db.conn().execute("INSERT INTO session_experts(session_id,plugin_id,expert_id,bound_version) VALUES (?1,'demo.review','review','v1')", [&id])?;
    assert!(for_turn(&db, &mgr, &id).is_err());
    Ok(())
}
