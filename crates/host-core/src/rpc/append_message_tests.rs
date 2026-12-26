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
