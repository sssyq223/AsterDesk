use super::{handle_request, JsonRpcError};
use crate::{
    db::{migration_backup_path, Database, SCHEMA_VERSION},
    state::AppState,
};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;
#[path = "reminder_series_tests.rs"]
mod reminder_series_tests;

const LIST: &str = "assistant.reminderCheckIns";
const SET: &str = "assistant.setReminderCheckIn";
const FIRST: &str = "assistant-reminder:first";
const SECOND: &str = "assistant-reminder:second";

fn dir() -> tempfile::TempDir {
    tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap()
}

fn open(path: &Path) -> State {
    let mut state = AppState::open(path).unwrap();
    state.handshook = true;
    Arc::new(Mutex::new(state))
}

async fn rpc(st: &State, method: &str, input: Value) -> Result<Value, JsonRpcError> {
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_request(st.clone(), method, input, tx).await
}

async fn create(st: &State) -> String {
    let result = rpc(st, "session.create", json!({})).await.unwrap();
    let id = result["session"]["id"].as_str().unwrap();
    rpc(st, "session.assistant.register", json!({"sessionId": id}))
        .await
        .unwrap();
    id.to_owned()
}

fn message(id: &str, role: &str) -> Value {
    json!({"id":id,"role":role,"content":"remember","createdAt":"2026-01-01T00:00:00Z"})
}

async fn append(st: &State, session: &str, id: &str, role: &str) {
    rpc(
        st,
        "session.appendMessage",
        json!({"sessionId":session,"message":message(id,role)}),
    )
    .await
    .unwrap();
}

fn change(session: &str, id: &str, checked: bool, revision: i64, request: &str) -> Value {
    json!({"sessionId":session,"messageId":id,"checked":checked,"expectedRevision":revision,"requestId":request})
}

fn untouched(id: &str) -> Value {
    json!({"messageId":id,"checked":false,"revision":0,"checkedAt":0,"skipped":false,"configurable":true})
}

async fn list(st: &State, session: &str) -> Value {
    rpc(st, LIST, json!({"sessionId":session})).await.unwrap()["entries"].take()
}

#[tokio::test]
async fn upgrade_from_v39_preserves_source_and_verified_backup() {
    let dir = dir();
    let path = dir.path().join("pi.sqlite");
    let st = open(dir.path());
    let session = create(&st).await;
    append(&st, &session, FIRST, "assistant").await;
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "DROP TRIGGER IF EXISTS assistant_follow_up_chat_receipt;
                        DROP TABLE assistant_reminder_check_ins; PRAGMA user_version=39;",
        )
        .unwrap();
    drop(st);
    let st = open(dir.path());
    let backup = Connection::open(migration_backup_path(&path, 39)).unwrap();
    assert!(backup
        .prepare("SELECT * FROM assistant_reminder_check_ins")
        .is_err());
    {
        let guard = st.lock().await;
        for (conn, version) in [(&backup, 39), (guard.db.conn(), SCHEMA_VERSION)] {
            let data: (String, i64) = conn.query_row("SELECT session_id, (SELECT user_version FROM pragma_user_version) FROM messages WHERE id=?1", [FIRST], |row| Ok((row.get(0)?,row.get(1)?))).unwrap();
            assert_eq!(data, (session.clone(), version));
        }
    }
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
    assert_eq!(
        rpc(&st, SET, change(&session, FIRST, true, 0, "apply"))
            .await
            .unwrap()["outcome"],
        "applied"
    );
    drop(st);
    drop(Database::open(&path).unwrap());
    assert!(!migration_backup_path(&path, SCHEMA_VERSION).exists());
}

