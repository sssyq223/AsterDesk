use super::*;

mod pause_outcomes;
#[path = "recovery_tests.rs"]
mod recovery_tests;

fn session(db: &Database, title: &str) -> String {
    sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            title: Some(title.into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id
}

fn send(db: &Database, source: &str, target: &str, key: &str) -> Message {
    send_record(
        db,
        &json!({"sourceSessionId":source,"pluginId":"pi.session-orchestrator",
        "content":"Review the change","idempotencyKey":key,"notifyOnCompletion":true}),
        target,
        "task",
    )
    .unwrap()
}

fn ui(role: &str, content: &str) -> sessions::UiMessage {
    serde_json::from_value(
        json!({"id":Uuid::new_v4().to_string(),"role":role,"content":content,
        "createdAt":ms_to_ts(now_ms())}),
    )
    .unwrap()
}

fn turn_count(db: &Database, session_id: &str) -> i64 {
    db.conn()
        .query_row(
            "SELECT COUNT(*) FROM turns WHERE session_id=?1",
            params![session_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn sessions_are_reused_and_send_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Existing conversation");
    let first = send(&db, &parent, &child, "one");
    assert_eq!(send(&db, &parent, &child, "one").id, first.id);
    assert_eq!(
        send(&db, &child, &parent, "reply").target_session_id,
        parent
    );
    let mismatch = send_record(
        &db,
        &json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator",
        "content":"different","idempotencyKey":"one"}),
        &child,
        "task",
    )
    .unwrap_err();
    assert!(mismatch.to_string().starts_with("IDEMPOTENCY_CONFLICT"));
    let count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn projections_expose_readable_model_names_and_session_discovery_links() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Linked child");
    db.conn()
        .execute(
            "INSERT INTO providers(id,name,created_at,updated_at) VALUES(?1,?2,?3,?3)",
            params!["provider-id", "Readable Provider", now_ms()],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO models(provider_id,model_id,display_name,updated_at) VALUES(?1,?2,?3,?4)",
            params!["provider-id", "model-id", "Readable Model", now_ms()],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE sessions SET provider_id=?1,model_id=?2 WHERE id=?3",
            params!["provider-id", "model-id", child],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at)
             VALUES(?1,?2,?3,?4)",
            params![child, parent, "pi.session-orchestrator", now_ms()],
        )
        .unwrap();

    let child_summary = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":child}),
    )
    .unwrap();
    assert_eq!(child_summary["providerName"], "Readable Provider");
    assert_eq!(child_summary["modelName"], "Readable Model");
    assert_eq!(child_summary["createdBySession"]["sessionId"], parent);

    let parent_summary = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":parent}),
    )
    .unwrap();
    assert_eq!(parent_summary["createdSessions"][0]["sessionId"], child);
    assert_eq!(parent_summary["createdSessions"][0]["available"], true);

    let listed = handle(&db, "session.collaboration.list", &json!({})).unwrap();
    let sessions = listed["sessions"].as_array().unwrap();
    assert!(sessions.iter().any(|entry| entry["sessionId"] == parent));
    assert!(sessions.iter().any(|entry| entry["sessionId"] == child));
    assert_eq!(
        sessions
            .iter()
            .find(|entry| entry["sessionId"] == child)
            .unwrap()["providerName"],
        "Readable Provider"
    );
}

