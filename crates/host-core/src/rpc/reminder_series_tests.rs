use super::*;

#[path = "reminder_settings_tests.rs"]
mod reminder_settings_tests;

const POLICIES: &str = "assistant.reminderSeriesPolicies";
const EDIT: &str = "assistant.setReminderSeriesPolicy";
const ENROLL: &str = "assistant.enrollReminderSeries";
const DELIVERED: i64 = 2_000;
const NEXT: i64 = DELIVERED + 30 * 60_000;
const FINAL: i64 = DELIVERED + 110 * 60_000;
const CUTOFF: i64 = DELIVERED + 120 * 60_000;

fn edit(session: &str, key: &str, revision: i64, enabled: bool) -> Value {
    json!({"sessionId":session,"seriesId":"wake-up","requestId":key,"expectedRevision":revision,
        "enabled":enabled,"fromDueAt":1000,"timeZone":"Asia/Shanghai"})
}

fn enroll(session: &str) -> Value {
    json!({"sessionId":session,"seriesId":"wake-up","expectedRevision":1,"messageId":FIRST,
        "dueAt":1000,"deliveredAt":DELIVERED,"now":DELIVERED,"timeZone":"Asia/Shanghai"})
}

async fn policies(st: &State, session: &str) -> Value {
    let mut snapshot = rpc(st, POLICIES, json!({"sessionId":session}))
        .await
        .unwrap();
    assert_eq!(snapshot["configurable"], true);
    snapshot["policies"].take()
}

async fn apply(st: &State, input: Value, outcome: &str) {
    assert_eq!(
        rpc(st, EDIT, input).await.unwrap(),
        json!({"outcome":outcome})
    );
}

async fn enrollment(st: &State, input: Value, applied: bool) {
    assert_eq!(
        rpc(st, ENROLL, input).await.unwrap(),
        json!({"applied":applied})
    );
}

#[tokio::test]
async fn upgrade_v40_preserves_feedback_and_backup() {
    let dir = dir();
    let path = dir.path().join("pi.sqlite");
    let version = 40;
    let st = open(dir.path());
    let session = reminder(&st).await;
    rpc(&st, FOLLOW, start(&session, 0)).await.unwrap();
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "DROP INDEX idx_reminder_enrollments;
            ALTER TABLE assistant_reminder_check_ins DROP COLUMN grant_request_id;
            DROP TABLE assistant_reminder_series; PRAGMA user_version=40;",
        )
        .unwrap();
    drop(st);
    let st = open(dir.path());
    let backup = Connection::open(migration_backup_path(&path, version)).unwrap();
    assert!(backup
        .prepare("SELECT * FROM assistant_reminder_series")
        .is_err());
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        40
    );
    assert_eq!(
        st.lock()
            .await
            .db
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    assert_eq!(
        list(&st, &session).await[0]["followUp"],
        policy("active", 200, 0)
    );
    apply(&st, edit(&session, "grant", 0, true), "applied").await;
    drop(st);
    let st = open(dir.path());
    assert_eq!(
        policies(&st, &session).await,
        json!([{"seriesId":"wake-up","revision":1,"enabled":true,"fromDueAt":1000,"timeZone":"Asia/Shanghai",
                "settings":{"rounds":2,"firstMinutes":30,"finalMinutes":110,"cutoffMinutes":120}}])
    );
    enrollment(&st, enroll(&session), false).await;
    apply(&st, edit(&session, "off", 1, false), "applied").await;
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 1, 200)).await.unwrap()["round"],
        1
    );
}

