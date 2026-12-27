use super::*;
use crate::session_experts::resources::{authorized, mcp_policy, read_skill};

fn resource_setup(root: &Path, spec: Value) -> Result<(Database, PluginManager)> {
    let (db, mgr) = setup(root)?;
    fs::write(
        root.join("package/skill.md"),
        "---\nname: Private review\ndescription: Review changes\n---\nPrivate instructions.",
    )?;
    version(root, spec)?;
    Ok((db, mgr))
}

fn spec() -> Value {
    json!({"skills":["skill.md"],"privateMcpServers":[{"id":"local","transport":"stdio","command":"node"}]})
}

#[test]
fn resources_need_neither_entry_nor_prompt_and_remain_host_private() -> Result<()> {
    for declaration in [
        spec(),
        json!({"skills":["skill.md"]}),
        json!({"privateMcpServers":[{"id":"local","transport":"stdio","command":"node"}]}),
    ] {
        let dir = tempfile::tempdir()?;
        let (db, mgr) = resource_setup(dir.path(), declaration)?;
        assert_eq!(list(&db, &mgr, None)?.len(), 1);
        let id = create(
            &db,
            &mgr,
            Default::default(),
            true,
            selection("v1"),
            Creation::Prompt,
        )?
        .id;
        let expert = serde_json::to_value(for_turn(&db, &mgr, &id)?)?;
        assert_eq!(expert["prompt"], "");
        assert!(expert.get("execution").is_none());
        assert!(expert["resources"].is_object());
    }
    Ok(())
}

#[test]
fn resource_reads_require_exact_session_live_turn_mode_project_and_grants() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mut mgr) = resource_setup(dir.path(), spec())?;
    let id = create(
        &db,
        &mgr,
        Default::default(),
        true,
        selection("v1"),
        Creation::Prompt,
    )?
    .id;
    let other = create(
        &db,
        &mgr,
        Default::default(),
        true,
        selection("v1"),
        Creation::Prompt,
    )?
    .id;
    assert!(read_skill(&db, &mgr, &id, &selection("v1"), "missing", "expert:0").is_err());
    let turn = sessions::begin_turn(&db, &id, None, None)?;
    let read = |mgr: &PluginManager| read_skill(&db, mgr, &id, &selection("v1"), &turn, "expert:0");
    let skill = read(&mgr)?;
    assert_eq!(skill["name"], "Private review");
    assert!(skill["body"]
        .as_str()
        .unwrap()
        .contains("Private instructions"));
    for invalid in ["expert:1", "expert:00", "skill.md", "expert:../skill.md"] {
        assert!(read_skill(&db, &mgr, &id, &selection("v1"), &turn, invalid).is_err());
    }
    assert!(read_skill(&db, &mgr, &other, &selection("v1"), &turn, "expert:0").is_err());
    assert!(read_skill(&db, &mgr, &id, &selection("v2"), &turn, "expert:0").is_err());
    for mode in ["plan", "goal"] {
        let restricted = create(
            &db,
            &mgr,
            SessionCreateOptions {
                mode: Some(mode.into()),
                ..Default::default()
            },
            true,
            selection("v1"),
            Creation::Prompt,
        )?
        .id;
        let restricted_turn = sessions::begin_turn(&db, &restricted, None, None)?;
        assert!(authorized(&db, &mgr, &restricted, &selection("v1"), &restricted_turn).is_err());
    }
    mgr.set_scope(
        "demo.review",
        ActivationScope {
            mode: ActivationMode::Projects,
            projects: vec!["/other".into()],
        },
    )?;
    assert!(read(&mgr).is_err());
    mgr.set_scope("demo.review", Default::default())?;
    assert!(read(&mgr).is_ok());
    mgr.revoke_permissions("demo.review", vec![AGENT_EXPERT.into()])?;
    assert!(read(&mgr).is_err());
    Ok(())
}

#[test]
fn private_mcp_approval_is_medium_and_asset_changes_fail_closed() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (db, mgr) = resource_setup(dir.path(), spec())?;
    let id = create(
        &db,
        &mgr,
        Default::default(),
        true,
        selection("v1"),
        Creation::Prompt,
    )?
    .id;
    let turn = sessions::begin_turn(&db, &id, None, None)?;
    let policy = mcp_policy(&db, &mgr, &id, &selection("v1"), "mcp:local:lookup", &turn)?;
    assert_eq!(policy.risk, "medium");
    assert!(policy.grant.ends_with(":mcp:local:lookup:medium"));
    assert!(mcp_policy(
        &db,
        &mgr,
        &id,
        &selection("v1"),
        "mcp:unknown:lookup",
        &turn
    )
    .is_err());
    for bytes in [vec![0xff], vec![b'x'; 256 * 1024 + 1]] {
        fs::write(dir.path().join("package/skill.md"), bytes)?;
        assert!(read_skill(&db, &mgr, &id, &selection("v1"), &turn, "expert:0").is_err());
    }
    fs::write(dir.path().join("package/skill.md"), "restored")?;
    version(dir.path(), json!({"skills":["../escape.md"]}))?;
    assert!(authorized(&db, &mgr, &id, &selection("v1"), &turn).is_err());
    Ok(())
}
