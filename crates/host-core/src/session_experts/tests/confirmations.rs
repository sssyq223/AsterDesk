use super::*;

const CREATE: &str = "experts.confirmations.create";
const GET: &str = "experts.confirmations.get";
const RESOLVE: &str = "experts.confirmations.resolve";
const STOP: &str = "experts.confirmations.interrupt";
const DISMISS: &str = "experts.confirmations.dismiss";

fn fixture(mode: &str) -> Result<(Fixture, Value)> {
    let f = Fixture::new(mode, "auto")?;
    version(
        f.root.path(),
        json!({"entry":"expert.mjs","checks":[
        {"id":"ready","appliesTo":["delivery"],"required":false,"timeoutMs":3000},
        {"id":"second","appliesTo":["delivery"]}]}),
    )?;
    let p = json!({"sessionId":f.params["sessionId"],"turnId":f.params["turnId"],
        "binding":selection("v1"),"checkId":"ready","candidateDigest":"a".repeat(64),
        "confirmation":{"title":"Publish?","summary":"Review output","previewFilePath":"report/out.md",
        "actions":[{"id":"yes","label":"Publish","variant":"primary"},
            {"id":"no","label":"Revise","allowNote":true}]}});
    Ok((f, p))
}

#[tokio::test]
async fn delivery_card_is_scoped_and_one_shot_even_in_auto_mode() -> Result<()> {
    let (f, p) = fixture("agent")?;
    let get = json!({"sessionId":p["sessionId"]});
    let turn = f.call("experts.forTurn", get.clone()).await.unwrap();
    assert_eq!(
        turn["expert"]["execution"]["checks"],
        json!([
        {"id":"ready","appliesTo":["delivery"],"required":false,"timeoutMs":3000},
        {"id":"second","appliesTo":["delivery"]}])
    );
    let created = f.call(CREATE, p.clone()).await.unwrap();
    let id = &created["card"]["confirmationId"];
    assert_eq!(
        created,
        json!({"card":{"confirmationId":id,"sessionId":p["sessionId"],
        "turnId":p["turnId"],"checkId":"ready","status":"pending","confirmation":p["confirmation"]}})
    );
    assert_eq!(
        error(f.call(CREATE, p.clone()).await),
        "EXPERT_CONFIRMATION_PENDING"
    );
    let key = json!({"sessionId":p["sessionId"],"confirmationId":id});
    assert!(f.call(DISMISS, key.clone()).await.is_err());
    for (action, note) in [
        ("unknown", ""),
        ("yes", "not allowed"),
        ("no", &"é".repeat(2049)[..]),
    ] {
        let mut bad = key.clone();
        bad["actionId"] = json!(action);
        bad["note"] = json!(note);
        assert_eq!(error(f.call(RESOLVE, bad).await), "INVALID_PARAMS");
    }
    let mut reply = key;
    reply["actionId"] = json!("no");
    reply["note"] = json!("Fix this");
    for field in ["confirmationId", "sessionId"] {
        let mut wrong = reply.clone();
        wrong[field] = json!("wrong");
        assert!(f.call(RESOLVE, wrong).await.is_err());
    }
    assert_eq!(f.call(GET, get.clone()).await.unwrap(), created);
    assert_eq!(
        f.call(RESOLVE, reply.clone()).await.unwrap(),
        json!({"reply":{
        "confirmationId":id,"actionId":"no","note":"Fix this"}})
    );
    assert!(f.call(RESOLVE, reply).await.is_err());
    assert_eq!(f.call(GET, get).await.unwrap(), json!({"card":null}));
    Ok(())
}

#[tokio::test]
async fn delivery_cards_require_valid_configuration_and_safe_user_input() -> Result<()> {
    for mode in ["plan", "goal"] {
        let (f, p) = fixture(mode)?;
        assert!(f.call(CREATE, p).await.is_err());
    }
    let (f, mut p) = fixture("agent")?;
    for (path, value) in [
        ("/binding/boundVersion", json!("v2")),
        ("/turnId", json!("stale")),
        ("/checkId", json!("undeclared")),
        ("/candidateDigest", json!("z".repeat(64))),
        ("/confirmation/title", json!("  ")),
        ("/confirmation/summary", json!("é".repeat(4097))),
        ("/confirmation/actions", json!([])),
        ("/confirmation/actions/1/id", json!("yes")),
        ("/confirmation/actions/0/variant", json!("unsafe")),
        ("/confirmation/actions/1/allowNote", json!(1)),
        ("/confirmation/actions/0/label", json!("a".repeat(129))),
    ] {
        let mut bad = p.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(f.call(CREATE, bad).await.is_err(), "{path}");
    }
    for path in [
        "/abs",
        "C:foo",
        "\\\\server\\file",
        "foo/../bar",
        "a\\..\\b",
        "a\nb",
        "a\0b",
    ] {
        let mut bad = p.clone();
        bad["confirmation"]["previewFilePath"] = json!(path);
        assert_eq!(error(f.call(CREATE, bad).await), "INVALID_PARAMS");
    }
    p["checkId"] = json!("revision_loop_guard");
    p["confirmation"]["actions"] =
        json!([{"id":"continue","label":"Continue"},{"id":"stop","label":"Stop"}]);
    assert_eq!(
        f.call(CREATE, p).await.unwrap()["card"]["checkId"],
        "revision_loop_guard"
    );
    Ok(())
}