#[tokio::test]
async fn two_devices_conflict_cancel_and_replay_latest_snapshot_after_reopen() {
    let dir = dir();
    let st = open(dir.path());
    let session = create(&st).await;
    for id in [FIRST, SECOND] {
        append(&st, &session, id, "assistant").await;
    }
    let initial = json!([untouched(FIRST), untouched(SECOND)]);
    assert_eq!(list(&st, &session).await, initial);
    let premature = rpc(&st, SET, change(&session, SECOND, true, 1, "early"))
        .await
        .unwrap();
    assert_eq!(premature, json!({"outcome":"conflict","entries":initial}));
    let first = change(&session, FIRST, true, 0, "desktop");
    let stale = change(&session, FIRST, false, 0, "phone");
    let applied = rpc(&st, SET, first.clone()).await.unwrap();
    let at = applied["entries"][0]["checkedAt"].as_i64().unwrap();
    assert!(at > 0);
    assert_eq!(
        applied,
        json!({"outcome":"applied","entries":[{"messageId":FIRST,"checked":true,"revision":1,"checkedAt":at,"skipped":false,"configurable":true},untouched(SECOND)]})
    );
    let conflict = rpc(&st, SET, stale.clone()).await.unwrap();
    assert_eq!(
        conflict,
        json!({"outcome":"conflict","entries":applied["entries"]})
    );
    let cancel = rpc(&st, SET, change(&session, FIRST, false, 1, "cancel"))
        .await
        .unwrap();
    assert_eq!(cancel["entries"][0]["checked"], false);
    assert_eq!(cancel["entries"][0]["revision"], 2);
    let both = rpc(&st, SET, change(&session, SECOND, true, 0, "other"))
        .await
        .unwrap();
    assert_eq!(both["entries"].as_array().unwrap().len(), 2);
    drop(st);
    let st = open(dir.path());
    for retry in [first, stale] {
        assert_eq!(
            rpc(&st, SET, retry).await.unwrap(),
            json!({"outcome":"replayed","entries":both["entries"]})
        );
    }
    for mismatch in [
        change(&session, FIRST, false, 0, "desktop"),
        change(&session, FIRST, true, 2, "desktop"),
        change(&session, SECOND, true, 0, "desktop"),
    ] {
        assert_eq!(
            rpc(&st, SET, mismatch).await.unwrap_err().data.unwrap()["errorCode"],
            "IDEMPOTENCY_CONFLICT"
        );
    }
    assert_eq!(list(&st, &session).await, both["entries"]);
}

