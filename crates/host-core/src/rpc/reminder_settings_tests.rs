use super::*;

fn settings(rounds: u8, first: i64, last: i64, end: i64) -> Value {
    json!({"rounds":rounds,"firstMinutes":first,"finalMinutes":last,"cutoffMinutes":end})
}

fn manual(session: &str, now: i64, policy: Value) -> Value {
    let mut input = start(session, 0);
    input["now"] = json!(now);
    for (time, delay) in [
        ("nextAt", "firstMinutes"),
        ("finalAt", "finalMinutes"),
        ("cutoffAt", "cutoffMinutes"),
    ] {
        input[time] = json!(now + policy[delay].as_i64().unwrap() * 60_000);
    }
    input["settings"] = policy;
    input
}

async fn mismatch(st: &State, method: &str, input: Value) {
    assert_eq!(
        rpc(st, method, input).await.unwrap_err().data.unwrap()["errorCode"],
        "IDEMPOTENCY_CONFLICT"
    );
}

#[tokio::test]
async fn settings_upgrade_v41_preserves_legacy_grants_pending_round_and_receipts() {
    let dir = dir();
    let path = dir.path().join("pi.sqlite");
    let st = open(dir.path());
    let session = reminder(&st).await;
    let grant = edit(&session, "original", 0, true);
    apply(&st, grant.clone(), "applied").await;
    enrollment(&st, enroll(&session), true).await;
    rpc(&st, CLAIM, due(&session, 1, NEXT)).await.unwrap();
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "ALTER TABLE assistant_reminder_series DROP COLUMN request_settings;
         ALTER TABLE assistant_reminder_check_ins DROP COLUMN request_settings;
         PRAGMA user_version=41;",
        )
        .unwrap();
    drop(st);
    let st = open(dir.path());
    let backup = Connection::open(migration_backup_path(&path, 41)).unwrap();
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        41
    );
    assert!(backup
        .prepare("SELECT request_settings FROM assistant_reminder_series")
        .is_err());
    assert_eq!(
        backup
            .query_row("SELECT count(*) FROM assistant_reminder_series", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap(),
        1
    );
    assert_eq!(
        st.lock()
            .await
            .db
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    apply(&st, grant, "replayed").await;
    assert_eq!(
        policies(&st, &session).await[0]["settings"],
        settings(2, 30, 110, 120)
    );
    let first = &list(&st, &session).await[0];
    assert_eq!(first["pendingRound"], 1);
    assert_eq!(first["configurable"], true);
    append(&st, &session, SECOND, "assistant").await;
    let mut second = enroll(&session);
    second["messageId"] = json!(SECOND);
    enrollment(&st, second, true).await;
    assert_eq!(list(&st, &session).await[1]["followUp"]["cutoffAt"], CUTOFF);
}

#[tokio::test]
async fn settings_replacement_is_atomic_revisioned_and_only_affects_automatic_follow_ups() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let mut grant = edit(&session, "original", 0, true);
    grant["settings"] = settings(1, 5, 5, 10);
    apply(&st, grant.clone(), "applied").await;
    let mut input = enroll(&session);
    input["now"] = json!(DELIVERED + 10 * 60_000);
    enrollment(&st, input.clone(), false).await;
    input["now"] = json!(DELIVERED + 9 * 60_000);
    enrollment(&st, input, true).await;
    let entries = list(&st, &session).await;
    assert_eq!(entries[0]["followUp"]["nextAt"], DELIVERED + 5 * 60_000);
    assert_eq!(entries[0]["followUp"]["rounds"], 1);
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 1, DELIVERED + 9 * 60_000))
            .await
            .unwrap()["round"],
        2
    );
    append(&st, &session, SECOND, "assistant").await;
    let mut one_off = manual(&session, DELIVERED, settings(2, 10, 15, 20));
    one_off["messageId"] = json!(SECOND);
    rpc(&st, FOLLOW, one_off).await.unwrap();
    append(&st, &session, "assistant-reminder:third", "assistant").await;
    let mut next = enroll(&session);
    next["messageId"] = json!("assistant-reminder:third");
    let mut update = edit(&session, "replace", 1, true);
    update["fromDueAt"] = json!(3000);
    update["settings"] = grant["settings"].clone();
    invalid(&st, EDIT, update.clone()).await;
    invalid(&st, EDIT, edit(&session, "silent", 1, true)).await;
    update["settings"] = settings(2, 5, 10, 720);
    let mut stale = update.clone();
    stale["expectedRevision"] = json!(0);
    stale["requestId"] = json!("stale");
    apply(&st, stale.clone(), "conflict").await;
    let before = list(&st, &session).await;
    assert_eq!(before[0]["pendingRound"], 2);
    assert!(before[0]["followUp"].get("skippedFirst").is_none());
    st.lock()
        .await
        .db
        .conn()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_settings BEFORE INSERT ON assistant_reminder_series
         BEGIN SELECT RAISE(ABORT,'simulated failure'); END;",
        )
        .unwrap();
    assert!(rpc(&st, EDIT, update.clone()).await.is_err());
    assert_eq!(list(&st, &session).await, before);
    st.lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TRIGGER reject_settings")
        .unwrap();
    apply(&st, update.clone(), "applied").await;
    drop(st);
    let st = open(dir.path());
    apply(&st, update.clone(), "replayed").await;
    apply(&st, stale.clone(), "replayed").await;
    for mut reused in [update.clone(), stale] {
        reused["settings"] = settings(2, 5, 10, 15);
        mismatch(&st, EDIT, reused).await;
    }
    let after = list(&st, &session).await;
    assert_eq!(after[0]["revision"], 3);
    assert!(after[0].get("pendingRound").is_none());
    assert_eq!(after[1], before[1]);
    assert_eq!(
        policies(&st, &session).await[0]["settings"],
        update["settings"]
    );
    enrollment(&st, next.clone(), false).await;
    next["expectedRevision"] = json!(2);
    enrollment(&st, next.clone(), false).await;
    next["dueAt"] = json!(3000);
    next["deliveredAt"] = json!(4000);
    next["now"] = json!(4000);
    enrollment(&st, next, true).await;
    let policy = &list(&st, &session).await[2]["followUp"];
    assert_eq!(policy["nextAt"], 4000 + 5 * 60_000);
    assert_eq!(policy["finalAt"], 4000 + 10 * 60_000);
    assert_eq!(policy["cutoffAt"], 4000 + 720 * 60_000);
}

