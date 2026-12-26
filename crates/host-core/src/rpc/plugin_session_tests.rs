use super::{handle_request, JsonRpcError};
use crate::{session_search, sessions, state::AppState, transcripts};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn setup() -> (tempfile::TempDir, State, String) {
    let dir = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    let id = sessions::create_session(
        &st.db,
        None,
        None,
        Some("provider".into()),
        Some("model".into()),
        None,
    )
    .unwrap()
    .id;
    (dir, Arc::new(Mutex::new(st)), id)
}

async fn call(state: &State, method: &str, mut input: Value) -> Result<Value, JsonRpcError> {
    input["pluginId"] = json!("test.plugin");
    handle_request(
        state.clone(),
        &format!("plugin.session.{method}"),
        input,
        mpsc::unbounded_channel().0,
    )
    .await
}

async fn edit(
    state: &State,
    id: &str,
    method: &str,
    mut input: Value,
) -> Result<Value, JsonRpcError> {
    input["sessionId"] = json!(id);
    input["scope"] = json!("all");
    call(state, method, input).await
}

fn message(id: &str, role: &str) -> Value {
    json!({"id":id,"role":role,"content":format!("keyword-{id}"),"createdAt":"2026-01-01T00:00:00Z"})
}
fn code(result: Result<Value, JsonRpcError>) -> Value {
    result.unwrap_err().data.unwrap()["errorCode"].clone()
}

#[tokio::test]
async fn scoped_desktop_history_and_imports_exclude_protected_rows() {
    let (_dir, state, id) = setup();
    let mut hidden = vec![];
    {
        let st = state.lock().await;
        let db = &st.db;
        for kind in ["assistant", "retired", "cli", "private"] {
            let sid = sessions::create_session(db, None, None, None, None, None)
                .unwrap()
                .id;
            match kind {
                "assistant" => crate::assistant_identity::register(db, &sid).unwrap(),
                "retired" => db
                    .kv_set(
                        crate::assistant_identity::restart::RETIRED,
                        &sid,
                        &json!({}),
                    )
                    .unwrap(),
                _ => {
                    db.conn()
                        .execute("UPDATE sessions SET source=?1 WHERE id=?2", [kind, &sid])
                        .unwrap();
                }
            }
            hidden.push(sid);
        }
        db.conn()
            .execute(
                "INSERT INTO sessions(id,created_at,updated_at) VALUES('native-pi:private',1,1)",
                [],
            )
            .unwrap();
        hidden.push("native-pi:private".into());
        let imported=crate::plugin_sessions::import(db,"other",&json!({"source":"legacy","title":"imported","externalId":"external-id","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z","messages":[{"role":"user","content":"hello","createdAt":"2026-01-01T00:00:00Z"}]})).unwrap();
        let detail = crate::plugin_sessions::list_messages(
            db,
            "test.plugin",
            &json!({"scope":"all","sessionId":imported["sessionId"]}),
        )
        .unwrap();
        assert_eq!(detail["items"][0]["origin"], "external");
    }
    assert_eq!(
        call(&state, "list", json!({})).await.unwrap()["items"],
        json!([])
    );
    let all = call(&state, "list", json!({"scope":"all"})).await.unwrap();
    assert_eq!(all["items"].as_array().unwrap().len(), 2);
    let desktop = call(
        &state,
        "list",
        json!({"scope":"all","source":"desktop","updatedAfter":"2000-01-01T00:00:00Z"}),
    )
    .await
    .unwrap();
    assert_eq!(desktop["items"][0]["sessionId"], id);
    let detail = edit(&state, &id, "get", json!({})).await.unwrap();
    assert_eq!(detail["originKind"], "created");
    assert_eq!(detail["externalId"], Value::Null);
    assert_eq!(detail["bound"]["model"], true);
    assert_eq!(detail["modelId"], "model");
    assert_eq!(detail["providerId"], "provider");
    for scope in [json!(null), json!(1), json!("ALL")] {
        assert_eq!(
            code(call(&state, "list", json!({"scope":scope})).await),
            "INVALID_PARAMS"
        );
    }
    for method in ["get", "listMessages", "rename", "delete"] {
        assert_eq!(
            code(call(&state, method, json!({"sessionId":id,"title":"no"})).await),
            "NOT_FOUND"
        );
    }
    for sid in hidden {
        for method in [
            "get",
            "listMessages",
            "rename",
            "delete",
            "appendMessage",
            "replaceMessages",
            "deleteMessage",
            "truncateFrom",
        ] {
            assert_eq!(
                code(edit(&state, &sid, method, json!({"title":"no","mode":"purge"})).await),
                "NOT_FOUND"
            );
        }
    }
}