#[tokio::test]
async fn session_scoping_live_sources_and_deletion() {
    let dir = dir();
    let st = open(dir.path());
    let a = create(&st).await;
    let b = create(&st).await;
    append(&st, &a, FIRST, "assistant").await;
    append(&st, &b, SECOND, "assistant").await;
    append(&st, &a, "assistant-reminder:user", "user").await;
    append(&st, &a, "ordinary", "assistant").await;
    append(&st, &a, "Assistant-reminder:case", "assistant").await;
    append(&st, &a, "assistant-reminder:", "assistant").await;
    append(&st, &a, "assistant-reminder:removed", "assistant").await;
    rpc(
        &st,
        "session.deleteMessage",
        json!({"sessionId": a, "messageId":"assistant-reminder:removed"}),
    )
    .await
    .unwrap();
    assert_eq!(list(&st, &a).await, json!([untouched(FIRST)]));
    assert_eq!(list(&st, "missing").await, json!([]));
    st.lock().await.db.conn().execute("INSERT INTO messages(id, session_id, seq, role, created_at) VALUES('assistant-reminder:orphan', ?1, 99, 'assistant', 1)", [&a]).unwrap();
    for id in [
        SECOND,
        "assistant-reminder:user",
        "ordinary",
        "assistant-reminder:",
        "assistant-reminder:missing",
        "assistant-reminder:orphan",
    ] {
        assert!(rpc(&st, SET, change(&a, id, true, 0, "key")).await.is_err());
    }
    assert!(rpc(&st, SET, change(&a, FIRST, true, -1, "key"))
        .await
        .is_err());
    st.lock()
        .await
        .db
        .conn()
        .execute(
            "DELETE FROM messages WHERE id='assistant-reminder:orphan'",
            [],
        )
        .unwrap();
    let request = change(&a, FIRST, true, 0, "key");
    let result = rpc(&st, SET, request.clone()).await.unwrap();
    assert_eq!(result["entries"].as_array().unwrap().len(), 1);
    assert_eq!(list(&st, &b).await, json!([untouched(SECOND)]));
    assert_eq!(
        rpc(&st, SET, change(&b, SECOND, true, 0, "key"))
            .await
            .unwrap()["outcome"],
        "applied"
    );
    rpc(
        &st,
        "session.replaceMessages",
        json!({"sessionId":a,"messages":[message(FIRST,"assistant")]}),
    )
    .await
    .unwrap();
    assert_eq!(list(&st, &a).await, result["entries"]);
    assert_eq!(
        rpc(&st, SET, request.clone()).await.unwrap()["outcome"],
        "replayed"
    );
    rpc(
        &st,
        "session.deleteMessage",
        json!({"sessionId":a,"messageId":FIRST}),
    )
    .await
    .unwrap();
    assert_eq!(list(&st, &a).await, json!([]));
    assert!(rpc(&st, SET, request.clone()).await.is_err());
    append(&st, &a, FIRST, "assistant").await;
    assert_eq!(list(&st, &a).await, json!([untouched(FIRST)]));
    assert_eq!(rpc(&st, SET, request).await.unwrap()["outcome"], "applied");
    assert!(crate::sessions::delete_session(&st.lock().await.db, &a).unwrap());
    assert_eq!(list(&st, &a).await, json!([]));
    assert_eq!(list(&st, &b).await[0]["messageId"], SECOND);
    assert_eq!(
        st.lock()
            .await
            .db
            .conn()
            .query_row(
                "SELECT count(*) FROM assistant_reminder_check_ins WHERE session_id=?1",
                [&a],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn request_id_is_one_to_256_ascii_token_characters() {
    let dir = dir();
    let st = open(dir.path());
    let session = create(&st).await;
    append(&st, &session, FIRST, "assistant").await;
    for id in [
        "",
        " ",
        "inner space",
        "line\n",
        "a\u{7f}",
        "id:1",
        "a.b",
        "\u{00e9}",
        &"x".repeat(257),
    ] {
        let err = rpc(&st, SET, change(&session, FIRST, true, 0, id))
            .await
            .unwrap_err();
        assert_eq!(err.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
    for (revision, id) in [(0, "_"), (1, &"Aa0-".repeat(64)[..])] {
        assert_eq!(
            rpc(
                &st,
                SET,
                change(&session, FIRST, revision == 0, revision, id)
            )
            .await
            .unwrap()["outcome"],
            "applied"
        );
    }
}

const FOLLOW: &str = "assistant.setReminderFollowUp";
const CLAIM: &str = "assistant.claimReminderFollowUp";

async fn reminder(st: &State) -> String {
    let session = create(st).await;
    append(st, &session, FIRST, "assistant").await;
    session
}

fn intent(session: &str, action: &str, revision: i64, key: &str) -> Value {
    json!({"sessionId":session,"messageId":FIRST,"requestId":key,"expectedRevision":revision,
           "action":action,"now":100})
}

fn start(session: &str, revision: i64) -> Value {
    let mut input = intent(session, "start", revision, "enable");
    input["nextAt"] = json!(200);
    input["finalAt"] = json!(300);
    input["cutoffAt"] = json!(400);
    input
}

fn snooze(session: &str, revision: i64, next: i64) -> Value {
    let mut input = intent(session, "snooze", revision, "later");
    input["nextAt"] = json!(next);
    input
}

fn due(session: &str, revision: i64, now: i64) -> Value {
    json!({"sessionId":session,"messageId":FIRST,"expectedRevision":revision,"now":now})
}

fn policy(status: &str, next: i64, sent: u8) -> Value {
    json!({"status":status,"nextAt":next,"finalAt":300,"cutoffAt":400,"sent":sent})
}

async fn invalid(st: &State, method: &str, input: Value) {
    let err = rpc(st, method, input.clone()).await.unwrap_err();
    assert_eq!(err.data.unwrap()["errorCode"], "INVALID_PARAMS", "{input}");
}

#[tokio::test]
async fn skip_is_scoped_replayable_and_only_a_real_check_in_corrects_it() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let skip = intent(&session, "skip", 0, "skip_once");
    let res = rpc(&st, FOLLOW, skip.clone()).await.unwrap();
    assert_eq!(res["outcome"], "applied");
    assert_eq!(
        res["entries"][0],
        json!({"messageId":FIRST,"revision":1,"checked":false,"checkedAt":0,"skipped":true,"configurable":true})
    );
    drop(st);
    let st = open(dir.path());
    assert_eq!(rpc(&st, FOLLOW, skip).await.unwrap()["outcome"], "replayed");
    assert_eq!(
        rpc(&st, SET, change(&session, FIRST, true, 0, "stale"))
            .await
            .unwrap()["outcome"],
        "conflict"
    );
    invalid(&st, FOLLOW, start(&session, 1)).await;
    invalid(&st, FOLLOW, intent(&session, "skip", 1, "duplicate")).await;
    invalid(&st, SET, change(&session, FIRST, false, 1, "uncheck")).await;
    let corrected = rpc(&st, SET, change(&session, FIRST, true, 1, "done"))
        .await
        .unwrap();
    assert_eq!(corrected["entries"][0]["checked"], true);
    assert_eq!(corrected["entries"][0]["skipped"], false);
    invalid(&st, FOLLOW, intent(&session, "skip", 2, "too_late")).await;
}

#[tokio::test]
async fn skip_invalidates_a_reserved_round_even_when_the_final_slot_is_spent() {
    for now in [200, 300] {
        let dir = dir();
        let st = open(dir.path());
        let session = reminder(&st).await;
        rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
        rpc(&st, CLAIM, due(&session, 1, now)).await.unwrap();
        assert!(list(&st, &session).await[0]["pendingRound"].is_number());
        let skipped = rpc(&st, FOLLOW, intent(&session, "skip", 2, "skip_pending"))
            .await
            .unwrap();
        let row = &skipped["entries"][0];
        assert_eq!(row["revision"], 3);
        assert_eq!(row["skipped"], true);
        assert_eq!(row["checked"], false);
        assert!(row.get("pendingRound").is_none());
        assert_eq!(row["followUp"]["nextAt"], 0);
        assert_eq!(
            rpc(&st, FOLLOW, snooze(&session, 1, 250)).await.unwrap()["outcome"],
            "conflict"
        );
        assert_eq!(list(&st, &session).await[0], *row);
    }
}

#[tokio::test]
async fn reindex_accepts_recovered_chat_and_does_not_replay_legacy_claims() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap();
    let original = message(FIRST, "assistant");
    let extra = message("assistant-followup:1:first", "assistant");
    for messages in [vec![original.clone(), extra], vec![original]] {
        rpc(
            &st,
            "session.replaceMessages",
            json!({"sessionId":session,"messages":messages}),
        )
        .await
        .unwrap();
        let entries = list(&st, &session).await;
        assert_eq!(entries[0]["revision"], 2);
        assert!(entries[0].get("pendingRound").is_none());
    }
    rpc(&st, CLAIM, due(&session, 2, 300)).await.unwrap();
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "DROP TRIGGER assistant_follow_up_chat_receipt;
         UPDATE assistant_reminder_check_ins SET action='claim' WHERE revision=3;",
        )
        .unwrap();
    drop(st);
    let st = open(dir.path());
    let entries = list(&st, &session).await;
    assert_eq!(entries[0]["revision"], 3);
    assert!(entries[0].get("pendingRound").is_none());
}

#[tokio::test]
async fn follow_up_replays_file_before_index_without_duplicate_and_checks_revision() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap();
    let send = "assistant.appendReminderFollowUp";
    let id = "assistant-followup:1:first";
    let mut payload = due(&session, 2, 210);
    payload["message"] = message(id, "assistant");
    payload["message"]["status"] = json!("complete");
    {
        let state = st.lock().await;
        state.db.conn().execute_batch("CREATE TEMP TRIGGER reject_index BEFORE INSERT ON messages WHEN NEW.id='assistant-followup:1:first' BEGIN SELECT RAISE(ABORT,'simulated index failure'); END;").unwrap();
    }
    assert!(rpc(&st, send, payload.clone()).await.is_err());
    let count = |db: &crate::db::Database| {
        crate::transcripts::read_transcript(db.data_dir(), &session)
            .unwrap()
            .iter()
            .filter(|r| r.id == id)
            .count()
    };
    assert_eq!(count(&st.lock().await.db), 1);
    drop(st);
    let st = open(dir.path());
    assert_eq!(list(&st, &session).await[0]["pendingRound"], 1);
    append(&st, &session, "later", "user").await;
    st.lock()
        .await
        .db
        .conn()
        .execute(
            "INSERT INTO turns(id, session_id, started_at) VALUES('later-turn',?1,1)",
            [&session],
        )
        .unwrap();
    st.lock()
        .await
        .db
        .conn()
        .execute(
            "UPDATE messages SET turn_id='later-turn' WHERE id='later'",
            [],
        )
        .unwrap();
    let mut wrong = payload.clone();
    wrong["expectedRevision"] = json!(1);
    assert_eq!(rpc(&st, send, wrong).await.unwrap()["accepted"], false);
    let response = rpc(&st, send, payload.clone()).await.unwrap();
    assert_eq!(response["accepted"], true);
    assert_eq!(response["recovered"], true);
    assert_eq!(response["message"]["id"], id);
    assert_eq!(response["message"]["status"], "complete");
    {
        let state = st.lock().await;
        let order: (i64,i64,String) = state.db.conn().query_row("SELECT a.seq,b.seq,b.turn_id FROM messages a JOIN messages b ON a.session_id=b.session_id WHERE a.id=?1 AND b.id='later'",[id], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(order, (1, 2, "later-turn".to_string()));
    }
    assert_eq!(count(&st.lock().await.db), 1);
    assert!(list(&st, &session).await[0].get("pendingRound").is_none());
    assert_eq!(rpc(&st, send, payload).await.unwrap()["accepted"], false);
    rpc(&st, CLAIM, due(&session, 2, 300)).await.unwrap();
    let mut last = due(&session, 3, 301);
    last["message"] = message("assistant-followup:2:first", "assistant");
    last["message"]["status"] = json!("complete");
    let mut late = last.clone();
    late["now"] = json!(400);
    assert_eq!(rpc(&st, send, late).await.unwrap()["accepted"], false);
    assert_eq!(rpc(&st, send, last).await.unwrap()["accepted"], true);
    assert!(list(&st, &session).await[0].get("pendingRound").is_none());
}

#[tokio::test]
async fn reserved_follow_up_rejects_superseded_policy_and_foreign_message_id() {
    for operation in ["mute", "snooze", "skip", "foreign"] {
        let dir = dir();
        let st = open(dir.path());
        let session = reminder(&st).await;
        rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
        rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap();
        let send = "assistant.appendReminderFollowUp";
        let id = "assistant-followup:1:first";
        let mut payload = due(&session, 2, 220);
        payload["message"] = message(id, "assistant");
        payload["message"]["status"] = json!("complete");
        if operation == "foreign" {
            let other = create(&st).await;
            append(&st, &other, id, "assistant").await;
            assert!(rpc(&st, send, payload).await.is_err());
        } else {
            let mut change = if operation != "snooze" {
                intent(&session, operation, 2, "stop")
            } else {
                snooze(&session, 2, 280)
            };
            change["now"] = json!(210);
            assert_eq!(
                rpc(&st, FOLLOW, change).await.unwrap()["outcome"],
                "applied"
            );
            assert_eq!(rpc(&st, send, payload).await.unwrap()["accepted"], false);
        }
        let state = st.lock().await;
        let records = crate::transcripts::read_transcript(state.db.data_dir(), &session).unwrap();
        assert_eq!(records.len(), 1, "{operation} must not append or rename");
        assert_eq!(records[0].id, FIRST);
    }
}

#[tokio::test]
async fn reserved_follow_up_rechecks_source_and_completion_before_file_write() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap();
    let send = "assistant.appendReminderFollowUp";
    let mut payload = due(&session, 2, 210);
    payload["message"] = message("assistant-followup:1:first", "assistant");
    payload["message"]["status"] = json!("complete");
    let mut wrong = payload.clone();
    wrong["message"]["role"] = json!("user");
    assert!(rpc(&st, send, wrong).await.is_err());
    for (round, now) in [(2, 210), (1, 300)] {
        let mut wrong = payload.clone();
        wrong["message"]["id"] = json!(format!("assistant-followup:{round}:first"));
        wrong["now"] = json!(now);
        assert_eq!(rpc(&st, send, wrong).await.unwrap()["accepted"], false);
    }
    rpc(
        &st,
        "assistant.setReminderCheckIn",
        change(&session, FIRST, true, 2, "complete"),
    )
    .await
    .unwrap();
    assert_eq!(
        rpc(&st, send, payload.clone()).await.unwrap()["accepted"],
        false
    );
    st.lock()
        .await
        .db
        .conn()
        .execute("DELETE FROM messages WHERE id=?1", [FIRST])
        .unwrap();
    assert!(rpc(&st, send, payload).await.is_err());
    assert!(
        crate::transcripts::read_transcript(st.lock().await.db.data_dir(), &session)
            .unwrap()
            .iter()
            .all(|r| !r.id.starts_with("assistant-followup:"))
    );
}

#[tokio::test]
async fn follow_up_chat_receipt_survives_restart_and_message_removal() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap();
    drop(st);
    let st = open(dir.path());
    assert_eq!(list(&st, &session).await[0]["pendingRound"], 1);
    append(&st, &session, "assistant-followup:2:other", "assistant").await;
    assert_eq!(list(&st, &session).await[0]["pendingRound"], 1);
    append(&st, &session, "assistant-followup:1:first", "assistant").await;
    drop(st);
    let st = open(dir.path());
    let accepted = list(&st, &session).await;
    assert!(accepted[0].get("pendingRound").is_none());
    assert_eq!(accepted[0]["revision"], 2);
    st.lock()
        .await
        .db
        .conn()
        .execute(
            "DELETE FROM messages WHERE id='assistant-followup:1:first'",
            [],
        )
        .unwrap();
    assert_eq!(list(&st, &session).await, accepted);
    rpc(&st, CLAIM, due(&session, 2, 300)).await.unwrap();
    assert_eq!(list(&st, &session).await[0]["pendingRound"], 2);
    rpc(&st, SET, change(&session, FIRST, true, 3, "done"))
        .await
        .unwrap();
    assert!(list(&st, &session).await[0].get("pendingRound").is_none());
}

