use super::*;
use crate::{assistant_identity, sessions};

fn scratch_dir() -> tempfile::TempDir {
    tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap()
}

fn session(db: &Database, title: &str) -> String {
    sessions::create_session(db, Some(title.into()), None, None, None, None)
        .unwrap()
        .id
}

// Model persisted Host correlation, not transcript text or session configuration.
fn report_fixture(db: &Database) -> (String, String, String, String, String) {
    let assistant = session(db, "Assistant");
    assistant_identity::register(db, &assistant).unwrap();
    let worker = session(db, "Worker");
    let turn = sessions::begin_turn(db, &assistant, None, None).unwrap();
    let task = Uuid::new_v4().to_string();
    let callback = Uuid::new_v4().to_string();
    db.conn()
        .execute(
            "INSERT INTO session_collaboration_messages
         (id,plugin_id,source_session_id,source_title,target_session_id,target_title,
          kind,content,status,notify_on_completion,turn_id,reply_to_message_id,
          idempotency_key,remaining_hops,permission_ceiling,result,created_at,updated_at)
         VALUES (?1,'pi.session-orchestrator',?3,'Assistant',?4,'Worker',
           'task','Private task','completed',1,NULL,NULL,?1,8,'ask','Private result',1,1),
         (?2,'pi.session-orchestrator',?4,'Worker',?3,'Assistant',
           'completion','Private result','running',0,?5,?1,?2,7,'ask',NULL,2,2)",
            params![task, callback, assistant, worker, turn],
        )
        .unwrap();
    (assistant, worker, turn, task, callback)
}

