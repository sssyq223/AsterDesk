use super::{handle_request, JsonRpcError};
use crate::{sessions, state::AppState, transcripts};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

fn create_turn(app: &AppState) -> (String, String) {
    let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
    let turn = sessions::begin_turn(&app.db, &session.id, None, None).unwrap();
    (session.id, turn)
}

fn setup(dir: &tempfile::TempDir) -> (State, String, String) {
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let (session, turn) = create_turn(&app);
    (Arc::new(Mutex::new(app)), session, turn)
}

async fn append(
    state: &State,
    session: &str,
    turn: &str,
    id: &str,
    role: &str,
    status: &str,
) -> Result<Value, JsonRpcError> {
    handle_request(
        state.clone(),
        "session.appendMessage",
        json!({
            "sessionId": session, "turnId": turn,
            "message": {
                "id": id, "role": role, "content": "hello", "status": status,
                "createdAt": "2026-01-01T00:00:00Z"
            }
        }),
        mpsc::unbounded_channel().0,
    )
    .await
}

#[tokio::test]
async fn receipt_uses_the_durable_id_once_per_session_even_after_remapping() {
    let dir = tempfile::tempdir().unwrap();
    let (state, first, turn) = setup(&dir);
    let (second, other_turn) = create_turn(&*state.lock().await);
    let remapped = format!("{second}:input");
    for (session, turn, expected) in [
        (first, turn, "input".to_owned()),
        (second, other_turn, remapped),
    ] {
        let insert = append(&state, &session, &turn, "input", "user", "complete");
        assert_eq!(
            insert.await.unwrap(),
            json!({"ok": true, "insertedUserMessageId": expected})
        );
        let replay = append(&state, &session, &turn, "input", "user", "complete");
        assert_eq!(replay.await.unwrap(), json!({"ok": true}));
        let rows = transcripts::read_transcript(dir.path(), &session).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, expected);
    }
}

#[tokio::test]
async fn assistant_insert_settlement_and_tool_append_have_no_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (state, session, turn) = setup(&dir);
    for (id, role, status) in [
        ("reply", "assistant", "streaming"),
        ("reply", "assistant", "complete"),
        ("tool", "tool", "complete"),
    ] {
        let result = append(&state, &session, &turn, id, role, status)
            .await
            .unwrap();
        assert_eq!(result, json!({"ok": true}));
    }
    let rows = transcripts::read_transcript(dir.path(), &session).unwrap();
    assert_eq!(rows.len(), 2);
}

#[tokio::test]
async fn index_failure_after_transcript_write_returns_an_error_not_a_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (state, session, turn) = setup(&dir);
    state
        .lock()
        .await
        .db
        .conn()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON messages
         BEGIN SELECT RAISE(ABORT, 'test index failure'); END;",
        )
        .unwrap();
    let result = append(&state, &session, &turn, "input", "user", "complete").await;
    let error = result.unwrap_err();
    assert_eq!(error.code, 1000);
    assert!(error.message.contains("test index failure"));
    assert_eq!(
        transcripts::read_transcript(dir.path(), &session)
            .unwrap()
            .len(),
        1
    );
}

async fn owner_rpc(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

#[tokio::test]
async fn owner_inputs_are_atomic_and_not_backfilled() {
    let dir = tempfile::tempdir().unwrap();
    let app = AppState::open(dir.path()).unwrap();
    let state = Arc::new(Mutex::new(app));
    owner_rpc(
        &state,
        "app.handshake",
        json!({"protocolVersion":super::PROTOCOL_VERSION,"clientName":"pi-host"}),
    )
    .await
    .unwrap();
    let (session, turn) = create_turn(&*state.lock().await);
    let params = json!({"sessionId":session,"turnId":turn,"ownerOrigin":"desktop-owner",
        "message":{"id":"owner-1","role":"user","content":"hello","status":"complete","createdAt":"2026-01-01T00:00:00Z"}});
    let first = owner_rpc(&state, "session.appendOwnerUserMessage", params.clone())
        .await
        .unwrap();
    assert_eq!(first["insertedUserMessageId"], "owner-1");
    assert!(
        owner_rpc(&state, "session.appendOwnerUserMessage", params.clone())
            .await
            .unwrap()["insertedUserMessageId"]
            .is_null()
    );
    let listed = owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session}),
    )
    .await
    .unwrap();
    assert_eq!(listed["inputs"].as_array().unwrap().len(), 1);
    assert_eq!(listed["inputs"][0]["turnId"], turn);
    assert_eq!(listed["inputs"][0]["ownerOrigin"], "desktop-owner");
    append(&state, &session, &turn, "generic", "user", "complete")
        .await
        .unwrap();
    let mut generic = params.clone();
    generic["message"]["id"] = json!("generic");
    assert!(owner_rpc(&state, "session.appendOwnerUserMessage", generic)
        .await
        .unwrap()["insertedUserMessageId"]
        .is_null());
    state.lock().await.db.conn().execute_batch("CREATE TEMP TRIGGER fail_owner BEFORE INSERT ON owner_inputs BEGIN SELECT RAISE(ABORT,'injected provenance failure'); END;").unwrap();
    let before =
        std::fs::read(transcripts::transcript_path(dir.path(), &session).unwrap()).unwrap();
    let mut failed = params.clone();
    failed["message"]["id"] = json!("failed");
    assert!(owner_rpc(&state, "session.appendOwnerUserMessage", failed)
        .await
        .is_err());
    assert_eq!(
        std::fs::read(transcripts::transcript_path(dir.path(), &session).unwrap()).unwrap(),
        before
    );
    let count: i64 = state
        .lock()
        .await
        .db
        .conn()
        .query_row("SELECT count(*) FROM messages WHERE id='failed'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
    state
        .lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER fail_owner")
        .unwrap();
    let mut retry = params;
    retry["message"]["id"] = json!("failed");
    assert_eq!(
        owner_rpc(&state, "session.appendOwnerUserMessage", retry)
            .await
            .unwrap()["insertedUserMessageId"],
        "failed"
    );
}

