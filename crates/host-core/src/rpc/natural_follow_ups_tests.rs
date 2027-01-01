use super::*;
use crate::state::AppState;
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
async fn tick(state: &State, id: &str) -> Value {
    rpc(
        state,
        "session.tickNaturalFollowUps",
        json!({"sessionId":id,"questionText":"How is that thing going? Just asking once."}),
    )
    .await
}

async fn error(state: &State, method: &str, params: Value) -> JsonRpcError {
    super::super::handle_request(
        state.clone(),
        method,
        params,
        tokio::sync::mpsc::unbounded_channel().0,
    )
    .await
    .unwrap_err()
}
fn count(db: &crate::db::Database, table: &str) -> i64 {
    db.conn()
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}
#[tokio::test]
async fn natural_retired_public_controls_refuse_both_enable_paths() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    for method in [
        "session.setNaturalFollowUpEnabled",
        "session.setFollowUpAuthorization",
    ] {
        assert!(error(
            &state,
            method,
            json!({"sessionId":id,"enabled":true,"expectedRevision":0})
        )
        .await
        .message
        .contains("retired"));
    }
    let snapshot = rpc(
        &state,
        "session.naturalFollowUpSnapshot",
        json!({"sessionId":id}),
    )
    .await;
    assert_eq!(snapshot["enabled"], false);
    assert_eq!(snapshot["nextCheckAt"], Value::Null);
    assert_eq!(tick(&state, &id).await["messages"], json!([]));
}
#[tokio::test]
async fn natural_retired_direct_tick_does_not_extract_or_consume_input() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    // Model the pre-upgrade consent without using a now-retired public enable API.
    {
        let app = state.lock().await;
        crate::db::follow_up_authorizations::set(app.db.conn(), &id, 0, true).unwrap();
    }
    for (n, text) in ["I plan to tidy my desk.", "我明天准备读书。", "改到后天。"]
        .iter()
        .enumerate()
    {
        append(&state, &id, &format!("source-{n}"), text, true).await;
    }
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    {
        let app = state.lock().await;
        app.db
            .conn()
            .execute(
                "UPDATE owner_inputs SET created_at=?1",
                [crate::db::now_ms() - 1_900_000],
            )
            .unwrap();
        crate::db::follow_up_cursors::register_input(app.db.conn(), &id).unwrap();
    }
    for _ in 0..2 {
        let result = tick(&state, &id).await;
        assert_eq!(result["messages"], json!([]));
        assert_eq!(result["items"], json!([]));
        assert_eq!(result["enabled"], false);
        assert_eq!(result["nextCheckAt"], Value::Null);
    }
    assert_eq!(
        rpc(&state, "session.listDueFollowUps", json!({})).await["items"],
        json!([])
    );
    let app = state.lock().await;
    for table in [
        "assistant_follow_up_commits",
        "assistant_follow_up_candidates",
        "assistant_natural_follow_ups",
        "assistant_natural_follow_up_deliveries",
        "assistant_natural_follow_up_budget",
        "assistant_follow_up_cursors",
    ] {
        assert_eq!(count(&app.db, table), 0, "{table}");
    }
    assert_eq!(count(&app.db, "owner_inputs"), 3);
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}
async fn seed_legacy(state: &State, id: &str) {
    {
        let app = state.lock().await;
        crate::db::follow_up_authorizations::set(app.db.conn(), id, 0, true).unwrap();
    }
    append(state, id, "old-source", "I plan to tidy my desk.", true).await;
    append(state, id, "pending-source", "我明天准备读书。", true).await;
    rpc(state, "session.appendMessage", json!({"sessionId":id,"message":{"id":"historical-question","role":"assistant","status":"complete","content":"How is that going?","createdAt":"2026-12-30T18:00:00Z"}})).await;
    let app = state.lock().await;
    let conn = app.db.conn();
    // A faithful durable historical proposal/delivery plus a second pending item.
    conn.execute("INSERT INTO assistant_follow_up_commits(session_id,commit_id,authorization_revision,authorization_after_seq,request_json,response_json,through_seq,cursor_revision) SELECT ?1,'legacy',1,0,'{}','{}',max(seq),1 FROM owner_inputs WHERE session_id=?1", [id]).unwrap();
    for (message, item, status) in [
        ("old-source", "asked-item", "asked"),
        ("pending-source", "pending-item", "waiting"),
    ] {
        conn.execute("INSERT INTO assistant_follow_up_candidates(id,session_id,commit_id,authorization_revision,authorization_after_seq,source_seq,quote,summary) SELECT ?1,?2,'legacy',1,0,i.seq,m.text,'legacy summary' FROM owner_inputs i JOIN messages m ON m.id=i.message_id WHERE i.message_id=?3", rusqlite::params![item,id,message]).unwrap();
        conn.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id) SELECT c.id,c.session_id,1,c.source_seq,c.quote,c.summary,?2,o.created_at,1,9223372036854775807,?3 FROM assistant_follow_up_candidates c JOIN owner_inputs o ON o.seq=c.source_seq WHERE c.id=?1",rusqlite::params![item,status,format!("legacy-{item}")]).unwrap();
        conn.execute("INSERT INTO assistant_natural_follow_up_evidence(item_id,source_seq,quote,created_at) SELECT id,source_seq,quote,created_at FROM assistant_natural_follow_ups WHERE id=?1",[item]).unwrap();
    }
    conn.execute_batch("INSERT INTO assistant_natural_follow_up_deliveries(item_id,message_id,delivered_at) VALUES('asked-item','historical-question',1); INSERT INTO assistant_natural_follow_up_budget(delivered_at,local_date,time_zone) VALUES(1,'1970-01-01','legacy');").unwrap();
}
fn assert_retired_history(db: &crate::db::Database, id: &str) {
    assert!(
        !crate::db::follow_up_authorizations::get(db.conn(), id)
            .unwrap()
            .enabled
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT status,revision FROM assistant_natural_follow_ups WHERE id='pending-item'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
        ("cancelled".into(), 1)
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT status,revision FROM assistant_natural_follow_ups WHERE id='asked-item'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
        ("asked".into(), 0)
    );
    for (table, expected) in [
        ("assistant_follow_up_candidates", 2),
        ("assistant_natural_follow_up_evidence", 2),
        ("assistant_natural_follow_up_deliveries", 1),
        ("assistant_natural_follow_up_budget", 1),
        ("owner_inputs", 2),
        ("assistant_follow_up_cursors", 0),
    ] {
        assert_eq!(count(db, table), expected, "{table}");
    }
}
#[tokio::test]
async fn natural_retired_direct_tick_cancels_pending_keeps_history_idempotently() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    seed_legacy(&state, &id).await;
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    for _ in 0..2 {
        assert_eq!(tick(&state, &id).await["messages"], json!([]));
        assert_retired_history(&state.lock().await.db, &id);
    }
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}
#[tokio::test]
async fn natural_retired_v48_upgrade_backs_up_and_preserves_history_on_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    seed_legacy(&state, &id).await;
    let path = crate::transcripts::transcript_path(dir.path(), &id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    state
        .lock()
        .await
        .db
        .conn()
        .pragma_update(None, "user_version", 48)
        .unwrap();
    drop(state);
    let db_path = dir.path().join("pi.sqlite");
    for _ in 0..2 {
        let (state, _) = setup(&dir).await;
        assert_retired_history(&state.lock().await.db, &id);
        assert_eq!(tick(&state, &id).await["messages"], json!([]));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let backup =
        rusqlite::Connection::open(crate::db::migration_backup_path(&db_path, 48)).unwrap();
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        48
    );
    assert_eq!(
        backup
            .query_row(
                "SELECT status FROM assistant_natural_follow_ups WHERE id='pending-item'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "waiting"
    );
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
async fn natural_retired_failed_v49_upgrade_rolls_back_and_retries_from_backup() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = setup(&dir).await;
    seed_legacy(&state, &id).await;
    {
        let app = state.lock().await;
        app.db.conn().execute_batch("CREATE TRIGGER fail_retirement BEFORE UPDATE ON assistant_natural_follow_ups WHEN OLD.status='waiting' BEGIN SELECT RAISE(ABORT,'retirement failed'); END; PRAGMA user_version=48;").unwrap();
    }
    drop(state);
    assert!(AppState::open(dir.path()).is_err());
    let path = dir.path().join("pi.sqlite");
    let conn = rusqlite::Connection::open(&path).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        48
    );
    assert!(conn
        .query_row(
            "SELECT enabled FROM assistant_follow_up_authorizations WHERE session_id=?1",
            [&id],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
    assert_eq!(
        conn.query_row(
            "SELECT status FROM assistant_natural_follow_ups WHERE id='pending-item'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "waiting"
    );
    assert!(crate::db::migration_backup_path(&path, 48).exists());
    conn.execute_batch("DROP TRIGGER fail_retirement").unwrap();
    drop(conn);
    let (state, _) = setup(&dir).await;
    assert_retired_history(&state.lock().await.db, &id);
}