#[tokio::test]
async fn idle_edit_round_trip_reindexes_pages_archives_and_purges() {
    let (dir, state, id) = setup();
    let request = json!({"message":message("original","user")});
    for inserted in [true, false] {
        assert_eq!(
            edit(&state, &id, "appendMessage", request.clone())
                .await
                .unwrap(),
            json!({"messageId":"original","inserted":inserted})
        );
    }
    assert_eq!(
        edit(&state, &id, "get", json!({})).await.unwrap()["messageCount"],
        1
    );
    assert_eq!(
        edit(&state, &id, "rename", json!({"title":"History"}))
            .await
            .unwrap(),
        json!({"updated":true})
    );
    let items = json!([
        message("prompt", "user"),
        message("answer", "assistant"),
        message("second", "user"),
        message("last", "assistant")
    ]);
    assert_eq!(
        edit(&state, &id, "replaceMessages", json!({"messages":items}))
            .await
            .unwrap(),
        json!({"messageCount":4})
    );
    let page = edit(
        &state,
        &id,
        "listMessages",
        json!({"limit":1,"order":"desc","contentLimit":3}),
    )
    .await
    .unwrap();
    assert_eq!(page["items"][0]["id"], "last");
    assert_eq!(page["items"][0]["origin"], "desktop");
    assert_eq!(page["items"][0]["content"], "key");
    assert_eq!(page["nextCursor"], "1");
    assert_eq!(
        edit(&state, &id, "deleteMessage", json!({"messageId":"prompt"}))
            .await
            .unwrap(),
        json!({"deleted":true,"deletedCount":2})
    );
    assert_eq!(
        edit(&state, &id, "deleteMessage", json!({"messageId":"prompt"}))
            .await
            .unwrap(),
        json!({"deleted":false,"deletedCount":0})
    );
    assert_eq!(
        edit(&state, &id, "truncateFrom", json!({"fromMessageId":"last"}))
            .await
            .unwrap(),
        json!({"keptCount":1,"discardedCount":1})
    );
    {
        let st = state.lock().await;
        assert_eq!(
            session_search::search(&st.db, "keyword-second", 0)
                .unwrap()
                .hits
                .len(),
            1
        );
        for old in ["keyword-original", "keyword-prompt", "keyword-last"] {
            assert!(session_search::search(&st.db, old, 0)
                .unwrap()
                .hits
                .is_empty());
        }
        assert_eq!(
            sessions::get_session(&st.db, &id)
                .unwrap()
                .unwrap()
                .messages[0]
                .id,
            "second"
        );
    }
    assert_eq!(
        edit(&state, &id, "truncateFrom", json!({"keepCount":0}))
            .await
            .unwrap(),
        json!({"keptCount":0,"discardedCount":1})
    );
    let revisions = transcripts::revisions_path(dir.path(), &id).unwrap();
    assert!(revisions.exists());
    edit(&state, &id, "delete", json!({})).await.unwrap();
    assert_eq!(code(edit(&state, &id, "get", json!({})).await), "NOT_FOUND");
    assert!(revisions.exists());
    edit(&state, &id, "delete", json!({"mode":"purge"}))
        .await
        .unwrap();
    assert!(!revisions.exists());
    assert!(!transcripts::transcript_path(dir.path(), &id)
        .unwrap()
        .exists());
}

