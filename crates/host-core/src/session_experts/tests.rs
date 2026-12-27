use super::*;
use crate::{
    activation::{ActivationMode, ActivationScope},
    plugins::MarketChannel,
};
use serde_json::json;
use std::fs;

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
    let make = |m: &PluginManager, v| create(&db, m, Default::default(), true, selection(v));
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
    let id = create(&db, &mgr, Default::default(), false, selection("v1"))?.id;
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
