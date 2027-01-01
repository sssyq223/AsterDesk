use super::*;
use crate::{
    activation::{ActivationMode, ActivationScope},
    plugins::AGENT_EXPERT,
};
use std::{fs, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn binding() -> Value {
    json!({"pluginId":"demo.files","expertId":"editor","boundVersion":"v1"})
}

async fn call(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    super::super::handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

async fn create(state: &State) -> String {
    call(
        state,
        "experts.createPromptSession",
        json!({"binding":binding(),"mode":"agent"}),
    )
    .await
    .unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .into()
}

fn open(root: &std::path::Path) -> State {
    let mut st = AppState::open(root).unwrap();
    st.handshook = true;
    Arc::new(Mutex::new(st))
}

async fn setup() -> (tempfile::TempDir, State, String) {
    let dir = tempfile::tempdir().unwrap();
    let package = dir.path().join("package");
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("main.js"), "module.exports = {};").unwrap();
    fs::write(
        package.join("expert.mjs"),
        "throw new Error('must not execute');",
    )
    .unwrap();
    fs::write(
        package.join("manifest.json"),
        serde_json::to_vec(&json!({
            "schemaVersion":1,"id":"demo.files","name":"Files","version":"1.0.0",
            "main":"main.js","permissions":["agent.expert"],
            "contributes":{"experts":[{"id":"editor","label":"Editor","latest":"v1",
                "versions":{"v1":{"entry":"expert.mjs"}}}]}
        }))
        .unwrap(),
    )
    .unwrap();
    let state = open(dir.path());
    state
        .lock()
        .await
        .plugins
        .load_dev_with_grants(&package.to_string_lossy(), Some(&[AGENT_EXPERT.into()]))
        .unwrap();
    let id = create(&state).await;
    (dir, state, id)
}

fn request(id: &str, name: &str) -> Value {
    json!({"sessionId":id,"binding":binding(),"name":name})
}

async fn file(
    state: &State,
    id: &str,
    op: &str,
    name: &str,
    content: &str,
) -> Result<Value, JsonRpcError> {
    let mut params = request(id, name);
    if op == "writeFile" {
        params["content"] = json!(content);
    }
    call(state, &format!("experts.state.{op}"), params).await
}

fn error_code(result: Result<Value, JsonRpcError>) -> Value {
    result.unwrap_err().data.unwrap()["errorCode"].clone()
}

#[tokio::test]
async fn file_state_unicode_roundtrip_reopens_and_deletes_idempotently() {
    let (dir, state, id) = setup().await;
    let other = create(&state).await;
    let name = "记录📝.txt";
    let content = "Hello 世界🦀\n\0é";
    assert_eq!(
        file(&state, &id, "readFile", name, "").await.unwrap(),
        json!({"content":null})
    );
    assert_eq!(
        file(&state, &id, "writeFile", name, content).await.unwrap(),
        json!({"ok":true})
    );
    assert_eq!(
        file(&state, &id, "readFile", name, "").await.unwrap(),
        json!({"content":content})
    );
    assert_eq!(
        file(&state, &other, "readFile", name, "").await.unwrap(),
        json!({"content":null})
    );
    file(&state, &other, "writeFile", name, "other")
        .await
        .unwrap();
    assert_eq!(
        call(
            &state,
            "experts.state.batch",
            json!({"sessionId":id,"binding":binding(),
        "changes":[{"key":name,"value":"kv"}]})
        )
        .await
        .unwrap(),
        json!({"ok":true})
    );
    file(&state, &id, "writeFile", "empty", "").await.unwrap();
    drop(state);
    let state = open(dir.path());
    state.lock().await.plugins.reload_from_disk().unwrap();
    assert_eq!(
        file(&state, &id, "readFile", name, "").await.unwrap(),
        json!({"content":content})
    );
    assert_eq!(
        file(&state, &id, "readFile", "empty", "").await.unwrap(),
        json!({"content":""})
    );
    for _ in 0..2 {
        assert_eq!(
            file(&state, &id, "deleteFile", name, "").await.unwrap(),
            json!({"ok":true})
        );
    }
    assert_eq!(
        file(&state, &id, "readFile", name, "").await.unwrap(),
        json!({"content":null})
    );
    assert_eq!(
        file(&state, &other, "readFile", name, "").await.unwrap(),
        json!({"content":"other"})
    );
    assert_eq!(
        call(
            &state,
            "experts.state.read",
            json!({"sessionId":id,"binding":binding(),"key":name})
        )
        .await
        .unwrap(),
        json!({"value":"kv"})
    );
}

#[tokio::test]
async fn file_state_rejects_names_types_and_extra_fields() {
    let (_dir, state, id) = setup().await;
    for op in ["readFile", "writeFile", "deleteFile"] {
        let method = format!("experts.state.{op}");
        assert!(handles(&method));
        for name in [
            "",
            ".",
            "..",
            "../x",
            "a/b",
            "a\\b",
            "C:\\x",
            "a:stream",
            "a\0b",
            "x.",
            "x ",
            "CON.txt",
            "LPT¹",
            &"界".repeat(43),
        ] {
            assert_eq!(
                error_code(file(&state, &id, op, name, "x").await),
                "INVALID_PARAMS",
                "{op}: {name:?}"
            );
        }
        let mut valid = request(&id, "good");
        if op == "writeFile" {
            valid["content"] = json!("text");
        }
        let mut bad = Vec::new();
        for field in ["sessionId", "binding", "name"] {
            for value in [Value::Null, json!(1), json!([])] {
                let mut p = valid.clone();
                p[field] = value;
                bad.push(p);
            }
            let mut p = valid.clone();
            p.as_object_mut().unwrap().remove(field);
            bad.push(p);
        }
        for extra in ["path", "pluginId", "unexpected"] {
            let mut p = valid.clone();
            p[extra] = json!("no");
            bad.push(p);
        }
        let mut p = valid.clone();
        p["binding"] = json!(["demo.files", "editor", "v1"]);
        bad.push(p);
        let mut p = valid.clone();
        p["binding"]["extra"] = json!(true);
        bad.push(p);
        let mut p = valid.clone();
        p["binding"]["boundVersion"] = json!(1);
        bad.push(p);
        let mut p = valid.clone();
        p["sessionId"] = json!("  ");
        bad.push(p);
        if op == "writeFile" {
            for value in [Value::Null, json!(1), json!({}), json!([65])] {
                let mut p = valid.clone();
                p["content"] = value;
                bad.push(p);
            }
            let mut p = valid.clone();
            p.as_object_mut().unwrap().remove("content");
            bad.push(p);
        } else {
            let mut p = valid.clone();
            p["content"] = json!("extra");
            bad.push(p);
        }
        for p in bad {
            assert_eq!(
                error_code(call(&state, &method, p).await),
                "INVALID_PARAMS",
                "{op}"
            );
        }
    }
    assert_eq!(
        file(&state, &id, "readFile", "good", "").await.unwrap(),
        json!({"content":null})
    );
}

async fn denied(state: &State, id: &str, expected: &Value, code: &str) {
    for op in ["readFile", "writeFile", "deleteFile"] {
        let mut p = request(id, "saved");
        p["binding"] = expected.clone();
        if op == "writeFile" {
            p["content"] = json!("changed");
        }
        assert_eq!(
            error_code(call(state, &format!("experts.state.{op}"), p).await),
            code,
            "{op}"
        );
    }
}

#[tokio::test]
async fn file_state_reauthorizes_binding_scope_disable_revocation_and_version() {
    let (dir, state, id) = setup().await;
    file(&state, &id, "writeFile", "saved", "original")
        .await
        .unwrap();
    for (field, value) in [
        ("pluginId", "other"),
        ("expertId", "other"),
        ("boundVersion", "v2"),
    ] {
        let mut expected = binding();
        expected[field] = json!(value);
        denied(&state, &id, &expected, "PERMISSION_DENIED").await;
    }
    let unbound = {
        let st = state.lock().await;
        sessions::create_session(&st.db, None, None, None, None, None)
            .unwrap()
            .id
    };
    denied(&state, &unbound, &binding(), "PERMISSION_DENIED").await;
    denied(&state, "missing", &binding(), "NOT_FOUND").await;
    state
        .lock()
        .await
        .plugins
        .set_enabled("demo.files", false)
        .unwrap();
    denied(&state, &id, &binding(), "EXPERT_UNAVAILABLE").await;
    state
        .lock()
        .await
        .plugins
        .set_enabled("demo.files", true)
        .unwrap();
    state
        .lock()
        .await
        .plugins
        .set_scope(
            "demo.files",
            ActivationScope {
                mode: ActivationMode::Projects,
                projects: vec!["/elsewhere".into()],
            },
        )
        .unwrap();
    denied(&state, &id, &binding(), "EXPERT_UNAVAILABLE").await;
    state
        .lock()
        .await
        .plugins
        .set_scope("demo.files", Default::default())
        .unwrap();
    let path = dir.path().join("package/manifest.json");
    let saved = fs::read(&path).unwrap();
    let mut manifest: Value = serde_json::from_slice(&saved).unwrap();
    manifest["contributes"]["experts"][0]["latest"] = json!("v2");
    manifest["contributes"]["experts"][0]["versions"] = json!({"v2":{"entry":"expert.mjs"}});
    fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    denied(&state, &id, &binding(), "EXPERT_VERSION_STALE").await;
    fs::write(&path, saved).unwrap();
    assert_eq!(
        file(&state, &id, "readFile", "saved", "").await.unwrap(),
        json!({"content":"original"})
    );
    state
        .lock()
        .await
        .plugins
        .revoke_permissions("demo.files", vec![AGENT_EXPERT.into()])
        .unwrap();
    denied(&state, &id, &binding(), "EXPERT_UNAVAILABLE").await;
}

#[tokio::test]
async fn file_state_shares_utf8_byte_quota_with_kv_and_preserves_failed_overwrites() {
    let (_dir, state, id) = setup().await;
    call(
        &state,
        "experts.state.batch",
        json!({"sessionId":id,"binding":binding(),
        "changes":[{"key":"k","value":"x"}]}),
    )
    .await
    .unwrap();
    // One key byte and three encoded JSON bytes leave exactly this UTF-8 budget.
    let full = "界".repeat((10 * 1024 * 1024 - 4) / 3);
    assert_eq!(full.len() + 4, 10 * 1024 * 1024);
    file(&state, &id, "writeFile", "saved", &full)
        .await
        .unwrap();
    file(&state, &id, "writeFile", "saved", &full)
        .await
        .unwrap();
    assert_eq!(
        error_code(file(&state, &id, "writeFile", "saved", &format!("{full}x")).await),
        "LIMIT_EXCEEDED"
    );
    assert_eq!(
        error_code(file(&state, &id, "writeFile", "extra", "x").await),
        "LIMIT_EXCEEDED"
    );
    assert_eq!(
        file(&state, &id, "readFile", "saved", "").await.unwrap(),
        json!({"content":full})
    );
    assert_eq!(
        error_code(
            call(
                &state,
                "experts.state.batch",
                json!({"sessionId":id,"binding":binding(),
        "changes":[{"key":"k","value":"xx"}]})
            )
            .await
        ),
        "LIMIT_EXCEEDED"
    );
    call(
        &state,
        "experts.state.batch",
        json!({"sessionId":id,"binding":binding(),
        "changes":[{"key":"k","delete":true}]}),
    )
    .await
    .unwrap();
    file(&state, &id, "writeFile", "extra", "1234")
        .await
        .unwrap();
    file(&state, &id, "deleteFile", "saved", "").await.unwrap();
    call(
        &state,
        "experts.state.batch",
        json!({"sessionId":id,"binding":binding(),
        "changes":[{"key":"k","value":"restored"}]}),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn file_state_enforces_file_count_and_rejects_non_utf8_stored_bytes() {
    let (_dir, state, id) = setup().await;
    for i in 0..256 {
        file(&state, &id, "writeFile", &i.to_string(), "")
            .await
            .unwrap();
    }
    assert_eq!(
        error_code(file(&state, &id, "writeFile", "extra", "").await),
        "LIMIT_EXCEEDED"
    );
    file(&state, &id, "writeFile", "0", "replaced")
        .await
        .unwrap();
    file(&state, &id, "deleteFile", "1", "").await.unwrap();
    file(&state, &id, "writeFile", "extra", "now fits")
        .await
        .unwrap();
    {
        let st = state.lock().await;
        st.db.conn().execute("UPDATE session_expert_files SET contents = ?1 WHERE session_id = ?2 AND name = '0'",
            rusqlite::params![vec![0xff_u8], id]).unwrap();
    }
    assert_eq!(
        error_code(file(&state, &id, "readFile", "0", "").await),
        "INTERNAL"
    );
    file(&state, &id, "writeFile", "0", "valid again")
        .await
        .unwrap();
    assert_eq!(
        file(&state, &id, "readFile", "0", "").await.unwrap(),
        json!({"content":"valid again"})
    );
}