#[tokio::test]
async fn follow_up_shares_check_in_revision_and_receipts_across_restart() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let first = rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    let entries = json!([{"messageId":FIRST,"revision":1,"checked":false,"checkedAt":0,"skipped":false,"configurable":true,
                          "followUp":policy("active",200,0)}]);
    assert_eq!(first, json!({"outcome":"applied","entries":entries}));
    let stale = intent(&session, "mute", 0, "phone");
    for (method, payload) in [
        (FOLLOW, stale.clone()),
        (SET, change(&session, FIRST, true, 0, "desktop")),
    ] {
        assert_eq!(
            rpc(&st, method, payload).await.unwrap(),
            json!({"outcome":"conflict","entries":entries})
        );
    }
    for (method, payload) in [
        (FOLLOW, intent(&session, "mute", 0, "enable")),
        (FOLLOW, start(&session, 1)),
        (SET, change(&session, FIRST, false, 0, "enable")),
        (FOLLOW, intent(&session, "mute", 0, "desktop")),
    ] {
        let err = rpc(&st, method, payload).await.unwrap_err();
        assert_eq!(err.data.unwrap()["errorCode"], "IDEMPOTENCY_CONFLICT");
    }
    let mut repeated = start(&session, 1);
    repeated["requestId"] = json!("another");
    invalid(&st, FOLLOW, repeated).await;
    let muted = rpc(&st, FOLLOW, intent(&session, "mute", 1, "stop"))
        .await
        .unwrap();
    assert_eq!(muted["entries"][0]["followUp"], policy("muted", 0, 0));
    assert_eq!(muted["entries"][0]["revision"], 2);
    drop(st);
    let st = open(dir.path());
    let mut retry = start(&session, 0);
    for key in ["now", "nextAt", "finalAt", "cutoffAt"] {
        retry[key] = json!(retry[key].as_i64().unwrap() + 1000);
    }
    for payload in [retry, stale] {
        assert_eq!(
            rpc(&st, FOLLOW, payload).await.unwrap(),
            json!({"outcome":"replayed","entries":muted["entries"]})
        );
    }
    invalid(&st, FOLLOW, snooze(&session, 2, 250)).await;
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 2, 300)).await.unwrap(),
        json!({})
    );
}