#[tokio::test]
async fn series_cas_replay_tombstone_and_reenable_after_restart() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let grant = edit(&session, "grant", 0, true);
    let revoke = edit(&session, "off", 1, false);
    let future = edit(&session, "future", 2, true);
    apply(&st, future.clone(), "conflict").await;
    assert_eq!(policies(&st, &session).await, json!([]));
    apply(&st, grant.clone(), "applied").await;
    apply(&st, edit(&session, "stale", 0, false), "conflict").await;
    invalid(&st, EDIT, edit(&session, "overwrite", 1, true)).await;
    let mut mismatch = revoke.clone();
    mismatch["fromDueAt"] = json!(2000);
    invalid(&st, EDIT, mismatch).await;
    apply(&st, revoke.clone(), "applied").await;
    drop(st);
    let st = open(dir.path());
    apply(&st, grant.clone(), "replayed").await;
    apply(&st, future, "replayed").await;
    let mut reused = grant;
    reused["timeZone"] = json!("UTC");
    assert_eq!(
        rpc(&st, EDIT, reused).await.unwrap_err().data.unwrap()["errorCode"],
        "IDEMPOTENCY_CONFLICT"
    );
    assert_eq!(
        policies(&st, &session).await,
        json!([{"seriesId":"wake-up","revision":2,"enabled":false,"fromDueAt":1000,"timeZone":"Asia/Shanghai"}])
    );
    let mut input = enroll(&session);
    input["expectedRevision"] = json!(2);
    enrollment(&st, input.clone(), false).await;
    apply(&st, edit(&session, "fresh", 2, true), "applied").await;
    apply(&st, revoke, "replayed").await;
    enrollment(&st, enroll(&session), false).await;
    input["expectedRevision"] = json!(3);
    enrollment(&st, input, true).await;
}

#[tokio::test]
async fn enrollment_requires_fresh_matching_source_and_untouched_feedback() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    enrollment(&st, enroll(&session), false).await;
    apply(&st, edit(&session, "grant", 0, true), "applied").await;
    for (field, value) in [
        ("expectedRevision", json!(0)),
        ("seriesId", json!("other")),
        ("timeZone", json!("UTC")),
        ("dueAt", json!(999)),
        ("dueAt", json!(DELIVERED + 1)),
        ("now", json!(DELIVERED - 1)),
        ("now", json!(CUTOFF)),
    ] {
        let mut input = enroll(&session);
        input[field] = value;
        enrollment(&st, input, false).await;
    }
    for (field, value) in [
        ("seriesId", json!("x_y")),
        ("requestId", json!("a:b")),
        ("timeZone", json!("../UTC")),
        ("expectedRevision", json!(-1)),
        ("fromDueAt", json!(0.5)),
        ("extra", json!(false)),
    ] {
        let mut input = edit(&session, "other", 1, false);
        input[field] = value;
        invalid(&st, EDIT, input).await;
    }
    invalid(&st, POLICIES, json!({"sessionId":session,"extra":1})).await;
    for (field, value) in [
        ("now", json!(-1)),
        ("dueAt", json!(1.2)),
        ("deliveredAt", json!(i64::MAX)),
        ("extra", json!(true)),
    ] {
        let mut input = enroll(&session);
        input[field] = value;
        invalid(&st, ENROLL, input).await;
    }
    let other = create(&st).await;
    assert!(rpc(&st, ENROLL, enroll(&other)).await.is_err());
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
    rpc(&st, SET, change(&session, FIRST, false, 0, "undo"))
        .await
        .unwrap();
    enrollment(&st, enroll(&session), false).await;
    append(&st, &session, SECOND, "assistant").await;
    let mut late = enroll(&session);
    late["messageId"] = json!(SECOND);
    late["now"] = json!(CUTOFF - 1);
    enrollment(&st, late, true).await;
}