#[test]
fn exact_report_is_atomic_deduplicated_and_restored_after_restart() {
    let dir = scratch_dir();
    let path = dir.path().join("report.sqlite");
    let db = Database::open(&path).unwrap();
    let (assistant, _, turn, task, callback) = report_fixture(&db);
    let expected = AssistantReport {
        task_message_id: task,
        callback_message_id: callback,
    };
    let result = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
    let notification = result.notification.unwrap();
    assert!(result.updated);
    assert_eq!(notification.kind, "task.completed");
    assert_eq!(notification.session_id, assistant);
    assert_eq!(notification.turn_id, turn);
    assert_eq!(notification.assistant_report.as_ref(), Some(&expected));
    let json = serde_json::to_value(&notification).unwrap();
    assert_eq!(
        json["assistantReport"]["taskMessageId"],
        expected.task_message_id
    );
    assert_eq!(
        json["assistantReport"]["callbackMessageId"],
        expected.callback_message_id
    );
    assert!(!json.to_string().contains("Private"));
    assert!(
        sessions::end_turn(&db, &turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    let tx = db.conn().unchecked_transaction().unwrap();
    assert!(insert_for_terminal_turn(&tx, &turn, "completed", None)
        .unwrap()
        .is_none());
    tx.commit().unwrap();
    assert_eq!(list(&db, false, 50).unwrap().0.len(), 1);
    mark_read(&db, &notification.id).unwrap();
    drop(db);

    let db = Database::open(&path).unwrap();
    // A crash between terminal persistence and collaboration settlement must not
    // erase report provenance when recovery changes the receipt's status.
    crate::session_collaboration::recover(&db).unwrap();
    let (items, unread) = list(&db, false, 50).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(unread, 0);
    assert_eq!(items[0].id, notification.id);
    assert_eq!(items[0].assistant_report.as_ref(), Some(&expected));
    assert!(items[0].read_at.is_some());
}

#[test]
fn assistant_ack_is_silent_but_failures_and_ordinary_sessions_are_unchanged() {
    let dir = scratch_dir();
    let db = Database::open(&dir.path().join("ack.sqlite")).unwrap();
    let assistant = session(&db, "Any title");
    assistant_identity::register(&db, &assistant).unwrap();
    let turn = sessions::begin_turn(&db, &assistant, None, None).unwrap();
    let ack = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
    assert!(ack.updated);
    assert!(ack.notification.is_none());
    assert_eq!(list(&db, false, 50).unwrap().1, 0);
    let failed = sessions::begin_turn(&db, &assistant, None, None).unwrap();
    let failure = sessions::end_turn(&db, &failed, "error", Some("MODEL_ERROR"), None, true)
        .unwrap()
        .notification
        .unwrap();
    assert_eq!(failure.kind, "task.failed");
    assert_eq!(failure.error_code.as_deref(), Some("MODEL_ERROR"));
    assert!(failure.assistant_report.is_none());
    let ordinary = session(&db, "Assistant"); // The title cannot create identity.
    let turn = sessions::begin_turn(&db, &ordinary, None, None).unwrap();
    let normal = sessions::end_turn(&db, &turn, "completed", None, None, true)
        .unwrap()
        .notification
        .unwrap();
    assert_eq!(normal.kind, "task.completed");
    assert!(normal.assistant_report.is_none());
    assert!(serde_json::to_value(normal)
        .unwrap()
        .get("assistantReport")
        .is_none());
}

#[test]
fn report_rejects_unrelated_stale_self_and_mismatched_correlations() {
    for mutation in [
        "UPDATE session_collaboration_messages SET turn_id=NULL WHERE kind='completion'",
        "UPDATE session_collaboration_messages SET reply_to_message_id='missing' WHERE kind='completion'",
        "UPDATE session_collaboration_messages SET plugin_id='different.plugin' WHERE kind='completion'",
        "UPDATE session_collaboration_messages SET source_session_id='unrelated' WHERE kind='completion'",
        "UPDATE session_collaboration_messages SET source_session_id='unrelated' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET kind='message' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET status='running' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET notify_on_completion=0 WHERE kind='task'",
        "UPDATE session_collaboration_messages SET target_session_id=source_session_id WHERE kind='completion'",
        "UPDATE session_collaboration_messages SET target_session_id=source_session_id WHERE kind='task';
         UPDATE session_collaboration_messages SET source_session_id=target_session_id WHERE kind='completion'",
    ] {
        let dir = scratch_dir();
        let db = Database::open(&dir.path().join("reject.sqlite")).unwrap();
        let (_, _, turn, _, _) = report_fixture(&db);
        db.conn().execute_batch(mutation).unwrap();
        let result = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
        assert!(result.notification.is_none(), "{mutation}");
        assert!(list(&db, false, 50).unwrap().0.is_empty(), "{mutation}");
    }
}

#[test]
fn prior_report_turn_cannot_classify_a_later_ack() {
    let dir = scratch_dir();
    let db = Database::open(&dir.path().join("stale.sqlite")).unwrap();
    let (assistant, _, old_turn, _, _) = report_fixture(&db);
    assert!(
        sessions::end_turn(&db, &old_turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_some()
    );
    let next = sessions::begin_turn(&db, &assistant, None, None).unwrap();
    assert!(
        sessions::end_turn(&db, &next, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    assert_eq!(list(&db, false, 50).unwrap().0.len(), 1);
}

#[test]
fn messages_are_not_substitutes_for_assistant_task_completion_receipts() {
    for mutation in [
        "",
        "UPDATE session_collaboration_messages SET content='Progress only' WHERE kind='message'",
        "UPDATE session_collaboration_messages SET result='' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET error='Failure' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET status='failed' WHERE kind='task'",
        "UPDATE session_collaboration_messages SET status='running' WHERE kind='task'",
    ] {
        let dir = scratch_dir();
        let db = Database::open(&dir.path().join("message.sqlite")).unwrap();
        let (_, _, turn, _, _) = report_fixture(&db);
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET kind='message' WHERE kind='completion'",
                [],
            )
            .unwrap();
        db.conn().execute_batch(mutation).unwrap();
        let result = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
        assert!(result.notification.is_none(), "{mutation}");
    }
}

#[test]
fn notification_gate_abort_and_transaction_rollback_remain_intact() {
    for (status, create) in [("completed", false), ("aborted", true)] {
        let dir = scratch_dir();
        let db = Database::open(&dir.path().join("gate.sqlite")).unwrap();
        let (_, _, turn, _, _) = report_fixture(&db);
        assert!(sessions::end_turn(&db, &turn, status, None, None, create)
            .unwrap()
            .notification
            .is_none());
        assert!(list(&db, false, 50).unwrap().0.is_empty());
    }
    let dir = scratch_dir();
    let db = Database::open(&dir.path().join("atomic.sqlite")).unwrap();
    let (_, _, turn, _, _) = report_fixture(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER reject_notification BEFORE INSERT ON notifications
        BEGIN SELECT RAISE(ABORT, 'test rollback'); END;",
        )
        .unwrap();
    assert!(sessions::end_turn(&db, &turn, "completed", None, None, true).is_err());
    let status: String = db
        .conn()
        .query_row("SELECT status FROM turns WHERE id=?1", [&turn], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(status, "running");
    assert!(list(&db, false, 50).unwrap().0.is_empty());
}

#[test]
fn issued_report_survives_worker_deletion_and_restart() {
    let dir = scratch_dir();
    let path = dir.path().join("deleted-worker.sqlite");
    let db = Database::open(&path).unwrap();
    let (_, worker, turn, task, callback) = report_fixture(&db);
    let notification = sessions::end_turn(&db, &turn, "completed", None, None, true)
        .unwrap()
        .notification
        .unwrap();
    let expected = AssistantReport {
        task_message_id: task.clone(),
        callback_message_id: callback,
    };
    assert!(sessions::delete_session(&db, &worker).unwrap());
    assert!(crate::session_collaboration::get(&db, &task)
        .unwrap()
        .is_none());
    assert_eq!(
        list(&db, false, 50).unwrap().0[0].assistant_report.as_ref(),
        Some(&expected)
    );
    assert!(mark_read(&db, &notification.id).unwrap());
    drop(db);
    let db = Database::open(&path).unwrap();
    let (items, unread) = list(&db, false, 50).unwrap();
    assert_eq!(unread, 0);
    assert_eq!(items[0].id, notification.id);
    assert_eq!(items[0].assistant_report.as_ref(), Some(&expected));
    assert!(items[0].read_at.is_some());
    assert!(
        sessions::end_turn(&db, &turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
}

#[test]
fn report_snapshot_cleanup_covers_clear_cascade_and_retention() {
    for removal in ["clear", "cascade", "retention", "boot-retention"] {
        let dir = scratch_dir();
        let path = dir.path().join("cleanup.sqlite");
        let db = Database::open(&path).unwrap();
        let (assistant, _, turn, _, _) = report_fixture(&db);
        let notification = sessions::end_turn(&db, &turn, "completed", None, None, true)
            .unwrap()
            .notification
            .unwrap();
        assert!(db
            .kv_get(ASSISTANT_REPORT_NS, &notification.id)
            .unwrap()
            .is_some());
        match removal {
            "clear" => clear(&db).unwrap(),
            "cascade" => {
                sessions::delete_session(&db, &assistant).unwrap();
            }
            _ => {
                // Build a deterministic retention boundary without 200 turns.
                db.conn()
                    .execute(
                        "UPDATE notifications SET created_at=0 WHERE id=?1",
                        [&notification.id],
                    )
                    .unwrap();
                for index in 0..200 {
                    db.conn().execute(
                        "INSERT INTO notifications (id,kind,session_id,session_title,turn_id,created_at)
                         VALUES (?1,'task.completed',?2,'Ordinary',?3,?4)",
                        params![format!("retention-{index}"), assistant, format!("retention-turn-{index}"), index + 1],
                    ).unwrap();
                }
                if removal == "retention" {
                    let ordinary = session(&db, "Ordinary");
                    let turn = sessions::begin_turn(&db, &ordinary, None, None).unwrap();
                    sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
                }
            }
        }
        drop(db);
        let db = Database::open(&path).unwrap();
        assert!(
            db.kv_get(ASSISTANT_REPORT_NS, &notification.id)
                .unwrap()
                .is_none(),
            "{removal}"
        );
    }
}

#[test]
fn snapshot_failure_rolls_back_terminal_turn_and_notification() {
    let dir = scratch_dir();
    let db = Database::open(&dir.path().join("snapshot-atomic.sqlite")).unwrap();
    let (_, _, turn, _, _) = report_fixture(&db);
    db.conn()
        .execute_batch(
            "CREATE TRIGGER reject_report_snapshot BEFORE INSERT ON kv
         WHEN NEW.ns='host.notification.assistant-report.v1'
         BEGIN SELECT RAISE(ABORT, 'test snapshot rollback'); END;",
        )
        .unwrap();
    assert!(sessions::end_turn(&db, &turn, "completed", None, None, true).is_err());
    let status: String = db
        .conn()
        .query_row("SELECT status FROM turns WHERE id=?1", [&turn], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(status, "running");
    assert!(list(&db, false, 50).unwrap().0.is_empty());
    let count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM kv WHERE ns=?1",
            [ASSISTANT_REPORT_NS],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn app_settings_cannot_supply_host_report_provenance() {
    let dir = scratch_dir();
    let db = Database::open(&dir.path().join("spoof.sqlite")).unwrap();
    let (assistant, worker, turn, _, _) = report_fixture(&db);
    // Before terminal correlation, deleting the worker removes its original
    // task. Neither a callback alone nor model-writable settings can replace it.
    sessions::delete_session(&db, &worker).unwrap();
    db.set_setting(
        ASSISTANT_REPORT_NS,
        &serde_json::json!({
            "sessionId": assistant, "turnId": turn,
            "taskMessageId": "forged", "callbackMessageId": "forged"
        }),
    )
    .unwrap();
    assert!(
        sessions::end_turn(&db, &turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    let count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM kv WHERE ns=?1",
            [ASSISTANT_REPORT_NS],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn ordinary_assistant_reply_has_durable_sidebar_unread_without_report_provenance() {
    let dir = scratch_dir();
    let path = dir.path().join("reply.sqlite");
    let db = Database::open(&path).unwrap();
    let assistant = session(&db, "Any assistant title");
    assistant_identity::register(&db, &assistant).unwrap();
    let turn = sessions::begin_turn(&db, &assistant, None, None).unwrap();
    db.conn().execute("INSERT INTO messages (id,session_id,turn_id,seq,role,text,created_at) VALUES (?1,?2,?3,1,'user','Question',1),(?4,?2,?3,2,'assistant','Visible reply',2)", params![Uuid::new_v4().to_string(),assistant,turn,Uuid::new_v4().to_string()]).unwrap();
    let result = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
    let note = result
        .notification
        .expect("a visible assistant reply needs an unread record");
    let json = serde_json::to_value(&note).unwrap();
    assert_eq!(json["assistantReply"], true);
    assert!(json.get("assistantReport").is_none());
    assert!(!json.to_string().contains("Visible reply"));
    assert!(
        sessions::end_turn(&db, &turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    drop(db);
    let db = Database::open(&path).unwrap();
    let (items, count) = list(&db, true, 50).unwrap();
    assert_eq!(count, 1);
    assert_eq!(
        serde_json::to_value(&items[0]).unwrap()["assistantReply"],
        true
    );
    mark_read(&db, &note.id).unwrap();
    assert_eq!(list(&db, true, 50).unwrap().1, 0);
}
