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
            "UPDATE owner_inputs SET created_at=?2 WHERE session_id=?1 AND seq>COALESCE((SELECT last_processed_seq FROM assistant_follow_up_cursors WHERE session_id=?1),0)",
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
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "waiting");
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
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

#[test]
fn natural_follow_up_tomorrow_closed_parser_regression() {
    for text in [
        "我明天准备整理书桌。",
        "我准备明天整理书桌。",
        "我明天打算整理书桌。",
        "我打算明天整理书桌。",
        "I plan to tidy my desk tomorrow.",
    ] {
        assert_eq!(
            parse(text),
            Some(if text.starts_with('I') {
                "tidy my desk"
            } else {
                "整理书桌"
            }),
            "{text}"
        );
    }
    for text in [
        "我明天不准备整理书桌。",
        "她明天准备整理书桌。",
        "我明天准备整理书桌。日志",
        "引用：我明天准备整理书桌。",
        "I plan to tidy my desk tomorrow. log",
        "我准备明天去医院。",
        "我明天I plan to tidy my desk.",
        "我明天我准备读书。",
    ] {
        assert!(parse(text).is_none(), "{text}");
    }
}

#[tokio::test]
async fn natural_follow_up_tomorrow_ordered_chat_reschedule_cancel_complete() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    append(&state, &id, "pre-enable", "我明天准备整理书桌。", true).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "plan", "我明天准备整理书桌。", true).await;
    append(&state, &id, "chat", "What is two plus two?", true).await;
    due(&state, &id, 700_000).await;
    let first = tick(&state, &id).await;
    assert_eq!(first["items"].as_array().unwrap().len(), 1);
    assert_eq!(first["items"][0]["quote"], "我明天准备整理书桌。");
    assert_eq!(first["items"][0]["status"], "waiting");
    let original = first["items"][0]["targetDate"].as_str().unwrap().to_owned();
    assert!(first["items"][0]["timeZone"].is_string());
    assert!(
        first["items"][0]["windowEndsAt"].as_i64().unwrap()
            > first["items"][0]["dueAt"].as_i64().unwrap()
    );
    append(&state, &id, "reschedule", "改到后天。", true).await;
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
    due(&state, &id, 700_000).await;
    let revised = tick(&state, &id).await;
    assert!(revised["items"][0]["targetDate"].as_str().unwrap() > original.as_str());
    assert_eq!(revised["items"][0]["quote"], "我明天准备整理书桌。");
    append(&state, &id, "cancel", "取消了。", true).await;
    append(&state, &id, "after-cancel", "Thanks", true).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "cancelled");
    append(
        &state,
        &id,
        "second-plan",
        "I plan to tidy my desk tomorrow.",
        true,
    )
    .await;
    append(&state, &id, "complete", "我已经完成了。", true).await;
    append(&state, &id, "after-complete", "Ordinary chat", true).await;
    due(&state, &id, 700_000).await;
    let complete = tick(&state, &id).await;
    assert_eq!(complete["items"][0]["status"], "completed");
    assert_eq!(complete["messages"], json!([]));
    assert_eq!(complete["rateLimit"]["dailyLimit"], 1);
    drop(state);
    let (state, _) = setup(&dir).await;
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
}

#[tokio::test]
async fn natural_follow_up_correction_evidence_edit_revokes_and_does_not_backscan() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "plan", "我准备明天读书。", true).await;
    append(&state, &id, "reschedule", "改到后天。", true).await;
    append(&state, &id, "third-party", "他已经完成了。", true).await;
    due(&state, &id, 700_000).await;
    let waiting = tick(&state, &id).await;
    assert_eq!(waiting["items"][0]["status"], "waiting");
    assert_eq!(waiting["items"][0]["revision"], 1);
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let original = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, original.replace("改到后天", "改到明天")).unwrap();
    let revoked = tick(&state, &id).await;
    assert_eq!(revoked["messages"], json!([]));
    assert_eq!(revoked["items"], json!([]));
    assert_eq!(revoked["enabled"], false);
    assert_eq!(revoked["rateLimit"]["deliveredToday"], 0);
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":revoked["revision"]}),
    )
    .await;
    assert_eq!(tick(&state, &id).await["items"], json!([]));
}