#[tokio::test]
async fn invalid_conflicting_and_busy_edits_leave_both_sessions_unchanged() {
    let (dir, state, id) = setup();
    let other = sessions::create_session(&state.lock().await.db, None, None, None, None, None)
        .unwrap()
        .id;
    for (session, msg) in [(&id, "initial"), (&other, "other")] {
        edit(
            &state,
            session,
            "appendMessage",
            json!({"message":message(msg,"user")}),
        )
        .await
        .unwrap();
    }
    let read =
        |s: &str| std::fs::read(transcripts::transcript_path(dir.path(), s).unwrap()).unwrap();
    let before = (read(&id), read(&other));
    for method in [
        "appendMessage",
        "replaceMessages",
        "deleteMessage",
        "truncateFrom",
    ] {
        for scope in [None, Some("own")] {
            let mut input = json!({"sessionId":id});
            if let Some(scope) = scope {
                input["scope"] = json!(scope);
            }
            assert_eq!(code(call(&state, method, input).await), "PERMISSION_DENIED");
        }
    }
    for bad in [message("initial", "assistant"), message("other", "user")] {
        assert_eq!(
            code(edit(&state, &id, "appendMessage", json!({"message":bad})).await),
            "CONFLICT"
        );
        assert_eq!(
            code(
                edit(
                    &state,
                    &id,
                    "replaceMessages",
                    json!({"messages":[message("new","user"),bad]})
                )
                .await
            ),
            "CONFLICT"
        );
    }
    for key in [
        "turnId",
        "status",
        "providerReplay",
        "sessionMessage",
        "toolArgs",
        "attachments",
        "steering",
        "usage",
        "meta",
    ] {
        let mut bad = message("bad", "user");
        bad[key] = json!(true);
        assert_eq!(
            code(edit(&state, &id, "appendMessage", json!({"message":bad})).await),
            "INVALID_PARAMS"
        );
    }
    for bad in [
        message("new", "user"),
        message("second", "tool"),
        message("second", "system"),
        json!({"role":"user","content":"hi","createdAt":"bad"}),
    ] {
        assert_eq!(
            code(
                edit(
                    &state,
                    &id,
                    "replaceMessages",
                    json!({"messages":[message("new","user"),bad]})
                )
                .await
            ),
            "INVALID_PARAMS"
        );
    }
    for bad in [
        json!({}),
        json!({"keepCount":-1}),
        json!({"keepCount":0,"fromMessageId":"initial"}),
        json!({"fromMessageId":null}),
    ] {
        assert_eq!(
            code(edit(&state, &id, "truncateFrom", bad).await),
            "INVALID_PARAMS"
        );
    }
    assert_eq!(
        code(
            edit(
                &state,
                &id,
                "truncateFrom",
                json!({"fromMessageId":"other"})
            )
            .await
        ),
        "NOT_FOUND"
    );
    assert_eq!(
        edit(&state, &id, "deleteMessage", json!({"messageId":"other"}))
            .await
            .unwrap()["deleted"],
        false
    );
    state.lock().await.db.conn().execute_batch("CREATE TEMP TRIGGER fail_edit BEFORE INSERT ON messages WHEN NEW.id='fail' BEGIN SELECT RAISE(ABORT,'simulated failure'); END;").unwrap();
    assert!(edit(
        &state,
        &id,
        "replaceMessages",
        json!({"messages":[message("fail","user")]})
    )
    .await
    .is_err());
    assert!(edit(
        &state,
        &id,
        "appendMessage",
        json!({"message":message("fail","user")})
    )
    .await
    .is_err());
    sessions::begin_turn(&state.lock().await.db, &id, None, None).unwrap();
    for method in [
        "appendMessage",
        "replaceMessages",
        "deleteMessage",
        "truncateFrom",
        "delete",
        "rename",
    ] {
        assert_eq!(
            code(edit(&state, &id, method, json!({"title":"no"})).await),
            "TURN_RUNNING"
        );
    }
    assert_eq!((read(&id), read(&other)), before);
    let st = state.lock().await;
    assert!(sessions::session_has_running_turn(&st.db, &id).unwrap());
    assert_eq!(
        session_search::search(&st.db, "keyword-initial", 0)
            .unwrap()
            .hits
            .len(),
        1
    );
}
