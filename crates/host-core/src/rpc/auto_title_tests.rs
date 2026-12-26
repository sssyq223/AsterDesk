use super::{handle_request, JsonRpcError};
use crate::{sessions, state::AppState};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn setup() -> (tempfile::TempDir, State) {
    let dir = tempfile::tempdir().unwrap();
    let mut st = AppState::open(dir.path()).unwrap();
    st.handshook = true;
    (dir, Arc::new(Mutex::new(st)))
}

async fn call(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

async fn create(state: &State, params: Value) -> String {
    call(state, "session.create", params).await.unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn append(state: &State, id: &str, role: &str, text: &str, mut extra: Value) {
    extra["id"] = json!(uuid::Uuid::new_v4().to_string());
    extra["createdAt"] = json!("2026-01-01T00:00:00Z");
    extra["role"] = json!(role);
    extra["content"] = json!(text);
    let message = serde_json::from_value(extra).unwrap();
    sessions::append_message(&state.lock().await.db, id, &message, None).unwrap();
}

fn request(id: &str) -> Value {
    json!({"pluginId":"test.title", "sessionId":id, "projectPath":null})
}

fn update(id: &str, expected: &str, title: &str) -> Value {
    let mut input = request(id);
    input["expectedTitle"] = json!(expected);
    input["title"] = json!(title);
    input
}

const READ: &str = "plugin.session.autoTitleContext";
const WRITE: &str = "plugin.session.setAutoTitle";
const DERIVE: &str = "session.deriveTitle";
const SUMMARY: &str = "session.applyGeneratedTitle";

async fn protected(state: &State, id: &str, expected: &str) {
    assert_eq!(call(state, READ, request(id)).await.unwrap(), Value::Null);
    let write = update(id, expected, "late");
    assert_eq!(
        call(state, WRITE, write).await.unwrap(),
        json!({"updated":false})
    );
    for method in [DERIVE, SUMMARY] {
        let input = json!({"id":id,"title":"late","expectedTitle":expected});
        assert_eq!(
            call(state, method, input).await.unwrap(),
            json!({"ok":false})
        );
    }
}

async fn listed(state: &State, id: &str) -> Value {
    let list = call(state, "session.list", json!({})).await.unwrap();
    list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id)
        .unwrap()
        .clone()
}

#[tokio::test]
async fn bounded_first_turn_only_and_single_generated_winner() {
    let (_dir, state) = setup();
    let id = create(&state, json!({"providerId":"p","modelId":"m"})).await;
    let write = update(&id, "New task", "Generated");
    assert_eq!(call(&state, READ, request(&id)).await.unwrap(), Value::Null);
    assert_eq!(
        call(&state, WRITE, write.clone()).await.unwrap()["updated"],
        false
    );
    append(&state, &id, "system", "secret", json!({})).await;
    append(
        &state,
        &id,
        "user",
        &"🌏".repeat(1001),
        json!({"attachments":[{"kind":"image","name":"secret","ref":"private"}]}),
    )
    .await;
    append(&state, &id, "tool", "secret", json!({"toolName":"Read"})).await;
    append(
        &state,
        &id,
        "assistant",
        "private",
        json!({"parentToolCallId":"task"}),
    )
    .await;
    append(
        &state,
        &id,
        "assistant",
        "   ",
        json!({"thinking":"secret"}),
    )
    .await;
    append(
        &state,
        &id,
        "assistant",
        &"界".repeat(501),
        json!({"thinking":"secret"}),
    )
    .await;
    append(&state, &id, "user", "second", json!({})).await;
    let context = call(&state, READ, request(&id)).await.unwrap();
    assert_eq!(
        context,
        json!({"sessionId":id,"expectedTitle":"New task",
        "modelKey":"p/m","userPrompt":"🌏".repeat(1000),"assistantReply":"界".repeat(500)})
    );
    for invalid in [" ", "a\nb", "a\rb", "a\tb", "a\u{2028}b", &"界".repeat(81)] {
        let error = call(&state, WRITE, update(&id, "New task", invalid))
            .await
            .unwrap_err();
        assert_eq!(error.code, 1002);
    }
    let stale = update(&id, " New task", "stale");
    assert_eq!(call(&state, WRITE, stale).await.unwrap()["updated"], false);
    let valid = update(&id, "New task", &"🌏".repeat(80));
    assert_eq!(
        call(&state, WRITE, valid).await.unwrap(),
        json!({"updated":true})
    );
    assert_eq!(call(&state, WRITE, write).await.unwrap()["updated"], false);
    protected(&state, &id, &"🌏".repeat(80)).await;
}

#[tokio::test]
async fn never_advances_past_the_first_user_or_borrows_a_later_reply() {
    let (_dir, state) = setup();
    for (text, fields) in [
        ("  ", json!({})),
        ("private", json!({"parentToolCallId":"a"})),
        ("internal", json!({"agentName":"nested"})),
    ] {
        let id = create(&state, json!({})).await;
        append(&state, &id, "user", text, fields).await;
        append(&state, &id, "user", "second", json!({})).await;
        assert_eq!(call(&state, READ, request(&id)).await.unwrap(), Value::Null);
        let write = update(&id, "New task", "late");
        assert_eq!(call(&state, WRITE, write).await.unwrap()["updated"], false);
        assert_eq!(listed(&state, &id).await["title"], "New task");
    }
    let id = create(&state, json!({})).await;
    append(&state, &id, "user", "first", json!({})).await;
    append(&state, &id, "user", "next", json!({})).await;
    append(&state, &id, "assistant", "second reply", json!({})).await;
    assert_eq!(
        call(&state, READ, request(&id)).await.unwrap(),
        json!({"sessionId":id,"expectedTitle":"New task","userPrompt":"first"})
    );
}

#[tokio::test]
async fn project_binding_is_required_and_rechecked_after_move() {
    let (dir, state) = setup();
    let id = create(&state, json!({})).await;
    append(&state, &id, "user", "first", json!({})).await;
    let input = update(&id, "New task", "New label");
    for method in [READ, WRITE] {
        let mut invalid = input.clone();
        invalid.as_object_mut().unwrap().remove("projectPath");
        assert_eq!(
            call(&state, method, invalid.clone())
                .await
                .unwrap_err()
                .code,
            1002
        );
        invalid["projectPath"] = json!(true);
        assert_eq!(call(&state, method, invalid).await.unwrap_err().code, 1002);
    }
    assert!(!call(&state, READ, request(&id)).await.unwrap().is_null());
    let moved = call(
        &state,
        "session.moveProject",
        json!({"sessionId":id,"projectPath":dir.path()}),
    )
    .await
    .unwrap();
    let mut bound = input.clone();
    bound["projectPath"] = moved["session"]["projectPath"].clone();
    let mut other = input.clone();
    other["projectPath"] = json!(format!("{} ", bound["projectPath"].as_str().unwrap()));
    for stale in [input, other] {
        assert_eq!(
            call(&state, READ, stale.clone()).await.unwrap(),
            Value::Null
        );
        assert_eq!(call(&state, WRITE, stale).await.unwrap()["updated"], false);
    }
    assert_eq!(
        call(&state, READ, bound.clone()).await.unwrap()["userPrompt"],
        "first"
    );
    assert_eq!(call(&state, WRITE, bound).await.unwrap()["updated"], true);
}

#[tokio::test]
async fn explicit_names_and_same_text_manual_renames_win_even_for_placeholders() {
    let (_dir, state) = setup();
    for method in ["create", "session.rename", "plugin.session.rename"] {
        let options = if method == "create" {
            json!({"title":"New task"})
        } else {
            json!({})
        };
        let id = create(&state, options).await;
        append(&state, &id, "user", "A prompt", json!({})).await;
        if method != "create" {
            assert!(!call(&state, READ, request(&id)).await.unwrap().is_null());
            let params =
                json!({"pluginId":"p","scope":"all","sessionId":id,"id":id,"title":"New task"});
            call(&state, method, params).await.unwrap();
        }
        protected(&state, &id, "New task").await;
        assert_eq!(listed(&state, &id).await["title"], "New task");
    }
}

#[tokio::test]
async fn first_prompt_fallback_stays_default_and_summary_does_not_reorder() {
    let (_dir, state) = setup();
    let id = create(
        &state,
        json!({"title":"Nouvelle tâche","defaultTitle":true}),
    )
    .await;
    let derive = json!({"id":id,"title":"Prompt","expectedTitle":"Nouvelle tâche"});
    assert_eq!(
        call(&state, DERIVE, derive.clone()).await.unwrap()["ok"],
        true
    );
    assert_eq!(call(&state, SUMMARY, derive).await.unwrap()["ok"], false);
    append(&state, &id, "user", "Prompt", json!({})).await;
    let before = listed(&state, &id).await;
    assert_eq!(
        call(&state, READ, request(&id)).await.unwrap()["expectedTitle"],
        "Prompt"
    );
    let summary = json!({"id":id,"title":"New task","expectedTitle":"Prompt"});
    assert_eq!(
        call(&state, DERIVE, summary.clone()).await.unwrap()["ok"],
        false
    );
    assert_eq!(call(&state, SUMMARY, summary).await.unwrap()["ok"], true);
    protected(&state, &id, "New task").await;
    let after = listed(&state, &id).await;
    assert_eq!(after["title"], "New task");
    assert_eq!(after["updatedAt"], before["updatedAt"]);

    let lazy = create(&state, json!({})).await;
    append(&state, &lazy, "user", " A  \n prompt ", json!({})).await;
    assert_eq!(listed(&state, &lazy).await["title"], "A prompt");
    let write = update(&lazy, "A prompt", "New task");
    assert_eq!(call(&state, WRITE, write).await.unwrap()["updated"], true);
    assert_eq!(listed(&state, &lazy).await["title"], "New task");
}

#[tokio::test]
async fn protected_session_kinds_are_not_candidates() {
    let (_dir, state) = setup();
    for kind in [
        "cli",
        "private",
        "remote",
        "assistant",
        "retired",
        "deleted",
        "side",
        "legacy",
        "opt-out",
    ] {
        let input = if kind == "opt-out" {
            json!({"defaultTitle":false})
        } else {
            json!({})
        };
        let id = create(&state, input).await;
        append(&state, &id, "user", "private", json!({})).await;
        {
            let st = state.lock().await;
            let db = &st.db;
            match kind {
                "assistant" => crate::assistant_identity::register(db, &id).unwrap(),
                "retired" => db
                    .kv_set(crate::assistant_identity::restart::RETIRED, &id, &json!({}))
                    .unwrap(),
                "opt-out" => (),
                _ => {
                    let column = match kind {
                        "deleted" => "deleted_at",
                        "side" => "side_ask_parent_json",
                        "legacy" => "title_source",
                        _ => "source",
                    };
                    db.conn()
                        .execute(
                            &format!("UPDATE sessions SET {column}=?1 WHERE id=?2"),
                            [kind, &id],
                        )
                        .unwrap();
                }
            }
        }
        protected(&state, &id, "New task").await;
    }
    let id = create(&state, json!({})).await;
    append(&state, &id, "user", "original", json!({})).await;
    let fork = call(
        &state,
        "session.fork",
        json!({"sessionId":id,"title":"New task"}),
    )
    .await
    .unwrap();
    protected(&state, fork["session"]["id"].as_str().unwrap(), "New task").await;
    let imported = call(&state, "plugin.session.import", json!({
        "pluginId":"test.title", "source":"external", "externalId":"external-1", "title":"New task",
        "createdAt":"2026-01-01T00:00:00Z", "updatedAt":"2026-01-01T00:00:01Z",
        "messages":[{"role":"user","content":"imported","createdAt":"2026-01-01T00:00:00Z"}]
    })).await.unwrap();
    protected(&state, imported["sessionId"].as_str().unwrap(), "New task").await;
}