#[tokio::test]
async fn natural_follow_up_ordered_pagination_exact_controls_and_terminal_asked() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "plan", "我明天打算整理书桌。", true).await;
    for n in 0..34 {
        append(
            &state,
            &id,
            &format!("chat-{n}"),
            "今天的天空是蓝色的。",
            true,
        )
        .await;
    }
    append(&state, &id, "reschedule", "改到明天。", true).await;
    append(&state, &id, "no-op", "他已经完成了。", true).await;
    append(&state, &id, "complete", "已经完成。", true).await;
    due(&state, &id, 700_000).await;
    let page = tick(&state, &id).await;
    assert_eq!(page["items"][0]["status"], "waiting");
    assert_eq!(page["messages"], json!([]));
    assert!(page["nextCheckAt"].as_i64().unwrap() > crate::db::now_ms());
    let terminal = tick(&state, &id).await;
    assert_eq!(terminal["items"][0]["status"], "completed");
    assert_eq!(terminal["messages"], json!([]));
    for (n, text) in ["不做了。", "已经完成了。", "已经做完了。"]
        .into_iter()
        .enumerate()
    {
        append(
            &state,
            &id,
            &format!("next-{n}"),
            "I plan to read a book tomorrow.",
            true,
        )
        .await;
        append(&state, &id, &format!("control-{n}"), text, true).await;
        due(&state, &id, 700_000).await;
        assert_eq!(
            tick(&state, &id).await["items"][0]["status"],
            if n == 0 { "cancelled" } else { "completed" }
        );
    }
    append(&state, &id, "asked-plan", "我准备明天读书。", true).await;
    due(&state, &id, 700_000).await;
    let waiting = tick(&state, &id).await;
    {
        let app = state.lock().await;
        app.db
            .conn()
            .execute(
                "UPDATE assistant_natural_follow_ups SET status='asked' WHERE id=?1",
                [waiting["items"][0]["id"].as_str().unwrap()],
            )
            .unwrap();
    }
    append(&state, &id, "asked-correction", "改到后天。", true).await;
    due(&state, &id, 700_000).await;
    assert_eq!(tick(&state, &id).await["items"][0]["status"], "asked");
}

#[tokio::test]
async fn natural_follow_up_snapshot_exports_due_offset_without_changing_zone_guard() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "plan", "我明天准备整理书桌。", true).await;
    due(&state, &id, 700_000).await;
    let view = tick(&state, &id).await;
    let due_at = view["items"][0]["dueAt"].as_i64().unwrap();
    let expected = chrono::DateTime::from_timestamp_millis(due_at)
        .unwrap()
        .with_timezone(&chrono::Local)
        .format("%:z")
        .to_string();
    assert_eq!(view["items"][0]["timeZone"], expected);
    let app = state.lock().await;
    let internal = store::items(app.db.conn(), &id, 1).unwrap().remove(0);
    let fingerprint = schedule::local_zone().unwrap();
    #[cfg(windows)]
    assert!(fingerprint.starts_with("Windows:"));
    assert_eq!(internal.time_zone.as_deref(), Some(fingerprint.as_str()));
    assert!(schedule::eligible(&internal, due_at));
    let mut presented = internal.clone();
    presented.time_zone = Some(expected);
    assert!(!schedule::eligible(&presented, due_at));
    app.db.conn().execute("UPDATE assistant_natural_follow_ups SET time_zone='unsupported-prior-zone' WHERE id=?1",[&internal.id]).unwrap();
    let paused = snapshot(&app.db, &id).unwrap();
    assert_eq!(paused["items"][0]["timeZone"], "unsupported-prior-zone");
    assert_eq!(paused["items"][0]["dueAt"], due_at);
    assert_eq!(paused["nextCheckAt"], Value::Null);
    let paused_internal = store::items(app.db.conn(), &id, 1).unwrap().remove(0);
    assert!(!schedule::eligible(&paused_internal, due_at));
}