#[tokio::test]
async fn delivery_cards_are_inert_after_stop_turn_end_or_revocation() -> Result<()> {
    for cause in [
        "stop",
        "aborted",
        "error",
        "completed",
        "disabled",
        "removed",
    ] {
        let (f, p) = fixture("agent")?;
        let created = f.call(CREATE, p.clone()).await.unwrap();
        let session = p["sessionId"].as_str().unwrap();
        let turn = p["turnId"].as_str().unwrap();
        let get = json!({"sessionId":session});
        let id = &created["card"]["confirmationId"];
        let resolve = json!({"sessionId":session,"confirmationId":id,"actionId":"yes"});
        match cause {
            "stop" => {
                f.call(STOP, json!({"sessionId":session,"turnId":"other"}))
                    .await
                    .unwrap();
                assert_eq!(f.call(GET, get.clone()).await.unwrap(), created);
                for _ in 0..2 {
                    assert_eq!(
                        f.call(STOP, json!({"sessionId":session,"turnId":turn}))
                            .await
                            .unwrap(),
                        json!({"ok":true})
                    );
                }
            }
            "disabled" => {
                f.state
                    .lock()
                    .await
                    .plugins
                    .set_enabled("demo.review", false)?;
            }
            "removed" => version(f.root.path(), json!({"entry":"expert.mjs"}))?,
            _ => {
                let app = f.state.lock().await;
                sessions::end_turn(&app.db, turn, cause, None, None, false)?;
                let status: String = app.db.conn().query_row(
                    "SELECT status FROM expert_confirmations WHERE turn_id=?1",
                    [turn],
                    |r| r.get(0),
                )?;
                assert_eq!(status, "interrupted");
            }
        }
        assert!(f.call(RESOLVE, resolve).await.is_err(), "{cause}");
        assert_eq!(
            f.call(GET, get.clone()).await.unwrap()["card"]["status"],
            "interrupted"
        );
        assert_eq!(
            f.call(DISMISS, json!({"sessionId":session,"confirmationId":id}))
                .await
                .unwrap(),
            json!({"ok":true})
        );
        assert_eq!(f.call(GET, get).await.unwrap(), json!({"card":null}));
    }
    Ok(())
}

#[tokio::test]
async fn delivery_restart_interrupts_and_session_deletion_cascades() -> Result<()> {
    let (f, p) = fixture("agent")?;
    let created = f.call(CREATE, p.clone()).await.unwrap();
    let session = &p["sessionId"];
    let get = json!({"sessionId":session});
    {
        let app = f.state.lock().await;
        app.db.conn().execute(
            "UPDATE sessions SET deleted_at=1 WHERE id=?1",
            [session.as_str().unwrap()],
        )?;
    }
    assert!(f.call(GET, get.clone()).await.is_err());
    f.state.lock().await.db.conn().execute(
        "UPDATE sessions SET deleted_at=NULL WHERE id=?1",
        [session.as_str().unwrap()],
    )?;
    let Fixture { root, state, .. } = f;
    drop(state);
    let mut app = AppState::open(root.path())?;
    app.handshook = true;
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    let card = handle_request(state.clone(), GET, get, tx.clone())
        .await
        .unwrap();
    assert_eq!(card["card"]["status"], "interrupted");
    assert!(handle_request(
        state.clone(),
        RESOLVE,
        json!({"sessionId":session,
        "confirmationId":created["card"]["confirmationId"],"actionId":"yes"}),
        tx
    )
    .await
    .is_err());
    let app = state.lock().await;
    sessions::delete_session(&app.db, session.as_str().unwrap())?;
    assert_eq!(
        app.db
            .conn()
            .query_row("SELECT count(*) FROM expert_confirmations", [], |r| r
                .get::<_, i64>(0))?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn delivery_get_revokes_stale_cards_without_replaying_old_replies() -> Result<()> {
    let (f, p) = fixture("agent")?;
    let session = &p["sessionId"];
    let get = json!({"sessionId":session});
    let first = f.call(CREATE, p.clone()).await.unwrap();
    f.state
        .lock()
        .await
        .plugins
        .set_enabled("demo.review", false)?;
    assert_eq!(
        f.call(GET, get.clone()).await.unwrap()["card"]["status"],
        "interrupted"
    );
    f.state
        .lock()
        .await
        .plugins
        .set_enabled("demo.review", true)?;
    let second = f.call(CREATE, p).await.unwrap();
    let reply = |card: &Value| {
        json!({"sessionId":get["sessionId"],
        "confirmationId":card["card"]["confirmationId"],"actionId":"yes"})
    };
    assert!(f.call(RESOLVE, reply(&first)).await.is_err());
    assert_eq!(
        f.call(RESOLVE, reply(&second)).await.unwrap(),
        json!({"reply":{
        "confirmationId":second["card"]["confirmationId"],"actionId":"yes"}})
    );
    Ok(())
}