#[test]
fn turn_bound_result_and_callback_are_durable_and_exactly_once() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    let turn = begin_turn(&db, &child, &message.id, None, None).unwrap();
    assert!(begin_turn(&db, &child, &message.id, None, None).is_err());
    sessions::append_message(&db, &child, &ui("user", &message.content), Some(&turn)).unwrap();
    sessions::append_message(
        &db,
        &child,
        &ui("assistant", "Authoritative final result"),
        Some(&turn),
    )
    .unwrap();
    assert!(settle_turn(&db, &turn).unwrap().is_none());
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &turn).unwrap().unwrap();
    assert_eq!(settle_turn(&db, &turn).unwrap().unwrap().id, receipt.id);
    assert_eq!(
        receipt.reply_to_message_id.as_deref(),
        Some(message.id.as_str())
    );
    assert!(!receipt.notify_on_completion);
    let result = handle(
        &db,
        "session.collaboration.result",
        &json!({"sessionId":child,"messageId":message.id}),
    )
    .unwrap();
    assert_eq!(result["ready"], true);
    assert_eq!(result["message"]["result"], "Authoritative final result");
    drop(db);
    let db = Database::open(&path).unwrap();
    let detail = sessions::get_session(&db, &child).unwrap().unwrap();
    assert_eq!(
        detail.messages[0].session_message.as_ref().unwrap()["sourceSessionId"],
        parent
    );
    assert_eq!(get(&db, &message.id).unwrap().unwrap().status, "completed");
    assert_eq!(get(&db, &receipt.id).unwrap().unwrap().status, "queued");
    assert_eq!(
        repository::pending_callbacks(&db, Some(&parent)).unwrap()[0].id,
        receipt.id
    );
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        repository::pending_callbacks(&db, Some(&parent))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        repository::pending_callbacks(&db, Some(&parent)).unwrap()[0].id,
        receipt.id
    );
    assert_eq!(turn_count(&db, &parent), 0);
}

#[test]
fn failed_turn_does_not_promote_intermediate_output() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    let turn = begin_turn(&db, &child, &message.id, None, None).unwrap();
    sessions::append_message(
        &db,
        &child,
        &ui("assistant", "I will investigate"),
        Some(&turn),
    )
    .unwrap();
    sessions::end_turn(&db, &turn, "error", Some("PROVIDER_FAILED"), None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    let failed = get(&db, &message.id).unwrap().unwrap();
    assert_eq!(failed.status, "failed");
    assert!(failed.result.is_none());
    assert_eq!(failed.error.as_deref(), Some("PROVIDER_FAILED"));
}

#[test]
fn provenance_cannot_be_forged_or_stripped_and_permissions_are_rechecked() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    db.conn()
        .execute(
            "UPDATE sessions SET permission_mode='auto' WHERE id=?1",
            params![child],
        )
        .unwrap();
    assert!(begin_turn(&db, &child, &message.id, None, None)
        .unwrap_err()
        .to_string()
        .starts_with("PERMISSION_DENIED"));
    db.conn()
        .execute(
            "UPDATE sessions SET permission_mode='ask' WHERE id=?1",
            params![child],
        )
        .unwrap();
    let turn = begin_turn(&db, &child, &message.id, None, None).unwrap();
    assert!(sessions::append_message(&db, &child, &ui("user", "forged"), Some(&turn)).is_err());
    sessions::append_message(&db, &child, &ui("user", &message.content), Some(&turn)).unwrap();
    let mut detail = sessions::get_session(&db, &child).unwrap().unwrap();
    detail.messages[0].session_message = None;
    assert!(sessions::replace_messages(&db, &child, &detail.messages).is_err());
}

