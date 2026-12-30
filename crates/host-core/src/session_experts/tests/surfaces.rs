use super::*;

const RESOURCES: &str = "experts.resources";
const CREATE: &str = "experts.confirmations.create";
const GET: &str = "experts.confirmations.get";
const RESOLVE: &str = "experts.confirmations.resolve";

fn checks() -> Value {
    json!([
        {"id":"ready","appliesTo":["delivery","planDraft","goalStage"],"required":true,"timeoutMs":3000},
        {"id":"draft","appliesTo":["planDraft"]},
        {"id":"stage","appliesTo":["goalStage"]}
    ])
}

fn request(f: &Fixture) -> Value {
    json!({"sessionId":f.params["sessionId"],"binding":f.params["binding"],"turnId":f.params["turnId"]})
}

fn confirmation(f: &Fixture) -> Value {
    let mut p = request(f);
    p["checkId"] = json!("ready");
    p["candidateDigest"] = json!("a".repeat(64));
    p["confirmation"] = json!({"title":"Continue?","summary":"Review the candidate",
        "actions":[{"id":"yes","label":"Continue"},{"id":"no","label":"Revise","allowNote":true}]});
    p
}

#[test]
fn expert_surface_admission_accepts_unique_nonempty_surfaces_and_validates_checks() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (db, mgr) = setup(root.path())?;
    for surfaces in [
        json!(["delivery"]),
        json!(["planDraft"]),
        json!(["goalStage"]),
        json!(["delivery", "goalStage"]),
        json!(["goalStage", "planDraft", "delivery"]),
    ] {
        let checks = json!([{"id":"ready","appliesTo":surfaces,"timeoutMs":250000}]);
        version(root.path(), json!({"entry":"expert.mjs","checks":checks}))?;
        assert_eq!(list(&db, &mgr, None)?.len(), 1, "{surfaces}");
        let id = create(
            &db,
            &mgr,
            Default::default(),
            true,
            selection("v1"),
            Creation::Prompt,
        )?
        .id;
        let metadata = json!(for_turn(&db, &mgr, &id)?);
        assert_eq!(metadata["execution"]["checks"][0]["appliesTo"], surfaces);
        assert_eq!(metadata["execution"]["checks"][0]["timeoutMs"], 120000);
    }
    for checks in [
        json!([]),
        json!([{"id":"ready","appliesTo":[]}]),
        json!([{"id":"ready","appliesTo":["planDraft","planDraft"]}]),
        json!([{"id":"ready","appliesTo":["future"]}]),
        json!([{"id":"ready","appliesTo":["delivery"]},{"id":"ready","appliesTo":["planDraft"]}]),
        json!([{"id":"bad id","appliesTo":["planDraft"]}]),
        json!([{"id":"revision_loop_guard","appliesTo":["goalStage"]}]),
        json!([{"id":"ready","appliesTo":["planDraft"],"timeoutMs":0}]),
        json!([{"id":"ready","appliesTo":["goalStage"],"timeoutMs":1.5}]),
    ] {
        version(root.path(), json!({"entry":"expert.mjs","checks":checks}))?;
        assert!(list(&db, &mgr, None)?.is_empty(), "{checks}");
        assert!(create(
            &db,
            &mgr,
            Default::default(),
            true,
            selection("v1"),
            Creation::Prompt
        )
        .is_err());
    }
    version(root.path(), json!({"prompt":"Review","checks":checks()}))?;
    assert!(list(&db, &mgr, None)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn expert_surface_resources_are_check_only_in_contract_modes() -> Result<()> {
    for mode in ["plan", "goal"] {
        let f = Fixture::new(mode, "auto")?;
        let mut spec = scoped();
        // Delivery-only checks were already admitted before this change.
        spec["checks"] = json!([{"id":"ready","appliesTo":["delivery"]}]);
        version(f.root.path(), spec.clone())?;
        let p = request(&f);
        let projected = f.call("experts.forTurn", p.clone()).await.unwrap();
        let expert = &projected["expert"];
        assert_eq!(expert["execution"]["privateTools"], json!([]));
        assert_eq!(expert["execution"]["checks"], spec["checks"]);
        assert!(expert.get("resources").is_none());
        assert!(Path::new(expert["execution"]["entry"].as_str().unwrap()).is_absolute());
        assert_eq!(f.call(RESOURCES, p.clone()).await.unwrap(), projected);
        let mut read = p.clone();
        read["id"] = json!("expert:0");
        assert_eq!(
            error(f.call("experts.readSkill", read).await),
            "PERMISSION_DENIED"
        );
        for name in ["read-file", "mcp:helper:search"] {
            let mut tool = f.params.clone();
            tool["name"] = json!(name);
            assert_eq!(
                error(f.call(APPROVE, tool).await),
                "PLUGIN_DISABLED_IN_PLAN"
            );
        }
        {
            let app = f.state.lock().await;
            let id = p["sessionId"].as_str().unwrap();
            let turn = p["turnId"].as_str().unwrap();
            assert!(crate::session_experts::resources::authorized(
                &app.db,
                &app.plugins,
                id,
                &selection("v1"),
                turn
            )
            .is_err());
            assert!(tool_policy(
                &app.db,
                &app.plugins,
                id,
                &selection("v1"),
                "read-file",
                turn,
                "reader"
            )
            .is_err());
            assert!(crate::session_experts::resources::mcp_policy(
                &app.db,
                &app.plugins,
                id,
                &selection("v1"),
                "mcp:helper:search",
                turn,
                "reader"
            )
            .is_err());
            assert!(app.session_grants.is_empty());
        }
        spec.as_object_mut().unwrap().remove("checks");
        version(f.root.path(), spec)?;
        let no_checks = f.call("experts.forTurn", p).await.unwrap();
        assert!(no_checks["expert"].get("execution").is_none());
        assert!(no_checks["expert"].get("resources").is_none());
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_confirmation_requires_human_reply_in_all_modes() -> Result<()> {
    for mode in ["agent", "plan", "goal"] {
        let f = Fixture::new(mode, "auto")?;
        version(
            f.root.path(),
            json!({"entry":"expert.mjs","checks":checks()}),
        )?;
        let p = confirmation(&f);
        for check in ["ready", "draft", "stage", "revision_loop_guard"] {
            let mut p = p.clone();
            p["checkId"] = json!(check);
            if check == "revision_loop_guard" {
                p["confirmation"]["actions"] =
                    json!([{"id":"continue","label":"Continue"},{"id":"stop","label":"Stop"}]);
            }
            let created = f.call(CREATE, p.clone()).await.unwrap();
            assert_eq!(created["card"]["status"], "pending");
            let get = json!({"sessionId":p["sessionId"]});
            assert_eq!(f.call(GET, get.clone()).await.unwrap(), created);
            assert!(f.state.lock().await.session_grants.is_empty());
            let reply = json!({"sessionId":p["sessionId"],"confirmationId":created["card"]["confirmationId"],
                "actionId":if check == "revision_loop_guard" {"stop"} else {"no"}});
            let resolved = f.call(RESOLVE, reply.clone()).await.unwrap();
            assert_eq!(resolved["reply"]["actionId"], reply["actionId"]);
            assert!(f.call(RESOLVE, reply).await.is_err());
            assert_eq!(f.call(GET, get).await.unwrap(), json!({"card":null}));
        }
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_resources_and_confirmations_require_exact_live_authority() -> Result<()> {
    for mode in ["plan", "goal"] {
        let f = Fixture::new(mode, "auto")?;
        version(
            f.root.path(),
            json!({"entry":"expert.mjs","checks":checks()}),
        )?;
        let resource = request(&f);
        let card = confirmation(&f);
        for (key, value) in [
            ("turnId", json!("stale")),
            ("binding", json!(selection("v2"))),
            ("sessionId", json!("other")),
        ] {
            for (method, mut p) in [(RESOURCES, resource.clone()), (CREATE, card.clone())] {
                p[key] = value.clone();
                assert!(f.call(method, p).await.is_err(), "{mode}: {method}: {key}");
            }
        }
        let mut undeclared = card.clone();
        undeclared["checkId"] = json!("not_declared");
        assert_eq!(error(f.call(CREATE, undeclared).await), "PERMISSION_DENIED");
        assert!(f.call(RESOURCES, resource.clone()).await.is_ok());
        let created = f.call(CREATE, card.clone()).await.unwrap();
        {
            let app = f.state.lock().await;
            sessions::end_turn(
                &app.db,
                resource["turnId"].as_str().unwrap(),
                "completed",
                None,
                None,
                false,
            )?;
            sessions::begin_turn(&app.db, resource["sessionId"].as_str().unwrap(), None, None)?;
        }
        assert_eq!(
            error(f.call(RESOURCES, resource).await),
            "PERMISSION_DENIED"
        );
        assert!(f.call(CREATE, card.clone()).await.is_err());
        let reply = json!({"sessionId":card["sessionId"],"confirmationId":created["card"]["confirmationId"],"actionId":"yes"});
        assert!(f.call(RESOLVE, reply).await.is_err());
        assert_eq!(
            f.call(GET, json!({"sessionId":card["sessionId"]}))
                .await
                .unwrap()["card"]["status"],
            "interrupted"
        );
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_pending_cards_and_resources_recheck_revoked_authority() -> Result<()> {
    for mode in ["plan", "goal"] {
        for cause in ["disabled", "grant", "scope", "manifest", "checks_removed"] {
            let f = Fixture::new(mode, "auto")?;
            version(
                f.root.path(),
                json!({"entry":"expert.mjs","checks":checks()}),
            )?;
            let p = confirmation(&f);
            let created = f.call(CREATE, p.clone()).await.unwrap();
            match cause {
                "disabled" => {
                    f.state
                        .lock()
                        .await
                        .plugins
                        .set_enabled("demo.review", false)?;
                }
                "grant" => {
                    f.state
                        .lock()
                        .await
                        .plugins
                        .revoke_permissions("demo.review", vec![AGENT_EXPERT.into()])?;
                }
                "scope" => {
                    f.state.lock().await.plugins.set_scope(
                        "demo.review",
                        ActivationScope {
                            mode: ActivationMode::Projects,
                            projects: vec!["/other".into()],
                        },
                    )?;
                }
                "manifest" => version(
                    f.root.path(),
                    json!({"entry":"missing.mjs","checks":checks()}),
                )?,
                _ => version(f.root.path(), json!({"entry":"expert.mjs"}))?,
            }
            if cause != "checks_removed" {
                assert!(
                    f.call(RESOURCES, request(&f)).await.is_err(),
                    "{mode}: {cause}"
                );
            }
            let reply = json!({"sessionId":p["sessionId"],"confirmationId":created["card"]["confirmationId"],"actionId":"yes"});
            assert!(
                f.call(RESOLVE, reply.clone()).await.is_err(),
                "{mode}: {cause}"
            );
            let get = json!({"sessionId":p["sessionId"]});
            assert_eq!(
                f.call(GET, get.clone()).await.unwrap()["card"]["status"],
                "interrupted"
            );
            if cause == "disabled" {
                f.state
                    .lock()
                    .await
                    .plugins
                    .set_enabled("demo.review", true)?;
                assert!(f.call(RESOLVE, reply).await.is_err());
                assert_eq!(
                    f.call(GET, get).await.unwrap()["card"]["status"],
                    "interrupted"
                );
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_cancellation_and_replaced_binding_reject_late_calls() -> Result<()> {
    for mode in ["plan", "goal"] {
        for cause in ["aborted", "binding"] {
            let f = Fixture::new(mode, "auto")?;
            version(
                f.root.path(),
                json!({"entry":"expert.mjs","checks":checks()}),
            )?;
            let p = confirmation(&f);
            let created = f.call(CREATE, p.clone()).await.unwrap();
            {
                let app = f.state.lock().await;
                if cause == "binding" {
                    app.db.conn().execute(
                        "UPDATE session_experts SET bound_version='v2' WHERE session_id=?1",
                        [p["sessionId"].as_str().unwrap()],
                    )?;
                } else {
                    sessions::end_turn(
                        &app.db,
                        p["turnId"].as_str().unwrap(),
                        cause,
                        None,
                        None,
                        false,
                    )?;
                }
            }
            assert!(
                f.call(RESOURCES, request(&f)).await.is_err(),
                "{mode}: {cause}"
            );
            assert!(f.call(CREATE, p.clone()).await.is_err(), "{mode}: {cause}");
            let reply = json!({"sessionId":p["sessionId"],"confirmationId":created["card"]["confirmationId"],"actionId":"yes"});
            assert!(f.call(RESOLVE, reply).await.is_err(), "{mode}: {cause}");
            assert!(f.state.lock().await.session_grants.is_empty());
        }
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_interrupted_card_replacement_never_consumes_a_late_reply() -> Result<()> {
    for mode in ["plan", "goal"] {
        let f = Fixture::new(mode, "auto")?;
        version(
            f.root.path(),
            json!({"entry":"expert.mjs","checks":checks()}),
        )?;
        let p = confirmation(&f);
        let first = f.call(CREATE, p.clone()).await.unwrap();
        f.call(
            "experts.confirmations.interrupt",
            json!({"sessionId":p["sessionId"],"turnId":p["turnId"]}),
        )
        .await
        .unwrap();
        let second = f.call(CREATE, p.clone()).await.unwrap();
        let reply = |card: &Value| json!({"sessionId":p["sessionId"],"confirmationId":card["card"]["confirmationId"],"actionId":"yes"});
        assert!(f.call(RESOLVE, reply(&first)).await.is_err());
        // An obsolete card reply must not consume the replacement card.
        let pending = f
            .call(GET, json!({"sessionId":p["sessionId"]}))
            .await
            .unwrap();
        assert_eq!(
            pending["card"]["confirmationId"],
            second["card"]["confirmationId"]
        );
        assert_eq!(
            f.call(RESOLVE, reply(&second)).await.unwrap()["reply"]["actionId"],
            "yes"
        );
        assert!(f.call(RESOLVE, reply(&second)).await.is_err());
    }
    Ok(())
}

#[tokio::test]
async fn expert_surface_pending_tool_approval_rechecks_mode_and_binding() -> Result<()> {
    for cause in ["plan", "goal", "binding"] {
        let mut f = Fixture::new("agent", "ask")?;
        let p = f.params.clone();
        let pending = tokio::spawn(f.call(APPROVE, p.clone()));
        let card = f.card().await;
        {
            let app = f.state.lock().await;
            let id = p["sessionId"].as_str().unwrap();
            if cause == "binding" {
                app.db.conn().execute(
                    "UPDATE session_experts SET bound_version='v2' WHERE session_id=?1",
                    [id],
                )?;
            } else {
                app.db.conn().execute(
                    "UPDATE sessions SET mode=?1 WHERE id=?2",
                    rusqlite::params![cause, id],
                )?;
            }
        }
        f.resolve(&card, "allow-session").await;
        assert!(pending.await?.is_err(), "{cause}");
        let app = f.state.lock().await;
        assert!(app.session_grants.is_empty(), "{cause}");
        drop(app);
        assert!(f.rx.is_empty(), "{cause}");
    }
    Ok(())
}
