use super::*;
use crate::{
    db::{follow_up_candidates as candidates, natural_follow_ups as store},
    state::AppState,
};
const QUESTION: &str = "How is that thing going? Just asking once.";
fn fixture(dir: &tempfile::TempDir) -> (AppState, String, Item) {
    let app = AppState::open(dir.path()).unwrap();
    let db = &app.db;
    let id = create_session(db, None, None, None, None, None).unwrap().id;
    let turn = begin_turn(db, &id, None, None).unwrap();
    auth::set(db.conn(), &id, 0, true).unwrap();
    let quote = "I plan to tidy my desk.";
    let message=serde_json::from_value(json!({"id":"source","role":"user","content":quote,"status":"complete","createdAt":"2000-01-01T00:00:00Z"})).unwrap();
    owner_inputs::append(db, &id, &turn, &message, owner_inputs::OwnerOrigin::Desktop).unwrap();
    db.conn()
        .execute("UPDATE turns SET status='completed' WHERE id=?1", [turn])
        .unwrap();
    let created = now_ms() - 1_900_000;
    db.conn()
        .execute("UPDATE owner_inputs SET created_at=?1", [created])
        .unwrap();
    cursors::register_input(db.conn(), &id).unwrap();
    let a = auth::get(db.conn(), &id).unwrap();
    let c = cursors::get(db.conn(), &id, 1).unwrap();
    let source: i64 = db
        .conn()
        .query_row("SELECT seq FROM owner_inputs", [], |r| r.get(0))
        .unwrap();
    let req = candidates::CommitArgs {
        session_id: id.clone(),
        authorization_revision: 1,
        cursor_revision: c.revision,
        commit_id: "fixture".into(),
        candidates: vec![candidates::Proposal {
            source_seq: source,
            quote: quote.into(),
            summary: "tidy my desk".into(),
        }],
    };
    let tx = db.conn().unchecked_transaction().unwrap();
    let result = candidates::persist(
        &tx,
        &req,
        &c,
        &a,
        source,
        false,
        &serde_json::to_string(&req).unwrap(),
    )
    .unwrap();
    let item_id = result["candidateIds"][0].as_str().unwrap();
    tx.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id) VALUES(?1,?2,1,?3,?4,'tidy my desk','waiting',?5,?6,?7,?8)",params![item_id,id,source,quote,created,created+1_800_000,created+7_200_000,format!("assistant-natural-followup:{item_id}")]).unwrap();
    tx.commit().unwrap();
    let item = store::items(db.conn(), &id, 1).unwrap().remove(0);
    (app, id, item)
}
fn append(app: &AppState, id: &str, item: &Item) -> Result<UiMessage> {
    let tx = rusqlite::Transaction::new_unchecked(
        app.db.conn(),
        rusqlite::TransactionBehavior::Immediate,
    )?;
    append_checked(&app.db, tx, id, item, QUESTION, now_ms())
}
#[test]
fn natural_atomic_append_restart_delete_never_regenerates() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let message = append(&app, &id, &item).unwrap();
    assert_eq!(
        message.id,
        format!("assistant-natural-followup:{}", item.id)
    );
    assert_eq!(message.content, QUESTION);
    assert!(!message.content.contains(&item.quote));
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "asked"
    );
    assert!(deliver(&app.db, &id, 1, &item, QUESTION).unwrap().is_none());
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    assert!(deliver(&app.db, &id, 1, &item, QUESTION).unwrap().is_none());
    assert_eq!(
        transcripts::read_transcript(dir.path(), &id)
            .unwrap()
            .iter()
            .filter(|m| m.id == message.id)
            .count(),
        1
    );
    delete_message(&app.db, &id, &message.id).unwrap();
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    assert!(deliver(&app.db, &id, 1, &item, QUESTION).unwrap().is_none());
    assert!(!transcripts::read_transcript(dir.path(), &id)
        .unwrap()
        .iter()
        .any(|m| m.id == message.id));
}
#[test]
fn natural_index_failure_rolls_back_ledger_item_and_synced_jsonl_then_retry() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let path = transcripts::transcript_path(dir.path(), &id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    app.db.conn().execute_batch("CREATE TEMP TRIGGER fail_natural BEFORE INSERT ON messages WHEN NEW.id LIKE 'assistant-natural-followup:%' BEGIN SELECT RAISE(ABORT,'natural atomic failure'); END;").unwrap();
    assert!(append(&app, &id, &item)
        .unwrap_err()
        .to_string()
        .contains("natural atomic failure"));
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(
        store::rate_limit(app.db.conn(), now_ms())
            .unwrap()
            .delivered_today,
        0
    );
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "waiting"
    );
    assert_eq!(
        app.db
            .conn()
            .query_row(
                "SELECT count(*) FROM assistant_natural_follow_up_deliveries",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    app.db
        .conn()
        .execute_batch("DROP TRIGGER fail_natural;")
        .unwrap();
    append(&app, &id, &item).unwrap();
}
#[test]
fn natural_orphan_recovery_indexes_once_without_rewriting_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let message:UiMessage=serde_json::from_value(json!({"id":format!("assistant-natural-followup:{}",item.id),"role":"assistant","content":QUESTION,"status":"complete","createdAt":ms_to_ts(now_ms())})).unwrap();
    let (record, _) = ui_to_record(&message);
    transcripts::append_message(
        dir.path(),
        &id,
        &session_created_at(&app.db, &id).unwrap(),
        &record,
    )
    .unwrap();
    let path = transcripts::transcript_path(dir.path(), &id).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(append(&app, &id, &item).unwrap().id, message.id);
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert!(auth::get(app.db.conn(), &id).unwrap().enabled);
    assert!(deliver(&app.db, &id, 1, &item, QUESTION).unwrap().is_none());
}
#[test]
fn natural_local_daylight_due_expiry_and_midnight_boundaries() {
    use chrono::TimeZone;
    let at = |day, hour, minute| {
        Local
            .with_ymd_and_hms(2026, 12, day, hour, minute, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    };
    let source = at(30, 7, 30);
    let due = at(30, 8, 0);
    let expires = at(30, 9, 30);
    assert!(!delivery_window(source, due, expires, at(30, 7, 59)));
    assert!(delivery_window(source, due, expires, due));
    assert!(!delivery_window(source, due, expires, expires));
    assert!(!delivery_window(
        at(30, 21, 0),
        at(30, 21, 30),
        at(30, 23, 0),
        at(30, 22, 0)
    ));
    assert!(!delivery_window(
        at(30, 23, 30),
        at(31, 0, 0),
        at(31, 1, 30),
        at(31, 0, 30)
    ));
}

fn dated(db: &Database, session: &str, item: &Item, source: i64) -> Item {
    let zone = store::schedule::local_zone().unwrap();
    let schedule = store::schedule::resolve(source, 1, Some(&zone)).unwrap();
    db.conn()
        .execute(
            "UPDATE owner_inputs SET created_at=?2 WHERE seq=?1",
            params![item.source_seq, source],
        )
        .unwrap();
    db.conn().execute("UPDATE assistant_natural_follow_ups SET created_at=?2,due_at=?3,expires_at=?4,target_date=?5,time_zone=?6 WHERE id=?1",params![item.id,source,schedule.due_at,schedule.expires_at,schedule.target_date,schedule.time_zone]).unwrap();
    store::items(db.conn(), session, 1).unwrap().remove(0)
}
#[test]
fn natural_follow_up_next_day_single_send_restart_zone_change_and_expiry() {
    use chrono::TimeZone;
    let at = |day, hour| {
        Local
            .with_ymd_and_hms(2026, 12, day, hour, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    };
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let item = dated(&app.db, &id, &item, at(29, 10));
    assert!(!store::schedule::eligible(&item, at(29, 18)));
    assert!(!store::schedule::eligible(&item, at(30, 17)));
    let mut changed = item.clone();
    changed.time_zone = Some("different-zone".into());
    assert!(!store::schedule::eligible(&changed, at(30, 18)));
    assert!(!store::schedule::eligible(&item, at(30, 21)));
    assert!(!store::schedule::eligible(&item, at(31, 18)));
    assert!(deliver_at(&app.db, &id, 1, &item, QUESTION, at(30, 17))
        .unwrap()
        .is_none());
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    let message = deliver_at(&app.db, &id, 1, &item, QUESTION, at(30, 18))
        .unwrap()
        .unwrap();
    assert!(deliver_at(&app.db, &id, 1, &item, QUESTION, at(30, 19))
        .unwrap()
        .is_none());
    assert_eq!(
        store::rate_limit(app.db.conn(), at(30, 19))
            .unwrap()
            .delivered_today,
        1
    );
    delete_message(&app.db, &id, &message.id).unwrap();
    assert_eq!(
        store::rate_limit(app.db.conn(), at(30, 19))
            .unwrap()
            .delivered_today,
        1
    );
    assert!(deliver_at(&app.db, &id, 1, &item, QUESTION, at(31, 18))
        .unwrap()
        .is_none());
}
#[test]
fn natural_follow_up_budget_survives_consent_epochs_item_and_session_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let now = now_ms();
    let _ = append(&app, &id, &item).unwrap();
    auth::set(app.db.conn(), &id, 1, false).unwrap();
    auth::set(app.db.conn(), &id, 2, true).unwrap();
    assert_eq!(
        store::rate_limit(app.db.conn(), now)
            .unwrap()
            .delivered_today,
        1
    );
    app.db
        .conn()
        .execute(
            "DELETE FROM assistant_natural_follow_ups WHERE id=?1",
            [&item.id],
        )
        .unwrap();
    app.db
        .conn()
        .execute("DELETE FROM sessions WHERE id=?1", [&id])
        .unwrap();
    drop(app);
    let (app, id, item) = fixture(&dir);
    assert_eq!(
        store::rate_limit(app.db.conn(), now)
            .unwrap()
            .delivered_today,
        1
    );
    assert!(append(&app, &id, &item)
        .unwrap_err()
        .to_string()
        .contains("rate budget"));
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "waiting"
    );
}
#[test]
fn natural_follow_up_new_unprocessed_input_fences_due_send_even_if_cursor_is_stale() {
    use chrono::TimeZone;
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let source = Local
        .with_ymd_and_hms(2026, 12, 29, 10, 0, 0)
        .single()
        .unwrap()
        .timestamp_millis();
    let item = dated(&app.db, &id, &item, source);
    let turn = begin_turn(&app.db, &id, None, None).unwrap();
    let message=serde_json::from_value(json!({"id":"ordinary","role":"user","content":"Ordinary chat","status":"complete","createdAt":ms_to_ts(now_ms())})).unwrap();
    owner_inputs::append(
        &app.db,
        &id,
        &turn,
        &message,
        owner_inputs::OwnerOrigin::Desktop,
    )
    .unwrap();
    app.db
        .conn()
        .execute("UPDATE turns SET status='completed' WHERE id=?1", [turn])
        .unwrap();
    // Even a stale/equal cached cursor cannot bypass the fresh-receipt SQL fence.
    app.db.conn().execute("UPDATE assistant_follow_up_cursors SET pending_until_seq=last_processed_seq WHERE session_id=?1",[&id]).unwrap();
    assert!(deliver_at(&app.db, &id, 1, &item, QUESTION, item.due_at)
        .unwrap()
        .is_none());
    assert_eq!(
        store::rate_limit(app.db.conn(), item.due_at)
            .unwrap()
            .delivered_today,
        0
    );
}
#[test]
fn natural_follow_up_v47_migration_seeds_non_cascading_success_budget() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    append(&app, &id, &item).unwrap();
    let now = now_ms();
    let path = dir.path().join("pi.sqlite");
    // A faithful v47 shape: successful deliveries exist; no schedule/receipt zone or new ledgers.
    app.db.conn().execute_batch("DROP TRIGGER natural_follow_up_source_deleted; DROP TABLE assistant_natural_follow_up_evidence; DROP TABLE assistant_natural_follow_up_budget;
        ALTER TABLE assistant_natural_follow_ups DROP COLUMN target_date; ALTER TABLE assistant_natural_follow_ups DROP COLUMN time_zone;
        ALTER TABLE owner_inputs DROP COLUMN received_time_zone; PRAGMA user_version=47;").unwrap();
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    assert_eq!(
        store::rate_limit(app.db.conn(), now)
            .unwrap()
            .delivered_today,
        1
    );
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "asked"
    );
    assert!(crate::db::migration_backup_path(&path, 47).exists());
    app.db
        .conn()
        .execute("DELETE FROM sessions WHERE id=?1", [&id])
        .unwrap();
    assert_eq!(
        store::rate_limit(app.db.conn(), now)
            .unwrap()
            .delivered_today,
        1
    );
}