#[test]
fn received_messages_support_human_edit_and_delete_without_rewriting_delivery() {
    for kind in ["task", "message"] {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pi.sqlite");
        let db = Database::open(&db_path).unwrap();
        let parent = session(&db, "Parent");
        let child = session(&db, "Child");
        let prefix = ui("user", "Previous request");
        sessions::append_message(&db, &child, &prefix, None).unwrap();
        let delivery = send_record(
            &db,
            &json!({"sourceSessionId":parent,
            "pluginId":"pi.session-orchestrator", "content":"Original request",
            "idempotencyKey":"editable", "notifyOnCompletion":true}),
            &child,
            kind,
        )
        .unwrap();
        let turn = begin_turn(&db, &child, &delivery.id, None, None).unwrap();
        let received = ui("user", &delivery.content);
        sessions::append_message(&db, &child, &received, Some(&turn)).unwrap();
        sessions::append_message(
            &db,
            &child,
            &ui("assistant", "Original answer"),
            Some(&turn),
        )
        .unwrap();
        assert!(sessions::delete_message(&db, &child, &received.id)
            .unwrap_err()
            .to_string()
            .contains("CONFLICT"));
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        settle_turn(&db, &turn).unwrap();
        let original_receipt = serde_json::to_value(get(&db, &delivery.id).unwrap()).unwrap();
        let later = ui("user", "Later unrelated request");
        sessions::append_message(&db, &child, &later, None).unwrap();
        let original = sessions::get_session(&db, &child)
            .unwrap()
            .unwrap()
            .messages;
        let mut forged = original.clone();
        forged[1].content = "Edited but attributed to the agent".into();
        assert!(sessions::replace_messages(&db, &child, &forged).is_err());

        let cut = sessions::truncate_from(&db, &child, Some(&received.id), None).unwrap();
        assert_eq!(cut.kept_count, 1);
        let stamp = cut.revision.unwrap();
        let mut human = ui("user", "My corrected request");
        human.revision_root_id = Some(stamp.root_user_id.clone());
        human.revision_count = Some(stamp.revision_count);
        human.active_revision = Some(stamp.active_revision);
        sessions::append_message(&db, &child, &human, None).unwrap();
        let edited = sessions::get_session(&db, &child)
            .unwrap()
            .unwrap()
            .messages;
        assert_eq!(edited[1].content, "My corrected request");
        assert!(edited[1].session_message.is_none());
        let restored =
            sessions::activate_message_revision(&db, &child, &received.id, 1, &[]).unwrap();
        assert_eq!(restored[1].content, "Original request");
        assert_eq!(restored[1].session_message, original[1].session_message);
        assert_eq!(
            sessions::delete_message(&db, &child, &received.id).unwrap(),
            2
        );
        assert_eq!(
            serde_json::to_value(get(&db, &delivery.id).unwrap()).unwrap(),
            original_receipt
        );
        assert!(sessions::get_session(&db, &parent)
            .unwrap()
            .unwrap()
            .messages
            .is_empty());
        drop(db);
        let reopened = Database::open(&db_path).unwrap();
        let remaining = sessions::get_session(&reopened, &child)
            .unwrap()
            .unwrap()
            .messages;
        assert_eq!(
            remaining.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec![prefix.id.as_str(), later.id.as_str()]
        );
        assert_eq!(
            serde_json::to_value(get(&reopened, &delivery.id).unwrap()).unwrap(),
            original_receipt
        );
    }
}

#[test]
fn steering_input_persists_without_inheriting_delivery_origin() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    let turn = begin_turn(&db, &child, &message.id, None, None).unwrap();

    // The delivery user row still receives host-derived origin.
    sessions::append_message(&db, &child, &ui("user", &message.content), Some(&turn)).unwrap();

    // Additional human input into the delivery turn keeps its human origin: it
    // must not be rejected as a delivery mismatch, must not inherit the
    // delivery's agent origin, and must drop a client-supplied origin.
    let mut steering = ui("user", "also update the docs");
    steering.steering = Some(true);
    steering.session_message = Some(json!({"messageId":"forged","kind":"task"}));
    assert!(sessions::append_message(&db, &child, &steering, Some(&turn)).is_err());
    steering.session_message = None;
    sessions::append_message(&db, &child, &steering, Some(&turn)).unwrap();

    let detail = sessions::get_session(&db, &child).unwrap().unwrap();
    let delivery_row = detail
        .messages
        .iter()
        .find(|m| m.content == message.content)
        .expect("delivery user persisted");
    assert!(delivery_row.session_message.is_some());
    let appended = detail
        .messages
        .iter()
        .find(|m| m.id == steering.id)
        .expect("steering message persisted");
    assert_eq!(appended.content, "also update the docs");
    assert!(appended.session_message.is_none());

    // Steering must still target the delivery's session.
    let mut wrong = ui("user", "steer into another session");
    wrong.steering = Some(true);
    assert!(sessions::append_message(&db, &parent, &wrong, Some(&turn))
        .unwrap_err()
        .to_string()
        .starts_with("PERMISSION_DENIED"));
}

#[test]
fn queued_cancellation_keeps_the_session_and_notifies_once() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    let input = json!({"sessionId":child,"messageId":message.id,"pluginId":message.plugin_id,"sourceSessionId":parent});
    handle(&db, "session.collaboration.cancel", &input).unwrap();
    handle(&db, "session.collaboration.cancel", &input).unwrap();
    assert_eq!(get(&db, &message.id).unwrap().unwrap().status, "cancelled");
    assert_eq!(
        repository::pending_callbacks(&db, Some(&parent))
            .unwrap()
            .len(),
        1
    );
    assert!(sessions::get_session(&db, &child).unwrap().is_some());
}

