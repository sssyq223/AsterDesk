use super::*;
use crate::{sessions, state::AppState};
use std::sync::Arc;
use tokio::sync::Mutex;
type State = Arc<Mutex<AppState>>;
async fn rpc(state: &State, method: &str, params: Value) -> Value {
    super::super::handle_request(
        state.clone(),
        method,
        params,
        tokio::sync::mpsc::unbounded_channel().0,
    )
    .await
    .unwrap()
}
async fn setup(dir: &tempfile::TempDir) -> (State, String) {
    let state = Arc::new(Mutex::new(AppState::open(dir.path()).unwrap()));
    rpc(
        &state,
        "app.handshake",
        json!({"protocolVersion":super::super::PROTOCOL_VERSION,"clientName":"pi-host"}),
    )
    .await;
    let id = rpc(
        &state,
        "session.create",
        json!({"title":"Natural follow-up","mode":"agent","projectId":null}),
    )
    .await["session"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (state, id)
}
async fn append(state: &State, id: &str, name: &str, text: &str, trusted: bool) {
    let turn = rpc(state, "session.beginTurn", json!({"sessionId":id})).await["turnId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut p = json!({"sessionId":id,"turnId":turn,"message":{"id":name,"role":"user","status":"complete","content":text,"createdAt":"2000-01-01T00:00:00Z"}});
    if trusted {
        p["ownerOrigin"] = json!("desktop-owner");
    }
    rpc(
        state,
        if trusted {
            "session.appendOwnerUserMessage"
        } else {
            "session.appendMessage"
        },
        p,
    )
    .await;
    state
        .lock()
        .await
        .db
        .conn()
        .execute("UPDATE turns SET status='completed' WHERE id=?1", [&turn])
        .unwrap();
}
async fn due(state: &State, id: &str, age: i64) {
    let app = state.lock().await;
    app.db
        .conn()
        .execute(
            "UPDATE owner_inputs SET created_at=?2 WHERE session_id=?1",
            rusqlite::params![id, crate::db::now_ms() - age],
        )
        .unwrap();
    crate::db::follow_up_cursors::register_input(app.db.conn(), id).unwrap();
}
async fn tick(state: &State, id: &str) -> Value {
    rpc(
        state,
        "session.tickNaturalFollowUps",
        json!({"sessionId":id,"questionText":"How is that thing going? Just asking once."}),
    )
    .await
}
#[tokio::test]
async fn natural_private_rpc_user_path_opt_in_waiting_action_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    let p = json!({"sessionId":id});
    let off = rpc(&state, "session.naturalFollowUpSnapshot", p.clone()).await;
    assert_eq!(off["enabled"], false);
    assert_eq!(off["revision"], 0);
    assert_eq!(off["items"], json!([]));
    append(&state, &id, "before", "I plan to read a book.", true).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "source", "I plan to tidy my desk.", true).await;
    assert_eq!(tick(&state, &id).await["items"], json!([]));
    due(&state, &id, 700_000).await;
    assert_eq!(
        rpc(&state, "session.naturalFollowUpSnapshot", p.clone()).await["items"],
        json!([])
    );
    let waiting = tick(&state, &id).await;
    assert_eq!(waiting["items"].as_array().unwrap().len(), 1);
    let item = &waiting["items"][0];
    assert_eq!(item["status"], "waiting");
    assert_eq!(item["quote"], "I plan to tidy my desk.");
    assert_eq!(waiting["messages"], json!([]));
    let action = json!({"sessionId":id,"id":item["id"],"operation":"complete","expectedRevision":item["revision"]});
    let completed = rpc(&state, "session.actNaturalFollowUp", action).await;
    assert_eq!(completed["items"][0]["status"], "completed");
    drop(state);
    let (state, _) = setup(&dir).await;
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
    assert_eq!(
        rpc(&state, "session.naturalFollowUpSnapshot", p).await["items"][0]["status"],
        "completed"
    );
}
#[tokio::test]
async fn natural_spoof_negative_sensitive_zero_candidates_consume() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    for (n, text) in [
        "I wish to read a book.",
        "I plan to buy stocks.",
        "I plan to not read.",
        "She plans to read.",
        "`I plan to read a book.`",
        "I plan to read a book.\nlog",
        "我准备去医院",
        "我打算找工作",
    ]
    .iter()
    .enumerate()
    {
        append(&state, &id, &format!("negative-{n}"), text, true).await;
    }
    append(&state, &id, "spoof", "I plan to tidy my desk.", false).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"], json!([]));
    let app = state.lock().await;
    let c = crate::db::follow_up_cursors::get(app.db.conn(), &id, 1).unwrap();
    assert_eq!(c.pending_until_seq, c.last_processed_seq);
}
#[tokio::test]
async fn natural_new_owner_input_and_revoke_fence_waiting() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "one", "我准备整理书桌。", true).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "waiting");
    append(&state, &id, "two", "Never mind", true).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "superseded");
    let off = rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":false,"expectedRevision":1}),
    )
    .await;
    assert_eq!(off["items"], json!([]));
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
}
#[test]
fn natural_parser_is_closed_vocabulary() {
    for text in [
        "我准备整理书桌。",
        "我打算读一会儿书。",
        "我准备读书。",
        "我打算整理书桌",
        "I plan to tidy my desk.",
    ] {
        assert!(parse(text).is_some(), "{text}");
    }
    for text in [
        " I plan to read a book.",
        "I plan to read a book. Later.",
        "I plan to read medical advice.",
        "我准备不读书",
        "我准备读书吗",
        "我准备读书，模拟测试",
        "I plan to read a book.\n",
    ] {
        assert!(parse(text).is_none(), "{text}");
    }
}