#[tokio::test]
async fn claim_reserves_once_before_delivery_and_survives_reopen_and_reindex() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 0, 200)).await.unwrap(),
        json!({})
    );
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    for (rev, now) in [(0, 200), (1, 199)] {
        assert_eq!(
            rpc(&st, CLAIM, due(&session, rev, now)).await.unwrap(),
            json!({})
        );
    }
    let claim = due(&session, 1, 200);
    let (a, b) = tokio::join!(
        rpc(&st, CLAIM, claim.clone()),
        rpc(&st, CLAIM, claim.clone())
    );
    let results = [a.unwrap(), b.unwrap()];
    assert!(results.contains(&json!({"round":1,"revision":2})) && results.contains(&json!({})));
    drop(st);
    let st = open(dir.path());
    rpc(
        &st,
        "session.replaceMessages",
        json!({"sessionId":session,"messages":[message(FIRST,"assistant")]}),
    )
    .await
    .unwrap();
    assert_eq!(
        list(&st, &session).await[0]["followUp"],
        policy("active", 300, 1)
    );
    assert_eq!(list(&st, &session).await[0]["pendingRound"], 1);
    for input in [claim, due(&session, 2, 299), due(&session, 1, 300)] {
        assert_eq!(rpc(&st, CLAIM, input).await.unwrap(), json!({}));
    }
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 2, 300)).await.unwrap(),
        json!({"round":2,"revision":3})
    );
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 3, 301)).await.unwrap(),
        json!({})
    );
    assert_eq!(
        list(&st, &session).await[0]["followUp"],
        policy("finished", 0, 2)
    );
    rpc(
        &st,
        "session.deleteMessage",
        json!({"sessionId":session,"messageId":FIRST}),
    )
    .await
    .unwrap();
    assert!(rpc(&st, CLAIM, due(&session, 3, 301)).await.is_err());
    append(&st, &session, FIRST, "assistant").await;
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
}

