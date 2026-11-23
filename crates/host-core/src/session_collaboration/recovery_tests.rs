use super::*;

fn scratch_db() -> (tempfile::TempDir, std::path::PathBuf) {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let path = dir.path().join("recovery.sqlite");
    (dir, path)
}

fn callbacks(db: &Database) -> Vec<Message> {
    let pending = repository::pending_callbacks(db, None).unwrap();
    assert!(pending
        .iter()
        .all(|m| m.kind == "completion" && m.status == "queued"));
    pending
}

#[test]
fn restart_notifies_new_interruptions_once_without_replaying_work() {
    let (_dir, path) = scratch_db();
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let running = send(&db, &parent, &child, "running");
    let turn = begin_turn(&db, &child, &running.id, None, None).unwrap();
    sessions::append_message(
        &db,
        &child,
        &ui("assistant", "Intermediate output"),
        Some(&turn),
    )
    .unwrap();
    let queued = send(&db, &parent, &child, "queued");
    let old = send(&db, &parent, &child, "old-interruption");
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET status='interrupted',turn_id=?2 WHERE id=?1",
            params![old.id, turn],
        )
        .unwrap();
    drop(db);

    let mut receipt_ids = Vec::new();
    for restart in 0..3 {
        let db = Database::open(&path).unwrap();
        let existing = settle_turn(&db, &turn).unwrap().unwrap();
        assert_eq!(
            existing.reply_to_message_id.as_deref(),
            Some(running.id.as_str())
        );
        let pending = callbacks(&db);
        assert_eq!(pending.len(), 2);
        let mut ids: Vec<_> = pending.iter().map(|m| m.id.clone()).collect();
        ids.sort();
        if restart == 0 {
            receipt_ids = ids;
        } else {
            assert_eq!(ids, receipt_ids);
        }
        for original in [&running, &queued] {
            let interrupted = get(&db, &original.id).unwrap().unwrap();
            assert_eq!(interrupted.status, "interrupted");
            assert!(interrupted.result.is_none());
            assert_eq!(
                interrupted.error.as_deref(),
                Some("Execution interrupted by application restart")
            );
            let receipt = pending
                .iter()
                .find(|m| m.reply_to_message_id.as_deref() == Some(original.id.as_str()))
                .unwrap();
            let payload: Value = serde_json::from_str(&receipt.content).unwrap();
            assert_eq!(payload["messageId"], original.id);
            assert_eq!(payload["status"], "interrupted");
            assert!(payload["result"].is_null());
            assert_eq!(receipt.permission_ceiling, original.permission_ceiling);
            assert_eq!(
                receipt.remaining_hops,
                original.remaining_hops.saturating_sub(1)
            );
            assert!(!receipt.notify_on_completion);
            assert!(begin_turn(&db, &child, &original.id, None, None).is_err());
        }
        assert_eq!(turn_count(&db, &child), 1);
        assert_eq!(turn_count(&db, &parent), 0);
        assert!(crate::turn_queue::list(&db, None).unwrap().is_empty());
        assert!(pending
            .iter()
            .all(|m| m.reply_to_message_id.as_deref() != Some(old.id.as_str())));
    }

    // The existing trusted outbox can claim the durable callback once.
    let db = Database::open(&path).unwrap();
    let receipt = callbacks(&db).remove(0);
    let callback_turn = begin_turn(&db, &parent, &receipt.id, None, None).unwrap();
    sessions::end_turn(&db, &callback_turn, "completed", None, None, false).unwrap();
    assert!(settle_turn(&db, &callback_turn).unwrap().is_none());
    assert!(begin_turn(&db, &parent, &receipt.id, None, None).is_err());
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(get(&db, &receipt.id).unwrap().unwrap().status, "completed");
    assert_eq!(callbacks(&db).len(), 1);
}