async fn owner_fixture() -> (tempfile::TempDir, State, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(Mutex::new(AppState::open(dir.path()).unwrap()));
    owner_rpc(
        &state,
        "app.handshake",
        json!({"protocolVersion":super::PROTOCOL_VERSION,"clientName":"pi-host"}),
    )
    .await
    .unwrap();
    let (session, turn) = create_turn(&*state.lock().await);
    (dir, state, session, turn)
}
fn owner_params(session: &str, turn: &str, id: &str) -> Value {
    json!({"sessionId":session,"turnId":turn,"ownerOrigin":"remote-owner","message":{"id":id,"role":"user","content":"owner text","status":"complete","createdAt":"2026-01-01T00:00:00Z"}})
}

#[tokio::test]
async fn owner_inputs_validate_and_retire_history() {
    let (dir, state, session, turn) = owner_fixture().await;
    let params = owner_params(&session, &turn, "one");
    for (key, value) in [
        ("role", json!("assistant")),
        ("sessionMessage", json!({})),
        ("turnId", json!("other")),
        ("replay", json!(true)),
        ("automation", json!(true)),
    ] {
        let mut bad = params.clone();
        bad["message"][key] = value;
        assert!(
            owner_rpc(&state, "session.appendOwnerUserMessage", bad)
                .await
                .is_err(),
            "{key}"
        );
    }
    for (key, value) in [
        ("ownerOrigin", json!("mobile-owner")),
        ("turnId", json!(" ")),
        ("turnId", json!("missing")),
    ] {
        let mut bad = params.clone();
        bad[key] = value;
        assert!(
            owner_rpc(&state, "session.appendOwnerUserMessage", bad)
                .await
                .is_err(),
            "{key}"
        );
    }
    for (key, value) in [
        ("limit", json!(0)),
        ("limit", json!(201)),
        ("limit", json!(1.5)),
        ("limit", Value::Null),
        ("afterSeq", json!(-1)),
        ("afterSeq", json!("1")),
    ] {
        let mut bad = json!({"sessionId":session});
        bad[key] = value;
        assert!(
            owner_rpc(&state, "session.listOwnerInputs", bad)
                .await
                .is_err(),
            "{key}"
        );
    }
    owner_rpc(&state, "session.appendOwnerUserMessage", params.clone())
        .await
        .unwrap();
    owner_rpc(
        &state,
        "session.appendOwnerUserMessage",
        owner_params(&session, &turn, "two"),
    )
    .await
    .unwrap();
    let first = owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session,"limit":1}),
    )
    .await
    .unwrap();
    let seq = first["inputs"][0]["seq"].as_i64().unwrap();
    assert_eq!(first["inputs"][0]["messageId"], "one");
    let second = owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session,"afterSeq":seq}),
    )
    .await
    .unwrap();
    assert_eq!(second["inputs"][0]["messageId"], "two");
    assert!(second["inputs"][0]["seq"].as_i64().unwrap() > seq);
    assert_eq!(second["inputs"][0].as_object().unwrap().len(), 5);
    // Content changes invalidate the digest and permanently retire enrollment.
    let path = transcripts::transcript_path(dir.path(), &session).unwrap();
    let original = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, original.replacen("owner text", "other text", 1)).unwrap();
    let changed = owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session}),
    )
    .await
    .unwrap();
    assert_eq!(changed["inputs"].as_array().unwrap().len(), 1);
    std::fs::write(&path, original).unwrap();
    assert_eq!(
        owner_rpc(
            &state,
            "session.listOwnerInputs",
            json!({"sessionId":session})
        )
        .await
        .unwrap()["inputs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // Even metadata-only edits retire ALL session attestations conservatively.
    append(&state, &session, &turn, "untrusted", "user", "complete")
        .await
        .unwrap();
    state
        .lock()
        .await
        .db
        .conn()
        .execute("UPDATE messages SET seq=seq+100 WHERE id='untrusted'", [])
        .unwrap();
    assert!(owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session})
    )
    .await
    .unwrap()["inputs"]
        .as_array()
        .unwrap()
        .is_empty());
    owner_rpc(
        &state,
        "session.appendOwnerUserMessage",
        owner_params(&session, &turn, "three"),
    )
    .await
    .unwrap();
    state
        .lock()
        .await
        .db
        .conn()
        .execute("DELETE FROM messages WHERE id='untrusted'", [])
        .unwrap();
    assert!(owner_rpc(
        &state,
        "session.listOwnerInputs",
        json!({"sessionId":session})
    )
    .await
    .unwrap()["inputs"]
        .as_array()
        .unwrap()
        .is_empty());
    state
        .lock()
        .await
        .db
        .conn()
        .execute("DELETE FROM messages WHERE id='three'", [])
        .unwrap();
    assert!(owner_rpc(
        &state,
        "session.appendOwnerUserMessage",
        owner_params(&session, &turn, "three")
    )
    .await
    .unwrap()["insertedUserMessageId"]
        .is_null());
}