#[test]
fn schema_v15_upgrade_preserves_sessions_and_adds_the_ledger() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let id;
    {
        let db = Database::open(&path).unwrap();
        id = session(&db, "Existing user session");
        db.conn()
            .execute_batch(
                "DROP TABLE session_collaboration_messages; DROP TABLE session_collaboration_links;
            ALTER TABLE turn_queue DROP COLUMN session_message_id; DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins; PRAGMA user_version=15;",
            )
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(
        sessions::get_session(&db, &id)
            .unwrap()
            .unwrap()
            .summary
            .title,
        "Existing user session"
    );
    // A v15 file walks every later step in the same launch, so it lands on the
    // current version rather than the one this migration happens to produce.
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert!(crate::db::migration_backup_path(&path, 15).exists());
    assert!(repository::pending_callbacks(&db, None).unwrap().is_empty());
}

#[test]
fn deleted_creator_keeps_its_reference_and_reports_it_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let soft_parent = session(&db, "Soft parent");
    let soft_child = session(&db, "Soft child");
    for (linked, creator) in [(&child, &parent), (&soft_child, &soft_parent)] {
        db.conn()
            .execute(
                "INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at)
                 VALUES(?1,?2,?3,?4)",
                params![linked, creator, "pi.session-orchestrator", now_ms()],
            )
            .unwrap();
    }
    assert!(sessions::delete_session(&db, &parent).unwrap());
    db.conn()
        .execute(
            "UPDATE sessions SET deleted_at=?1 WHERE id=?2",
            params![now_ms(), soft_parent],
        )
        .unwrap();

    let removed = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":child}),
    )
    .unwrap();
    assert_eq!(removed["createdBySession"]["sessionId"], parent);
    // Without the session row the title falls back to the referenced id.
    assert_eq!(removed["createdBySession"]["title"], parent);
    assert_eq!(removed["createdBySession"]["available"], false);

    let soft_removed = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":soft_child}),
    )
    .unwrap();
    assert_eq!(soft_removed["createdBySession"]["sessionId"], soft_parent);
    assert_eq!(soft_removed["createdBySession"]["title"], "Soft parent");
    assert_eq!(soft_removed["createdBySession"]["available"], false);
}

#[test]
fn deleted_message_source_survives_the_ledger_and_reports_an_unavailable_peer() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    assert!(sessions::delete_session(&db, &parent).unwrap());
    // source_session_id has no foreign key, so the delivered row survives.
    assert_eq!(get(&db, &message.id).unwrap().unwrap().status, "queued");

    let summary = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":child}),
    )
    .unwrap();
    assert_eq!(summary["currentTask"]["senderSession"]["sessionId"], parent);
    assert_eq!(summary["currentTask"]["senderSession"]["available"], false);
    assert_eq!(summary["recentExchanges"][0]["peer"]["sessionId"], parent);
    assert_eq!(summary["recentExchanges"][0]["peer"]["available"], false);
}

#[test]
fn begin_turn_twice_reports_conflict_without_a_second_turn() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    let turn = begin_turn(&db, &child, &message.id, None, None).unwrap();
    let conflict = begin_turn(&db, &child, &message.id, None, None).unwrap_err();
    assert_eq!(
        conflict.to_string(),
        "CONFLICT: session message already claimed or settled"
    );
    assert_eq!(get(&db, &message.id).unwrap().unwrap().turn_id, Some(turn));
    assert_eq!(turn_count(&db, &child), 1);
}

#[test]
fn a_claim_that_loses_the_race_returns_conflict_and_rolls_back() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let child = session(&db, "Child");
    let message = send(&db, &parent, &child, "one");
    // Simulates another actor settling the queued message between the read at
    // the start of begin_turn and its conditional claim.
    db.conn()
        .execute_batch(
            "CREATE TRIGGER settle_during_claim AFTER INSERT ON turns
             BEGIN
               UPDATE session_collaboration_messages SET status='cancelled'
               WHERE target_session_id=NEW.session_id AND status='queued';
             END;",
        )
        .unwrap();
    let conflict = begin_turn(&db, &child, &message.id, None, None).unwrap_err();
    assert!(conflict.to_string().starts_with("CONFLICT"));
    // The claim changed no row, so the transaction rolled back completely.
    assert_eq!(turn_count(&db, &child), 0);
    assert_eq!(get(&db, &message.id).unwrap().unwrap().status, "queued");
}