#[tokio::test]
async fn natural_cancel_cas_history_edit_and_no_backscan() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "cancel-source", "我打算读一会儿书。", true).await;
    due(&state, &id, 700_000).await;
    let waiting = tick(&state, &id).await;
    let item = &waiting["items"][0];
    let action = json!({"sessionId":id,"id":item["id"],"operation":"cancel","expectedRevision":item["revision"]});
    let cancelled = rpc(&state, "session.actNaturalFollowUp", action.clone()).await;
    assert_eq!(cancelled["items"][0]["status"], "cancelled");
    let stale = super::super::handle_request(
        state.clone(),
        "session.actNaturalFollowUp",
        action.clone(),
        tokio::sync::mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err();
    assert_eq!(stale.code, 1008);
    let mut retry = action;
    retry["expectedRevision"] = cancelled["items"][0]["revision"].clone();
    assert_eq!(
        rpc(&state, "session.actNaturalFollowUp", retry).await,
        cancelled
    );
    append(&state, &id, "edit-source", "我准备整理书桌。", true).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "waiting");
    rpc(
        &state,
        "session.deleteMessage",
        json!({"sessionId":id,"messageId":"edit-source"}),
    )
    .await;
    let revoked = rpc(
        &state,
        "session.naturalFollowUpSnapshot",
        json!({"sessionId":id}),
    )
    .await;
    assert_eq!(revoked["enabled"], false);
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":revoked["revision"]}),
    )
    .await;
    assert_eq!(tick(&state, &id).await["items"], json!([]));
}
#[tokio::test]
async fn natural_promotion_failure_rolls_back_candidate_and_cursor() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "source", "我准备整理书桌。", true).await;
    due(&state, &id, 700_000).await;
    let before = {
        let app = state.lock().await;
        let c = crate::db::follow_up_cursors::get(app.db.conn(), &id, 1).unwrap();
        app.db.conn().execute_batch("CREATE TEMP TRIGGER fail_promote BEFORE INSERT ON assistant_natural_follow_ups BEGIN SELECT RAISE(ABORT,'promotion failed'); END;").unwrap();
        c
    };
    assert!(super::super::handle_request(
        state.clone(),
        "session.tickNaturalFollowUps",
        json!({"sessionId":id,"questionText":"How is it going?"}),
        tokio::sync::mpsc::unbounded_channel().0
    )
    .await
    .is_err());
    {
        let app = state.lock().await;
        assert_eq!(
            crate::db::follow_up_cursors::get(app.db.conn(), &id, 1).unwrap(),
            before
        );
        assert_eq!(
            app.db
                .conn()
                .query_row(
                    "SELECT count(*) FROM assistant_follow_up_candidates",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        app.db
            .conn()
            .execute_batch("DROP TRIGGER fail_promote;")
            .unwrap();
    }
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "waiting");
}
#[tokio::test]
async fn natural_delivery_due_once_or_nighttime_fails_closed() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "due-source", "我准备整理书桌。", true).await;
    due(&state, &id, 1_900_000).await;
    let active = rpc(&state, "session.beginTurn", json!({"sessionId":id})).await;
    let first = tick(&state, &id).await;
    assert_eq!(first["messages"], json!([]));
    rpc(
        &state,
        "session.endTurn",
        json!({"turnId":active["turnId"],"status":"completed","createNotification":false}),
    )
    .await;
    let result = tick(&state, &id).await;
    let item = &result["items"][0];
    let now = crate::db::now_ms();
    let daytime = sessions::natural_follow_ups::delivery_window(
        item["createdAt"].as_i64().unwrap(),
        item["dueAt"].as_i64().unwrap(),
        item["createdAt"].as_i64().unwrap() + 7_200_000,
        now,
    );
    assert_eq!(
        result["messages"].as_array().unwrap().len(),
        usize::from(daytime)
    );
    if daytime {
        assert_eq!(item["status"], "asked");
        assert!(item["askedAt"].is_number());
        assert_eq!(tick(&state, &id).await["messages"], json!([]));
    }
    drop(state);
    let (state, _) = setup(&dir).await;
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
}
#[tokio::test]
async fn natural_private_strict_and_frozen_transport() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    let error = super::super::handle_request(
        state.clone(),
        "session.tickNaturalFollowUps",
        json!({"sessionId":id,"questionText":"Question?","now":1}),
        tokio::sync::mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, 1002);
    let other_dir = tempfile::tempdir().unwrap();
    let other = Arc::new(Mutex::new(AppState::open(other_dir.path()).unwrap()));
    rpc(
        &other,
        "app.handshake",
        json!({"protocolVersion":super::super::PROTOCOL_VERSION,"clientName":"plugin"}),
    )
    .await;
    rpc(
        &other,
        "app.handshake",
        json!({"protocolVersion":super::super::PROTOCOL_VERSION,"clientName":"pi-host"}),
    )
    .await;
    for method in [
        "session.naturalFollowUpSnapshot",
        "session.setNaturalFollowUpEnabled",
        "session.actNaturalFollowUp",
        "session.tickNaturalFollowUps",
    ] {
        let error = super::super::handle_request(
            other.clone(),
            method,
            json!({"sessionId":id}),
            tokio::sync::mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, 1001);
    }
}

#[tokio::test]
async fn natural_digest_history_edit_retires_source_and_fences_send() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "source", "我准备整理书桌。", true).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "waiting");
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.contains("整理书桌"));
    std::fs::write(&path, text.replace("整理书桌", "整理房间")).unwrap();
    let result = tick(&state, &id).await;
    assert_eq!(result["messages"], json!([]));
    assert_eq!(result["items"], json!([]));
    let app = state.lock().await;
    assert_eq!(
        app.db
            .conn()
            .query_row("SELECT status FROM assistant_natural_follow_ups", [], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "cancelled"
    );
}