#[tokio::test]
async fn owner_inputs_private_gate_and_restart_replace() {
    let (dir, state, session, turn) = owner_fixture().await;
    let params = owner_params(&session, &turn, "durable");
    owner_rpc(&state, "session.appendOwnerUserMessage", params.clone())
        .await
        .unwrap();
    {
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let other = Arc::new(Mutex::new(app));
        assert!(owner_rpc(
            &other,
            "session.listOwnerInputs",
            json!({"sessionId":session})
        )
        .await
        .is_err());
        // A later handshake cannot elevate a generic/plugin identity.
        owner_rpc(
            &other,
            "app.handshake",
            json!({"protocolVersion":super::PROTOCOL_VERSION,"clientName":"pi-host"}),
        )
        .await
        .unwrap();
        assert!(owner_rpc(&other, "session.appendOwnerUserMessage", params)
            .await
            .is_err());
    }
    drop(state);
    let reopened = Arc::new(Mutex::new(AppState::open(dir.path()).unwrap()));
    owner_rpc(
        &reopened,
        "app.handshake",
        json!({"protocolVersion":super::PROTOCOL_VERSION,"clientName":"pi-host"}),
    )
    .await
    .unwrap();
    assert_eq!(
        owner_rpc(
            &reopened,
            "session.listOwnerInputs",
            json!({"sessionId":session})
        )
        .await
        .unwrap()["inputs"][0]["messageId"],
        "durable"
    );
    let messages = transcripts::read_transcript(dir.path(), &session).unwrap();
    assert!(!messages.is_empty());
    crate::sessions::replace_messages(&reopened.lock().await.db, &session, &[]).unwrap();
    assert!(owner_rpc(
        &reopened,
        "session.listOwnerInputs",
        json!({"sessionId":session})
    )
    .await
    .unwrap()["inputs"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn owner_inputs_failed_first_append_is_retryable() {
    let (dir, state, session, turn) = owner_fixture().await;
    let path = transcripts::transcript_path(dir.path(), &session).unwrap();
    assert!(!path.exists());
    state.lock().await.db.conn().execute_batch("CREATE TEMP TRIGGER fail_owner BEFORE INSERT ON owner_inputs BEGIN SELECT RAISE(ABORT,'first failure'); END;").unwrap();
    let params = owner_params(&session, &turn, "retry-first");
    assert!(
        owner_rpc(&state, "session.appendOwnerUserMessage", params.clone())
            .await
            .is_err()
    );
    assert!(!path.exists());
    for table in ["messages", "owner_inputs", "owner_input_seen_ids"] {
        let count: i64 = state
            .lock()
            .await
            .db
            .conn()
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "{table}");
    }
    state
        .lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER fail_owner")
        .unwrap();
    assert_eq!(
        owner_rpc(&state, "session.appendOwnerUserMessage", params)
            .await
            .unwrap()["insertedUserMessageId"],
        "retry-first"
    );
    assert_eq!(
        owner_rpc(
            &state,
            "session.listOwnerInputs",
            json!({"sessionId":session})
        )
        .await
        .unwrap()["inputs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