#[tokio::test]
async fn snooze_replaces_next_slot_and_late_or_expired_claims_skip_rounds() {
    let dir = dir();
    let st = open(dir.path());
    let mut only_final = policy("finished", 0, 1);
    only_final["skippedFirst"] = json!(true);
    for (next, now, result, expected) in [
        (
            250,
            250,
            json!({"round":1,"revision":3}),
            policy("active", 300, 1),
        ),
        (
            250,
            300,
            json!({"round":2,"revision":3}),
            only_final.clone(),
        ),
        (350, 350, json!({"round":2,"revision":3}), only_final),
        (300, 400, json!({"revision":3}), policy("finished", 0, 0)),
    ] {
        let session = create(&st).await;
        append(&st, &session, FIRST, "assistant").await;
        rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
        let changed = rpc(&st, FOLLOW, snooze(&session, 1, next)).await.unwrap();
        assert_eq!(changed["entries"][0]["followUp"], policy("active", next, 0));
        assert_eq!(
            rpc(&st, CLAIM, due(&session, 2, next - 1)).await.unwrap(),
            json!({})
        );
        assert_eq!(
            rpc(&st, CLAIM, due(&session, 2, now)).await.unwrap(),
            result
        );
        assert_eq!(list(&st, &session).await[0]["followUp"], expected);
        if now == 250 {
            let mut early = snooze(&session, 3, 275);
            early["requestId"] = json!("again");
            early["now"] = json!(260);
            rpc(&st, FOLLOW, early).await.unwrap();
            assert_eq!(
                rpc(&st, CLAIM, due(&session, 4, 275)).await.unwrap(),
                json!({"round":2,"revision":5})
            );
            assert_eq!(
                list(&st, &session).await[0]["followUp"],
                policy("finished", 0, 2)
            );
        }
        assert!(crate::sessions::delete_session(&st.lock().await.db, &session).unwrap());
    }
}