#[test]
fn restart_skips_deleted_senders_opt_out_and_running_callbacks() {
    let (_dir, path) = scratch_db();
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let deleted = session(&db, "Deleted sender");
    let soft_deleted = session(&db, "Soft deleted sender");
    let missing = send(&db, &deleted, &child, "deleted");
    let hidden = send(&db, &soft_deleted, &child, "soft-deleted");
    sessions::delete_session(&db, &deleted).unwrap();
    db.conn()
        .execute(
            "UPDATE sessions SET deleted_at=?1 WHERE id=?2",
            params![now_ms(), soft_deleted],
        )
        .unwrap();
    let silent = send_record(
        &db,
        &json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
        "content":"No notification","idempotencyKey":"silent","notifyOnCompletion":false}),
        &child,
        "task",
    )
    .unwrap();
    let original = send(&db, &parent, &child, "completed");
    let turn = begin_turn(&db, &child, &original.id, None, None).unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &turn).unwrap().unwrap();
    let callback_turn = begin_turn(&db, &parent, &receipt.id, None, None).unwrap();
    // Even malformed legacy completion flags cannot create callback loops.
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET notify_on_completion=1 WHERE id=?1",
            params![receipt.id],
        )
        .unwrap();
    drop(db);
    for _ in 0..2 {
        let db = Database::open(&path).unwrap();
        for id in [&missing.id, &hidden.id, &silent.id, &receipt.id] {
            assert_eq!(get(&db, id).unwrap().unwrap().status, "interrupted");
        }
        assert_eq!(get(&db, &original.id).unwrap().unwrap().status, "completed");
        assert!(callbacks(&db).is_empty());
        assert!(begin_turn(&db, &parent, &receipt.id, None, None).is_err());
        sessions::end_turn(&db, &callback_turn, "completed", None, None, false).unwrap();
        assert!(settle_turn(&db, &callback_turn).unwrap().is_none());
        assert_eq!(
            get(&db, &receipt.id).unwrap().unwrap().status,
            "interrupted"
        );
        assert_eq!(turn_count(&db, &parent), 1);
        assert_eq!(turn_count(&db, &child), 1);
    }
}

#[test]
fn restart_fences_late_settlement_and_unflushed_success() {
    for completed_before_crash in [false, true] {
        let (_dir, path) = scratch_db();
        let db = Database::open(&path).unwrap();
        let parent = session(&db, "Parent");
        let child = session(&db, "Child");
        let original = send(&db, &parent, &child, "task");
        let turn = begin_turn(&db, &child, &original.id, None, None).unwrap();
        sessions::append_message(
            &db,
            &child,
            &ui("assistant", "Partial output before outbox flush"),
            Some(&turn),
        )
        .unwrap();
        if completed_before_crash {
            sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        }
        drop(db);
        let db = Database::open(&path).unwrap();
        let receipt = callbacks(&db).remove(0);
        for status in ["completed", "error", "aborted"] {
            // Model stale terminal events after startup fenced the delivery.
            db.conn()
                .execute(
                    "UPDATE turns SET status=?1 WHERE id=?2",
                    params![status, turn],
                )
                .unwrap();
            let stale = settle_turn(&db, &turn).unwrap().unwrap();
            assert_eq!(stale.id, receipt.id);
            let interrupted = get(&db, &original.id).unwrap().unwrap();
            assert_eq!(interrupted.status, "interrupted");
            assert!(interrupted.result.is_none());
            assert_eq!(
                interrupted.error.as_deref(),
                Some("Execution interrupted by application restart")
            );
            assert_eq!(callbacks(&db).len(), 1);
            assert_eq!(stale.content, receipt.content);
        }
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(callbacks(&db)[0].id, receipt.id);
    }
}

#[test]
fn restart_keeps_normal_turn_queue_entries_held() {
    let (_dir, path) = scratch_db();
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let mut originals = Vec::new();
    for kind in ["task", "message"] {
        let original = send_record(
            &db,
            &json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
            "content":"Held work","idempotencyKey":kind,"notifyOnCompletion":true}),
            &child,
            kind,
        )
        .unwrap();
        db.conn().execute("INSERT INTO turn_queue(id,session_id,principal,input_hash,content,position,created_at,session_message_id,permission_mode)
            VALUES(?1,?2,'test','hash',?3,?4,?5,?1,'ask')", params![original.id, child, original.content, originals.len() as i64, now_ms()]).unwrap();
        originals.push(original);
    }
    drop(db);
    for _ in 0..2 {
        let db = Database::open(&path).unwrap();
        for original in &originals {
            assert_eq!(get(&db, &original.id).unwrap().unwrap().status, "queued");
        }
        assert_eq!(crate::turn_queue::list(&db, None).unwrap().len(), 2);
        assert_eq!(turn_count(&db, &child), 0);
        assert!(callbacks(&db).is_empty());
    }
}

#[test]
fn recovery_and_callbacks_roll_back_together_on_storage_failure() {
    let (_dir, path) = scratch_db();
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let first = send(&db, &parent, &child, "first");
    let second = send(&db, &parent, &child, "second");
    db.conn().execute_batch("CREATE TRIGGER fail_second_recovery_callback BEFORE INSERT ON session_collaboration_messages
        WHEN NEW.kind='completion' AND EXISTS(SELECT 1 FROM session_collaboration_messages WHERE kind='completion')
        BEGIN SELECT RAISE(ABORT, 'simulated callback storage failure'); END;").unwrap();
    assert!(recover(&db).is_err());
    for original in [&first, &second] {
        let unchanged = get(&db, &original.id).unwrap().unwrap();
        assert_eq!(unchanged.status, "queued");
        assert!(unchanged.error.is_none());
    }
    assert!(callbacks(&db).is_empty());
    db.conn()
        .execute_batch("DROP TRIGGER fail_second_recovery_callback")
        .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(callbacks(&db).len(), 2);
}