#[tokio::test]
async fn settings_one_round_snooze_before_final_is_only_round_two_even_after_reindex() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let policy = settings(1, 30, 30, 35);
    let input = manual(&session, 100, policy.clone());
    assert_eq!(
        rpc(&st, FOLLOW, input).await.unwrap()["entries"][0]["configurable"],
        true
    );
    let early = 100 + 10 * 60_000;
    rpc(&st, FOLLOW, snooze(&session, 1, early)).await.unwrap();
    rpc(
        &st,
        "session.replaceMessages",
        json!({"sessionId":session,"messages":[message(FIRST,"assistant")]}),
    )
    .await
    .unwrap();
    drop(st);
    let st = open(dir.path());
    assert_eq!(
        rpc(&st, FOLLOW, manual(&session, 200, policy))
            .await
            .unwrap()["outcome"],
        "replayed"
    );
    mismatch(&st, FOLLOW, manual(&session, 100, settings(1, 30, 30, 36))).await;
    mismatch(&st, FOLLOW, start(&session, 0)).await;
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 2, early - 1)).await.unwrap(),
        json!({})
    );
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 2, early)).await.unwrap(),
        json!({"round":2,"revision":3})
    );
    drop(st);
    let st = open(dir.path());
    let entry = &list(&st, &session).await[0];
    assert_eq!(entry["skipped"], false);
    assert!(entry["followUp"].get("skippedFirst").is_none());
    assert_eq!(entry["pendingRound"], 2);
    assert_eq!(entry["followUp"]["rounds"], 1);
    assert_eq!(entry["followUp"]["sent"], 1);
    assert_eq!(entry["followUp"]["status"], "finished");
    assert_eq!(
        rpc(&st, CLAIM, due(&session, 3, 100 + 30 * 60_000))
            .await
            .unwrap(),
        json!({})
    );
}

#[tokio::test]
async fn settings_reject_invalid_shapes_bounds_and_inconsistent_manual_times() {
    let dir = dir();
    let st = open(dir.path());
    let session = reminder(&st).await;
    let valid = settings(2, 5, 10, 15);
    let mut edit_input = edit(&session, "test", 0, true);
    let mut follow = manual(&session, 100, valid.clone());
    for bad in [
        json!(null),
        json!([2, 5, 10, 15]),
        json!({}),
        settings(0, 5, 10, 15),
        settings(3, 5, 10, 15),
        settings(1, 5, 10, 15),
        settings(2, 4, 10, 15),
        settings(2, 5, 9, 15),
        settings(2, 5, 10, 14),
        settings(2, 5, 10, 721),
        json!({"rounds":2,"firstMinutes":5.5,"finalMinutes":15,"cutoffMinutes":20}),
        json!({"rounds":2,"firstMinutes":5,"finalMinutes":10,"cutoffMinutes":15,"extra":true}),
    ] {
        edit_input["settings"] = bad.clone();
        follow["settings"] = bad;
        invalid(&st, EDIT, edit_input.clone()).await;
        invalid(&st, FOLLOW, follow.clone()).await;
    }
    edit_input["enabled"] = json!(false);
    edit_input["settings"] = valid.clone();
    edit_input["expectedRevision"] = json!(1);
    invalid(&st, EDIT, edit_input).await;
    let mut mute = intent(&session, "mute", 1, "stop");
    mute["settings"] = valid.clone();
    invalid(&st, FOLLOW, mute).await;
    for key in ["now", "nextAt", "finalAt", "cutoffAt"] {
        let mut input = manual(&session, 100, valid.clone());
        input[key] = json!(input[key].as_i64().unwrap() + 1);
        invalid(&st, FOLLOW, input).await;
    }
    assert_eq!(list(&st, &session).await, json!([untouched(FIRST)]));
    assert_eq!(policies(&st, &session).await, json!([]));
    let mut stale = manual(&session, 100, valid.clone());
    stale["expectedRevision"] = json!(1);
    assert_eq!(
        rpc(&st, FOLLOW, stale).await.unwrap()["outcome"],
        "conflict"
    );
    let mut reused = manual(&session, 100, settings(2, 5, 10, 16));
    reused["expectedRevision"] = json!(1);
    mismatch(&st, FOLLOW, reused).await;
}