#[tokio::test]
async fn check_in_finishes_policy_and_undo_does_not_restart_it() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, SET, change(&session, FIRST, true, 0, "done"))
        .await
        .unwrap();
    invalid(&st, FOLLOW, start(&session, 1)).await;
    let undo = rpc(&st, SET, change(&session, FIRST, false, 1, "undo"))
        .await
        .unwrap();
    rpc(&st, FOLLOW, start(&session, 2)).await.unwrap();
    rpc(&st, CLAIM, due(&session, 3, 200)).await.unwrap();
    assert_eq!(
        list(&st, &session).await[0]["checkedAt"],
        undo["entries"][0]["checkedAt"]
    );
    for (rev, checked, key) in [(4, true, "done2"), (5, false, "undo2")] {
        let result = rpc(&st, SET, change(&session, FIRST, checked, rev, key))
            .await
            .unwrap();
        assert_eq!(result["entries"][0]["followUp"], policy("finished", 0, 1));
        assert_eq!(
            rpc(&st, CLAIM, due(&session, rev + 1, 300)).await.unwrap(),
            json!({})
        );
    }
    let mut restart = start(&session, 6);
    restart["requestId"] = json!("restart");
    invalid(&st, FOLLOW, restart).await;
}

#[tokio::test]
async fn follow_up_strict_fields_times_and_sources() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let other = create(&st).await;
    for (method, input) in [(FOLLOW, start(&other, 0)), (CLAIM, due(&other, 0, 200))] {
        assert_eq!(
            rpc(&st, method, input).await.unwrap_err().data.unwrap()["errorCode"],
            "NOT_FOUND"
        );
    }
    for (field, value) in [
        ("action", json!("check")),
        ("extra", json!(true)),
        ("requestId", json!("bad:id")),
        ("expectedRevision", json!(-1)),
        ("now", json!(-1)),
        ("now", json!(0.5)),
        ("now", json!(null)),
        ("nextAt", json!(100)),
        ("finalAt", json!(200)),
        ("cutoffAt", json!(300)),
        ("cutoffAt", json!(86_400_101)),
        ("cutoffAt", json!(9_007_199_254_740_992i64)),
    ] {
        let mut input = start(&session, 0);
        input[field] = value;
        invalid(&st, FOLLOW, input).await;
    }
    let mut missing = start(&session, 0);
    missing.as_object_mut().unwrap().remove("now");
    invalid(&st, FOLLOW, missing).await;
    invalid(&st, FOLLOW, intent(&session, "mute", 0, "stop")).await;
    invalid(&st, FOLLOW, snooze(&session, 0, 250)).await;
    invalid(&st, CLAIM, due(&session, 0, -1)).await;
    let mut claim = due(&session, 0, 200);
    claim["requestId"] = json!("no");
    invalid(&st, CLAIM, claim).await;
    let mut check = change(&session, FIRST, true, 0, "no");
    check["now"] = json!(200);
    invalid(&st, SET, check).await;
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    for next in [100, 400] {
        invalid(&st, FOLLOW, snooze(&session, 1, next)).await;
    }
    let mut mute = intent(&session, "mute", 1, "stop");
    mute["nextAt"] = json!(null);
    invalid(&st, FOLLOW, mute).await;
    assert_eq!(list(&st, &session).await[0]["revision"], 1);
}

#[tokio::test]
async fn earlier_v40_preserves_check_in_receipt_when_policy_columns_are_added() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let input = change(&session, FIRST, false, 0, "undo");
    let old = rpc(&st, SET, input.clone()).await.unwrap();
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "DROP TRIGGER IF EXISTS assistant_follow_up_chat_receipt;
         ALTER TABLE assistant_reminder_check_ins DROP COLUMN follow_up;
         ALTER TABLE assistant_reminder_check_ins DROP COLUMN action;
         PRAGMA user_version=40;",
        )
        .unwrap();
    drop(st);
    let st = open(dir.path());
    assert_eq!(
        rpc(&st, SET, input).await.unwrap(),
        json!({"outcome":"replayed","entries":old["entries"]})
    );
    let changed = rpc(&st, FOLLOW, start(&session, 1)).await.unwrap();
    assert_eq!(changed["entries"][0]["followUp"], policy("active", 200, 0));
    assert_eq!(
        changed["entries"][0]["checkedAt"],
        old["entries"][0]["checkedAt"]
    );
}