#[test]
fn natural_follow_up_v47_waiting_preserves_same_day_window_and_evidence_fallback() {
    use chrono::TimeZone;
    let at = |day, h, m| {
        Local
            .with_ymd_and_hms(2026, 12, day, h, m, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    };
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let created = at(30, 21, 0);
    let due = created + 1_800_000;
    let expires = created + 7_200_000;
    app.db
        .conn()
        .execute("UPDATE owner_inputs SET created_at=?1", [created])
        .unwrap();
    app.db
        .conn()
        .execute(
            "UPDATE assistant_natural_follow_ups SET created_at=?1,due_at=?2,expires_at=?3",
            params![created, due, expires],
        )
        .unwrap();
    app.db.conn().execute_batch("DROP TRIGGER natural_follow_up_source_deleted; DROP TABLE assistant_natural_follow_up_evidence; DROP TABLE assistant_natural_follow_up_budget;
        ALTER TABLE assistant_natural_follow_ups DROP COLUMN target_date; ALTER TABLE assistant_natural_follow_ups DROP COLUMN time_zone;
        ALTER TABLE owner_inputs DROP COLUMN received_time_zone; PRAGMA user_version=47;").unwrap();
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    let legacy = store::items(app.db.conn(), &id, 1).unwrap().remove(0);
    assert_eq!(legacy.id, item.id);
    assert_eq!(legacy.status, "waiting");
    assert_eq!(legacy.revision, 0);
    assert_eq!(
        (legacy.created_at, legacy.due_at, legacy.window_ends_at),
        (created, due, expires)
    );
    assert!(legacy.target_date.is_none());
    assert!(legacy.time_zone.is_none());
    assert_eq!(
        store::evidence(app.db.conn(), &legacy).unwrap(),
        vec![(legacy.source_seq, legacy.quote.clone(), created, None)]
    );
    assert!(valid_evidence(&app.db, &id, &legacy).unwrap());
    assert!(store::schedule::resolve(created, 1, None).is_none());
    assert!(!store::schedule::eligible(&legacy, due - 1));
    assert!(store::schedule::eligible(&legacy, due));
    assert!(!store::schedule::eligible(&legacy, at(30, 22, 0)));
    assert!(!store::schedule::eligible(&legacy, expires));
    assert!(!store::schedule::eligible(&legacy, at(31, 21, 30)));
    assert!(
        deliver_at(&app.db, &id, 1, &legacy, QUESTION, at(31, 21, 30))
            .unwrap()
            .is_none()
    );
    assert!(deliver_at(&app.db, &id, 1, &legacy, QUESTION, due)
        .unwrap()
        .is_some());
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "asked"
    );
    assert_eq!(
        store::rate_limit(app.db.conn(), due)
            .unwrap()
            .delivered_today,
        1
    );
}
