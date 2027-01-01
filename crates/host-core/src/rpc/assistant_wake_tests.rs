use super::{handle_request, JsonRpcError};
use crate::{assistant_identity, sessions, state::AppState};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};
type State = Arc<Mutex<AppState>>;
async fn rpc(s: &State, method: &str, p: Value) -> Result<Value, JsonRpcError> {
    handle_request(s.clone(), method, p, mpsc::unbounded_channel().0).await
}
async fn setup(dir: &tempfile::TempDir) -> (State, String) {
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    app.owner_input_client = true;
    let id = sessions::create_session(&app.db, None, None, None, None, None)
        .unwrap()
        .id;
    assistant_identity::register(&app.db, &id).unwrap();
    (Arc::new(Mutex::new(app)), id)
}
async fn owner(s: &State, id: &str, mid: &str, text: &str) {
    let turn = sessions::begin_turn(&s.lock().await.db, id, None, None).unwrap();
    rpc(s, "session.appendOwnerUserMessage", json!({"sessionId":id,"turnId":turn,"ownerOrigin":"desktop-owner",
      "message":{"id":mid,"role":"user","status":"complete","content":text,"createdAt":"2027-01-01T00:00:00Z"}})).await.unwrap();
    s.lock()
        .await
        .db
        .conn()
        .execute("UPDATE turns SET status='completed' WHERE id=?1", [&turn])
        .unwrap();
}
fn publication(id: &str, c: &Value, message: &str) -> Value {
    json!({"sessionId":id,"expectedOwnerSeq":c["latestOwnerSeq"],"expectedReceiptSeq":c["ownerSeq"],"expectedHistoryRevision":c["historyRevision"],
      "message":{"id":message,"role":"assistant","status":"complete","content":"How did it go?","createdAt":"2027-01-01T00:00:00Z"}})
}
#[tokio::test]
async fn wake_publication_is_staged_once_and_never_an_owner_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    owner(&s, &id, "input", "I will tidy my desk").await;
    let c = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert!(c["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["content"] == "I will tidy my desk"));
    let p = publication(&id, &c, "assistant-wake:one");
    assert_eq!(
        rpc(&s, "session.appendWakeMessage", p.clone())
            .await
            .unwrap()["delivered"],
        true
    );
    assert_eq!(
        rpc(&s, "session.appendWakeMessage", p).await.unwrap()["delivered"],
        false
    );
    let after = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert_eq!(after["ownerSeq"], c["ownerSeq"]);
    assert_ne!(after["historyRevision"], c["historyRevision"]);
    assert_eq!(
        after["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["id"] == "assistant-wake:one")
            .count(),
        1
    );
}
#[tokio::test]
async fn newest_context_and_owner_input_fence_old_generation() {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    owner(&s, &id, "first", "I will tidy my desk").await;
    let old = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    owner(&s, &id, "done", "Already finished").await;
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &old, "assistant-wake:stale")
        )
        .await
        .unwrap()["delivered"],
        false
    );
    let latest = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert!(latest["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["content"] == "Already finished"));
    assert_ne!(latest["ownerSeq"], old["ownerSeq"]);
}
#[tokio::test]
async fn busy_or_untrusted_client_cannot_publish_and_deleted_receipt_fences() {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    owner(&s, &id, "first", "Start").await;
    let c = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    let turn = sessions::begin_turn(&s.lock().await.db, &id, None, None).unwrap();
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &c, "assistant-wake:busy")
        )
        .await
        .unwrap()["delivered"],
        false
    );
    {
        let a = s.lock().await;
        a.db.conn()
            .execute("UPDATE turns SET status='completed' WHERE id=?1", [turn])
            .unwrap();
        a.db.conn()
            .execute("DELETE FROM owner_inputs WHERE session_id=?1", [&id])
            .unwrap();
    }
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &c, "assistant-wake:deleted")
        )
        .await
        .unwrap()["delivered"],
        false
    );
    s.lock().await.owner_input_client = false;
    assert!(rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .is_err());
    assert!(rpc(
        &s,
        "session.appendWakeMessage",
        publication(&id, &c, "assistant-wake:plugin")
    )
    .await
    .is_err());
}

async fn non_owner_history(s: &State, id: &str, role: &str) {
    let message = serde_json::from_value(json!({"id":"history","role":role,
        "status":"complete","content":"Earlier context","createdAt":"2027-01-01T00:00:00Z"}))
    .unwrap();
    sessions::append_message(&s.lock().await.db, id, &message, None).unwrap();
}