#[tokio::test]
async fn natural_follow_up_timely_correction_on_second_page_precedes_cutoff_expiration() {
    use chrono::{Local, TimeZone};
    let at = |day, h, m| {
        Local
            .with_ymd_and_hms(2026, 12, day, h, m, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    };
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    rpc(
        &state,
        "session.setNaturalFollowUpEnabled",
        json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
    )
    .await;
    append(&state, &id, "plan", "我明天准备整理书桌。", true).await;
    {
        let app = state.lock().await;
        app.db
            .conn()
            .execute("UPDATE owner_inputs SET created_at=?1", [at(29, 10, 0)])
            .unwrap();
        cursors::register_input(app.db.conn(), &id).unwrap();
        processing::process(&app.db, &id, &auth::get(app.db.conn(), &id).unwrap()).unwrap();
    }
    for n in 0..32 {
        append(
            &state,
            &id,
            &format!("chat-{n}"),
            "今天的天空是蓝色的。",
            true,
        )
        .await;
    }
    append(&state, &id, "correction", "改到明天。", true).await;
    let app = state.lock().await;
    app.db.conn().execute("UPDATE owner_inputs SET created_at=?2 WHERE session_id=?1 AND seq>(SELECT last_processed_seq FROM assistant_follow_up_cursors WHERE session_id=?1)",params![id,at(30,20,59)]).unwrap();
    cursors::register_input(app.db.conn(), &id).unwrap();
    let args = || Tick {
        session_id: id.clone(),
        question_text: "How is that thing going? Just asking once.".into(),
    };
    let first = tick_at(&app.db, args(), at(30, 21, 1)).unwrap();
    assert_eq!(first["items"][0]["status"], "waiting");
    assert_eq!(first["messages"], json!([]));
    let second = tick_at(&app.db, args(), at(30, 21, 1)).unwrap();
    assert_eq!(second["items"][0]["status"], "waiting");
    assert_eq!(second["items"][0]["targetDate"], "2026-12-31");
    assert_eq!(second["items"][0]["dueAt"], at(31, 18, 0));
    assert_eq!(second["messages"], json!([]));
}

#[tokio::test]
async fn natural_follow_up_edited_pending_correction_revokes_on_both_receipt_read_paths() {
    for through_page in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (state, id) = setup(&dir).await;
        rpc(
            &state,
            "session.setNaturalFollowUpEnabled",
            json!({"sessionId":id,"enabled":true,"expectedRevision":0}),
        )
        .await;
        append(&state, &id, "plan", "我准备读书。", true).await;
        due(&state, &id, 1_900_000).await;
        {
            let app = state.lock().await;
            processing::process(&app.db, &id, &auth::get(app.db.conn(), &id).unwrap()).unwrap();
        }
        append(&state, &id, "correction", "改到明天。", true).await;
        due(&state, &id, 700_000).await;
        let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, text.replace("改到明天", "改到后天")).unwrap();
        if !through_page {
            let app = state.lock().await;
            let seq = app
                .db
                .conn()
                .query_row("SELECT max(seq) FROM owner_inputs", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap();
            let tx = app.db.conn().unchecked_transaction().unwrap();
            assert!(sessions::owner_inputs::validated_plain_texts(
                &app.db,
                &id,
                &std::collections::HashSet::from([seq])
            )
            .unwrap()
            .is_empty());
            tx.commit().unwrap();
            assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
        }
        let result = tick(&state, &id).await;
        assert_eq!(result["enabled"], false);
        assert_eq!(result["messages"], json!([]));
        assert_eq!(result["items"], json!([]));
        assert_eq!(result["rateLimit"]["deliveredToday"], 0);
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
}