#[tokio::test]
async fn revoke_invalidates_pending_append_and_claim_across_reindex_and_restart() {
    for (round, now) in [(1, NEXT), (2, FINAL)] {
        let dir = dir();
        let st = open(dir.path());
        let session = reminder(&st).await;
        apply(&st, edit(&session, "grant", 0, true), "applied").await;
        enrollment(&st, enroll(&session), true).await;
        enrollment(&st, enroll(&session), false).await;
        assert_eq!(
            list(&st, &session).await,
            json!([{"messageId":FIRST,"revision":1,"checked":false,"checkedAt":0,"skipped":false,"configurable":true,
            "followUp":{"status":"active","nextAt":NEXT,"finalAt":FINAL,"cutoffAt":CUTOFF,"sent":0,"timeZone":"Asia/Shanghai"}}])
        );
        assert_eq!(
            rpc(&st, CLAIM, due(&session, 1, now)).await.unwrap(),
            json!({"round":round,"revision":2})
        );
        rpc(
            &st,
            "session.replaceMessages",
            json!({"sessionId":session,"messages":[message(FIRST,"assistant")]}),
        )
        .await
        .unwrap();
        drop(st);
        let st = open(dir.path());
        assert_eq!(list(&st, &session).await[0]["pendingRound"], round);
        apply(&st, edit(&session, "stop", 1, false), "applied").await;
        let after = list(&st, &session).await;
        assert_eq!(after[0]["revision"], 3);
        assert_eq!(after[0]["followUp"]["status"], "finished");
        assert!(after[0].get("pendingRound").is_none());
        apply(&st, edit(&session, "again", 2, true), "applied").await;
        let mut payload = due(&session, 2, now + 1);
        payload["message"] = message(&format!("assistant-followup:{round}:first"), "assistant");
        payload["message"]["status"] = json!("complete");
        assert_eq!(
            rpc(&st, "assistant.appendReminderFollowUp", payload)
                .await
                .unwrap(),
            json!({"accepted":false})
        );
        assert_eq!(
            rpc(&st, CLAIM, due(&session, 3, FINAL)).await.unwrap(),
            json!({})
        );
    }
}

#[tokio::test]
async fn series_scope_snooze_and_session_cascade() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    append(&st, &session, SECOND, "assistant").await;
    let other = create(&st).await;
    for id in [&session, &other] {
        apply(&st, edit(id, "grant", 0, true), "applied").await;
    }
    let mut another = edit(&session, "other", 0, true);
    another["seriesId"] = json!("other");
    apply(&st, another, "applied").await;
    enrollment(&st, enroll(&session), true).await;
    let mut second = enroll(&session);
    second["seriesId"] = json!("other");
    second["messageId"] = json!(SECOND);
    enrollment(&st, second, true).await;
    let mut later = snooze(&session, 1, NEXT + 1);
    later["now"] = json!(DELIVERED);
    rpc(&st, FOLLOW, later).await.unwrap();
    assert_eq!(
        list(&st, &session).await[0]["followUp"]["timeZone"],
        "Asia/Shanghai"
    );
    apply(&st, edit(&session, "off", 1, false), "applied").await;
    let entries = list(&st, &session).await;
    assert_eq!(entries[0]["revision"], 3);
    assert_eq!(entries[0]["followUp"]["status"], "finished");
    assert_eq!(entries[1]["revision"], 1);
    assert_eq!(entries[1]["followUp"]["status"], "active");
    assert_eq!(policies(&st, &other).await[0]["enabled"], true);
    assert!(crate::sessions::delete_session(&st.lock().await.db, &session).unwrap());
    assert_eq!(policies(&st, &session).await, json!([]));
    assert_eq!(
        st.lock()
            .await
            .db
            .conn()
            .query_row(
                "SELECT count(*) FROM assistant_reminder_series WHERE session_id=?1",
                [&session],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn series_revoke_rolls_back_all_enrollments_if_receipt_fails() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    append(&st, &session, SECOND, "assistant").await;
    apply(&st, edit(&session, "grant", 0, true), "applied").await;
    for message in [FIRST, SECOND] {
        let mut input = enroll(&session);
        input["messageId"] = json!(message);
        enrollment(&st, input, true).await;
    }
    let before = list(&st, &session).await;
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_revocation
        BEFORE INSERT ON assistant_reminder_series WHEN NEW.enabled = 0
        BEGIN SELECT RAISE(ABORT, 'simulated receipt failure'); END;",
        )
        .unwrap();
    let revoke = edit(&session, "off", 1, false);
    assert!(rpc(&st, EDIT, revoke.clone()).await.is_err());
    assert_eq!(list(&st, &session).await, before);
    assert_eq!(policies(&st, &session).await[0]["enabled"], true);
    st.lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER reject_revocation")
        .unwrap();
    apply(&st, revoke, "applied").await;
    let entries = list(&st, &session).await;
    for index in 0..2 {
        assert_eq!(entries[index]["revision"], 2);
        assert_eq!(entries[index]["followUp"]["status"], "finished");
    }
}