#[test]
fn delegated_memory_is_explicit_transactional_and_idempotent() {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let parent = session(&db, "Parent");
    let input = json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator","content":"Draft plan","title":"Worker","idempotencyKey":"memory-spawn","memoryEnabled":true});
    let error = spawn(&db, &input).unwrap_err().to_string();
    assert!(error.contains("PERMISSION_DENIED"), "{error}");
    let count: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(
        count, 1,
        "failed authorization must roll back worker creation"
    );
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":[parent],"assistantEnabled":false}),
    )
    .unwrap();
    let result = spawn(&db, &input).unwrap();
    let worker = result["sessionId"].as_str().unwrap();
    let settings = db.get_setting("activeMemory").unwrap().unwrap();
    assert!(settings["sessionIds"]
        .as_array()
        .unwrap()
        .contains(&json!(worker)));
    assert!(settings["sessionIds"]
        .as_array()
        .unwrap()
        .contains(&json!(parent)));
    assert_eq!(settings["assistantEnabled"], false);
    assert_eq!(spawn(&db, &input).unwrap()["sessionId"], worker);
    let mut changed = input.clone();
    changed["memoryEnabled"] = json!(false);
    assert!(spawn(&db, &changed)
        .unwrap_err()
        .to_string()
        .contains("different memory choice"));
    let disable = json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator","sessionId":worker,"content":"Continue","idempotencyKey":"memory-disable","memoryEnabled":false});
    assert!(handle(&db, "session.collaboration.send", &disable)
        .unwrap_err()
        .to_string()
        .contains("AGENT_BUSY"));
    db.conn().execute("UPDATE session_collaboration_messages SET status='completed' WHERE target_session_id=?1", params![worker]).unwrap();
    handle(&db, "session.collaboration.send", &disable).unwrap();
    let settings = db.get_setting("activeMemory").unwrap().unwrap();
    assert_eq!(settings["sessionIds"], json!([parent]));
    let mut invalid = disable.clone();
    invalid["idempotencyKey"] = json!("invalid-memory");
    invalid["memoryEnabled"] = json!("yes");
    assert!(handle(&db, "session.collaboration.send", &invalid)
        .unwrap_err()
        .to_string()
        .contains("must be boolean"));
    let plain = json!({"sourceSessionId":parent,"pluginId":"pi.session-orchestrator","sessionId":worker,"content":"Continue","idempotencyKey":"memory-omitted"});
    handle(&db, "session.collaboration.send", &plain).unwrap();
    assert_eq!(db.get_setting("activeMemory").unwrap().unwrap(), settings);
}

#[test]
fn callback_deduplicates_only_consumed_identical_turn_bound_replies() {
    for (report_status, final_status, result, suppress) in [
        ("completed", "completed", "Done", true),
        ("completed", "completed", "Additional result", false),
        ("queued", "completed", "Done", false),
        ("failed", "completed", "Done", false),
        ("completed", "failed", "Done", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        let parent = session(&db, "Parent");
        let worker = session(&db, "Worker");
        let mut original = send(&db, &parent, &worker, "task");
        let turn = begin_turn(&db, &worker, &original.id, None, None).unwrap();
        let report = send_record(
            &db,
            &json!({"sourceSessionId":worker,"sourceTurnId":turn,
            "pluginId":"pi.session-orchestrator","content":"Done","idempotencyKey":"report"}),
            &parent,
            "message",
        )
        .unwrap();
        assert_eq!(
            report.reply_to_message_id.as_deref(),
            Some(original.id.as_str())
        );
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET status=?2 WHERE id=?1",
                params![report.id, report_status],
            )
            .unwrap();
        original.status = final_status.into();
        original.result = Some(result.into());
        if final_status == "failed" {
            original.error = Some("failure after report".into());
        }
        let callback = settlement::callback(&db, &original).unwrap();
        assert_eq!(callback.is_none(), suppress);
        let replay = settlement::callback(&db, &original).unwrap();
        assert_eq!(
            callback.as_ref().map(|m| &m.id),
            replay.as_ref().map(|m| &m.id)
        );
        assert!(repository::get(&db, &original.id).unwrap().is_some());
    }
}