async fn history_mutation_fences(role: &str, edit: bool) {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    owner(&s, &id, "input", "I will tidy my desk").await;
    non_owner_history(&s, &id, role).await;
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let original = std::fs::read_to_string(&path).unwrap();
    let before = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert!(before["ownerSeq"].as_i64().unwrap() > 0);
    assert!(before["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == "history"));
    // Simulate a transcript-only history correction. SQL mutations conservatively
    // retire all session receipts, which would hide a missing history fence.
    let changed: String = original
        .split_inclusive('\n')
        .map(|line| {
            if serde_json::from_str::<Value>(line).unwrap()["id"] == "history" {
                if edit {
                    line.replace("Earlier context", "Updated context")
                } else {
                    String::new()
                }
            } else {
                line.to_owned()
            }
        })
        .collect();
    if edit {
        assert_eq!(
            original.len(),
            changed.len(),
            "same-length edits must also fence"
        );
    } else {
        assert!(
            original.starts_with(&changed),
            "deletion changed the surviving prefix"
        );
    }
    {
        let _guard = s.lock().await;
        std::fs::write(&path, &changed).unwrap();
        sessions::invalidate_transcript_layout(&id);
    }
    let after = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert_eq!(before["ownerSeq"], after["ownerSeq"]);
    assert_eq!(before["latestOwnerSeq"], after["latestOwnerSeq"]);
    assert_ne!(before["historyRevision"], after["historyRevision"]);
    assert_eq!(
        after["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["content"] == "Updated context"),
        edit
    );
    assert!(!after["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["content"] == "Earlier context"));
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &before, "assistant-wake:stale-history")
        )
        .await
        .unwrap()["delivered"],
        false
    );
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &after, "assistant-wake:fresh-history")
        )
        .await
        .unwrap()["delivered"],
        true
    );
}

#[tokio::test]
async fn assistant_wake_deleted_assistant_history_fences_unchanged_owner_receipt() {
    history_mutation_fences("assistant", false).await;
}

#[tokio::test]
async fn assistant_wake_deleted_system_history_fences_unchanged_owner_receipt() {
    history_mutation_fences("system", false).await;
}

#[tokio::test]
async fn assistant_wake_edited_assistant_history_fences_unchanged_owner_receipt() {
    history_mutation_fences("assistant", true).await;
}

#[tokio::test]
async fn assistant_wake_edited_system_history_fences_unchanged_owner_receipt() {
    history_mutation_fences("system", true).await;
}

#[tokio::test]
async fn assistant_wake_requires_history_revision_and_rejects_stale_revision() {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    let c = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert_eq!(c["historyRevision"].as_str().unwrap().len(), 64);
    let repeated = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert_eq!(c["historyRevision"], repeated["historyRevision"]);
    let mut missing = publication(&id, &c, "assistant-wake:missing");
    missing
        .as_object_mut()
        .unwrap()
        .remove("expectedHistoryRevision");
    assert!(rpc(&s, "session.appendWakeMessage", missing).await.is_err());
    for invalid in [json!(null), json!(42), json!("")] {
        let mut p = publication(&id, &c, "assistant-wake:invalid");
        p["expectedHistoryRevision"] = invalid;
        assert!(rpc(&s, "session.appendWakeMessage", p).await.is_err());
    }
    let mut stale = publication(&id, &c, "assistant-wake:stale-revision");
    stale["expectedHistoryRevision"] = json!("0".repeat(64));
    assert_eq!(
        rpc(&s, "session.appendWakeMessage", stale).await.unwrap()["delivered"],
        false
    );
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &c, "assistant-wake:valid")
        )
        .await
        .unwrap()["delivered"],
        true
    );
}

#[tokio::test]
async fn assistant_wake_history_revision_uses_bounded_canonical_context() {
    let dir = tempfile::tempdir().unwrap();
    let (s, id) = setup(&dir).await;
    let messages: Vec<Value> = (0..130)
        .map(|i| {
            json!({
                "id":format!("history-{i}"), "role":"assistant", "status":"complete",
                "content":format!("{i}:{}", "x".repeat(13_000)), "createdAt":"2027-01-01T00:00:00Z"
            })
        })
        .collect();
    rpc(
        &s,
        "session.replaceMessages",
        json!({"sessionId":id,"messages":messages}),
    )
    .await
    .unwrap();
    let c = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    let messages = c["messages"].as_array().unwrap();
    assert!(!messages.is_empty() && messages.len() <= 100);
    assert!(serde_json::to_vec(messages).unwrap().len() <= 160_000);
    assert!(messages
        .iter()
        .all(|m| m["content"].as_str().unwrap().len() <= 12_000));
    assert_eq!(messages.last().unwrap()["id"], "history-129");
    let repeated = rpc(&s, "session.wakeContext", json!({"sessionId":id}))
        .await
        .unwrap();
    assert_eq!(c["historyRevision"], repeated["historyRevision"]);
    assert_eq!(
        rpc(
            &s,
            "session.appendWakeMessage",
            publication(&id, &c, "assistant-wake:bounded")
        )
        .await
        .unwrap()["delivered"],
        true
    );
}