#[test]
fn assistant_report_waits_for_completion_receipt_even_after_identical_early_message() {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let assistant = session(&db, "Assistant");
    crate::assistant_identity::register(&db, &assistant).unwrap();
    let worker = session(&db, "Worker");
    let dispatch = sessions::begin_turn(&db, &assistant, None, None).unwrap();
    let original = send(&db, &assistant, &worker, "task");
    assert!(
        sessions::end_turn(&db, &dispatch, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    let worker_turn = begin_turn(&db, &worker, &original.id, None, None).unwrap();
    let early = send_record(
        &db,
        &json!({"sourceSessionId":worker,"sourceTurnId":worker_turn,
        "pluginId":"pi.session-orchestrator","content":"Done","idempotencyKey":"early-report"}),
        &assistant,
        "message",
    )
    .unwrap();
    let early_turn = begin_turn(&db, &assistant, &early.id, None, None).unwrap();
    assert!(
        sessions::end_turn(&db, &early_turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    settle_turn(&db, &early_turn).unwrap();
    sessions::append_message(&db, &worker, &ui("assistant", "Done"), Some(&worker_turn)).unwrap();
    sessions::end_turn(&db, &worker_turn, "completed", None, None, false).unwrap();
    let receipt = settle_turn(&db, &worker_turn).unwrap().unwrap();
    assert_eq!(receipt.kind, "completion");
    assert_eq!(
        receipt.reply_to_message_id.as_deref(),
        Some(original.id.as_str())
    );
    assert_eq!(
        settle_turn(&db, &worker_turn).unwrap().unwrap().id,
        receipt.id
    );
    let report_turn = begin_turn(&db, &assistant, &receipt.id, None, None).unwrap();
    let notification = sessions::end_turn(&db, &report_turn, "completed", None, None, true)
        .unwrap()
        .notification
        .unwrap();
    let metadata = notification.assistant_report.unwrap();
    assert_eq!(metadata.task_message_id, original.id);
    assert_eq!(metadata.callback_message_id, receipt.id);
    assert!(
        sessions::end_turn(&db, &report_turn, "completed", None, None, true)
            .unwrap()
            .notification
            .is_none()
    );
    assert_eq!(
        crate::notifications::list(&db, false, 50).unwrap().0.len(),
        1
    );
    crate::notifications::clear(&db).unwrap();
    assert_eq!(
        settle_turn(&db, &worker_turn).unwrap().unwrap().id,
        receipt.id
    );
    assert!(crate::notifications::list(&db, false, 50)
        .unwrap()
        .0
        .is_empty());
}
#[test]
fn collaboration_steering_preserves_origin_and_settles_all_receipts() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let source = session(&db, "Source");
    let target = session(&db, "Target");
    let original = send(&db, &source, &target, "first");
    let turn = begin_turn(&db, &target, &original.id, None, None).unwrap();
    sessions::append_message(&db, &target, &ui("user", &original.content), Some(&turn)).unwrap();
    let extra = send(&db, &source, &target, "extra");
    let request = json!({"sessionId":target,"messageId":extra.id,"turnId":turn});
    handle(&db, "session.collaboration.prepareSteer", &request).unwrap();
    assert_eq!(get(&db, &extra.id).unwrap().unwrap().status, "queued");
    let mut row = ui("user", &extra.content);
    row.id = extra.id.clone();
    row.steering = Some(true);
    row.session_message = Some(repository::origin(&extra));
    let mut wrong = row.clone();
    wrong.content = "forged content".into();
    assert!(sessions::append_message(&db, &target, &wrong, Some(&turn)).is_err());
    assert!(sessions::append_message(&db, &source, &row, Some(&turn)).is_err());
    sessions::append_message(&db, &target, &row, Some(&turn)).unwrap();
    let bound = get(&db, &extra.id).unwrap().unwrap();
    assert_eq!(bound.status, "running");
    assert_eq!(bound.turn_id.as_deref(), Some(turn.as_str()));
    let detail = sessions::get_session(&db, &target).unwrap().unwrap();
    assert_eq!(
        detail
            .messages
            .iter()
            .find(|m| m.id == extra.id)
            .unwrap()
            .session_message,
        row.session_message
    );
    sessions::append_message(
        &db,
        &target,
        &ui("assistant", "Both inputs processed"),
        Some(&turn),
    )
    .unwrap();
    sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
    settle_turn(&db, &turn).unwrap();
    settle_turn(&db, &turn).unwrap();
    for id in [&original.id, &extra.id] {
        let receipt = get(&db, id).unwrap().unwrap();
        assert_eq!(receipt.status, "completed");
        assert_eq!(receipt.result.as_deref(), Some("Both inputs processed"));
        let count:i64=db.conn().query_row("SELECT COUNT(*) FROM session_collaboration_messages WHERE reply_to_message_id=?1 AND kind='completion'", params![id],|r|r.get(0)).unwrap();
        assert_eq!(count, 1);
    }
    assert!(handle(&db, "session.collaboration.prepareSteer", &request).is_err());
}

#[test]
fn upgrades_v24_turn_index_without_losing_receipts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let source = session(&db, "Source");
    let target = session(&db, "Target");
    let original = send(&db, &source, &target, "saved");
    db.conn().execute_batch("DROP INDEX idx_session_collaboration_turn;
        CREATE UNIQUE INDEX idx_session_collaboration_turn ON session_collaboration_messages(turn_id) WHERE turn_id IS NOT NULL;
        PRAGMA user_version=24;").unwrap();
    drop(db);
    let migrated = Database::open(&path).unwrap();
    assert_eq!(
        get(&migrated, &original.id).unwrap().unwrap().content,
        original.content
    );
    let unique:i64=migrated.conn().query_row("SELECT [unique] FROM pragma_index_list('session_collaboration_messages') WHERE name='idx_session_collaboration_turn'",[],|r|r.get(0)).unwrap();
    assert_eq!(unique, 0);
    let version: i64 = migrated
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, crate::db::SCHEMA_VERSION);
}

#[test]
fn session_communication_agent_mode_error_distinguishes_source_and_target() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let agent_source = session(&db, "Assistant");
    let plan_target = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            title: Some("Plan Worker".into()),
            mode: Some("plan".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    let err = send_record(
        &db,
        &json!({
            "sourceSessionId": agent_source,
            "sourceTurnId": "turn-1",
            "pluginId": "pi.session-orchestrator",
            "content": "Continue review",
            "idempotencyKey": "mode-check-target"
        }),
        &plan_target,
        "task",
    )
    .unwrap_err()
    .to_string();
    assert!(
        err.contains("session communication requires Agent mode"),
        "{err}"
    );
    assert!(err.contains("target session is in plan mode"), "{err}");
    assert!(err.contains("spawn a new Agent session instead"), "{err}");

    let agent_target = session(&db, "Agent Worker");
    let source_err = send_record(
        &db,
        &json!({
            "sourceSessionId": plan_target,
            "sourceTurnId": "turn-2",
            "pluginId": "pi.session-orchestrator",
            "content": "Dispatch from plan",
            "idempotencyKey": "mode-check-source"
        }),
        &agent_target,
        "task",
    )
    .unwrap_err()
    .to_string();
    assert!(
        source_err.contains("session communication requires Agent mode"),
        "{source_err}"
    );
    assert!(
        source_err.contains("source session is in plan mode"),
        "{source_err}"
    );
}

#[test]
fn spawn_project_path_validates_registered_projects_worktrees_and_caller_scope() {
    use std::process::Command;

    let temp = tempfile::tempdir().unwrap();
    let db = Database::open(&temp.path().join("pi.sqlite")).unwrap();

    let repo_a = temp.path().join("repo-a");
    let worktree_a = temp.path().join("repo-a-wt");
    let repo_b = temp.path().join("repo-b");
    let unregistered = temp.path().join("unregistered");
    for dir in [&repo_a, &repo_b, &unregistered] {
        std::fs::create_dir(dir).unwrap();
    }
    let git = |root: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&repo_a, &["init"]);
    git(
        &repo_a,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "init",
        ],
    );
    git(
        &repo_a,
        &["worktree", "add", "-b", "wt", worktree_a.to_str().unwrap()],
    );

    db.ensure_project(repo_a.to_str().unwrap(), true).unwrap();
    db.ensure_project(repo_b.to_str().unwrap(), true).unwrap();

    let assistant = session(&db, "Assistant");
    crate::assistant_identity::register(&db, &assistant).unwrap();
    let assistant_turn = sessions::begin_turn(&db, &assistant, None, None).unwrap();

    // 1. Registered project path succeeds for assistant and binds worker workspace.
    let spawned_a = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let worker_a = spawned_a["sessionId"].as_str().unwrap();
    let worker_a_detail = sessions::get_session(&db, worker_a).unwrap().unwrap();
    let expected_a = crate::db::canonical_project_path(
        &std::fs::canonicalize(&repo_a).unwrap().to_string_lossy(),
    );
    assert_eq!(worker_a_detail.summary.project_path, expected_a);

    // 2. Verified linked Git worktree of a registered project succeeds for assistant.
    let spawned_wt = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review worktree",
            "idempotencyKey": "spawn-wt",
            "projectPath": worktree_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let worker_wt = spawned_wt["sessionId"].as_str().unwrap();
    let worker_wt_detail = sessions::get_session(&db, worker_wt).unwrap().unwrap();
    let expected_wt = crate::db::canonical_project_path(
        &std::fs::canonicalize(&worktree_a)
            .unwrap()
            .to_string_lossy(),
    );
    assert_eq!(worker_wt_detail.summary.project_path, expected_wt);

    // 3. Idempotent retry with same projectPath succeeds; different projectPath conflicts.
    let retry_ok = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_a.to_str().unwrap()
        }),
    )
    .unwrap();
    assert_eq!(retry_ok["sessionId"].as_str().unwrap(), worker_a);
    let retry_conflict = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Review repo A",
            "idempotencyKey": "spawn-repo-a",
            "projectPath": repo_b.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(
        retry_conflict.contains("IDEMPOTENCY_CONFLICT"),
        "{retry_conflict}"
    );

    // 4. Unregistered directory and relative paths are rejected.
    let unreg_err = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Inspect outside",
            "idempotencyKey": "spawn-unreg",
            "projectPath": unregistered.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(unreg_err.contains("PERMISSION_DENIED"), "{unreg_err}");
    let rel_err = spawn(
        &db,
        &json!({
            "sourceSessionId": assistant,
            "sourceTurnId": assistant_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Inspect relative",
            "idempotencyKey": "spawn-rel",
            "projectPath": "relative/path"
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(rel_err.contains("INVALID_ARGUMENT"), "{rel_err}");

    // 5. Ordinary project-bound session cannot cross-project spawn into repo B,
    //    but may spawn into its own verified linked worktree.
    let ordinary_a = sessions::create_session_with_options(
        &db,
        sessions::SessionCreateOptions {
            title: Some("Ordinary A".into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            project_path: expected_a.clone(),
            ..Default::default()
        },
    )
    .unwrap()
    .id;
    let ordinary_turn = sessions::begin_turn(&db, &ordinary_a, None, None).unwrap();
    let cross_err = spawn(
        &db,
        &json!({
            "sourceSessionId": ordinary_a,
            "sourceTurnId": ordinary_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Cross project",
            "idempotencyKey": "spawn-cross",
            "projectPath": repo_b.to_str().unwrap()
        }),
    )
    .unwrap_err()
    .to_string();
    assert!(cross_err.contains("PERMISSION_DENIED"), "{cross_err}");

    let same_repo_wt = spawn(
        &db,
        &json!({
            "sourceSessionId": ordinary_a,
            "sourceTurnId": ordinary_turn,
            "pluginId": "pi.session-orchestrator",
            "content": "Worktree sibling",
            "idempotencyKey": "spawn-same-wt",
            "projectPath": worktree_a.to_str().unwrap()
        }),
    )
    .unwrap();
    let sibling_detail = sessions::get_session(&db, same_repo_wt["sessionId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(sibling_detail.summary.project_path, expected_wt);
}
