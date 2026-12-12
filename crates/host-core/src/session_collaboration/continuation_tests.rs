use super::*;
use crate::session_collaboration as collaboration;

struct Fixture {
    _dir: tempfile::TempDir,
    db: Database,
    input: Value,
    turn: String,
    report: String,
}
fn ui(role: &str, content: &str) -> sessions::UiMessage {
    serde_json::from_value(
        json!({"id":Uuid::new_v4().to_string(),"role":role,"content":content,
        "status":"complete","createdAt":ms_to_ts(now_ms())}),
    )
    .unwrap()
}
fn session(db: &Database) -> String {
    sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )
    .unwrap()
    .id
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let source = session(&db);
        let worker = session(&db);
        crate::assistant_identity::register(&db, &source).unwrap();
        let sent=collaboration::handle(&db,"session.collaboration.send",&json!({"sourceSessionId":source,
            "sessionId":worker,"pluginId":"test","content":"original task","idempotencyKey":"one","kind":"task"})).unwrap();
        let id = sent["message"]["id"].as_str().unwrap();
        let original_turn = collaboration::begin_turn(&db, &worker, id, None, None).unwrap();
        sessions::end_turn(&db, &original_turn, "aborted", None, None, false).unwrap();
        collaboration::recover(&db).unwrap();
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET updated_at=100 WHERE id=?1",
                params![id],
            )
            .unwrap();
        let turn = sessions::begin_turn(&db, &worker, None, None).unwrap();
        sessions::append_message(
            &db,
            &worker,
            &ui("user", "Please continue manually"),
            Some(&turn),
        )
        .unwrap();
        let report = ui("assistant", "  Exact final <script>report</script>\n");
        sessions::append_message(&db, &worker, &report, Some(&turn)).unwrap();
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        let input = json!({"sourceSessionId":source,"workerSessionId":worker,"originalMessageId":id,"originalTurnId":original_turn});
        Self {
            _dir: dir,
            db,
            input,
            turn,
            report: report.id,
        }
    }
    fn preview(&self) -> Value {
        handle(&self.db, &self.input, false).unwrap()
    }
    fn confirm_input(&self) -> Value {
        let candidate = self.preview()["candidates"][0].clone();
        assert!(!candidate.is_null());
        let mut input = self.input.clone();
        for key in ["reportTurnId", "reportMessageId", "reportDigest"] {
            input[key] = candidate[key].clone();
        }
        input["confirmation"] = json!(true);
        input
    }
}

#[test]
fn initial_handback_returns_the_persisted_message() {
    let f = Fixture::new();
    let input = f.confirm_input();
    f.db.conn().execute_batch(
        "CREATE TRIGGER shift_manual_continuation_time AFTER INSERT ON session_collaboration_messages
         WHEN NEW.idempotency_key LIKE 'manual-continuation:%'
         BEGIN UPDATE session_collaboration_messages SET created_at=created_at+1000,
         updated_at=updated_at+1000 WHERE id=NEW.id; END;",
    ).unwrap();
    let initial = handle(&f.db, &input, true).unwrap();
    let saved = repository::get(&f.db, initial["message"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(initial["message"], serde_json::to_value(saved).unwrap());
    assert_eq!(
        handle(&f.db, &input, true).unwrap()["message"],
        initial["message"]
    );
}

#[test]
fn explicit_handback_is_durable_exact_nonexecuting_and_not_acceptance() {
    let f = Fixture::new();
    let input = f.confirm_input();
    let original = repository::get(&f.db, f.input["originalMessageId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let result = handle(&f.db, &input, true).unwrap();
    assert_eq!(result["message"]["status"], "completed");
    assert!(result["message"].get("turnId").is_none());
    assert_eq!(
        result["message"]["result"],
        "  Exact final <script>report</script>\n"
    );
    assert_eq!(result["message"]["replyToMessageId"], original.id);
    assert_eq!(
        result["callback"]["sourceSessionId"],
        f.input["workerSessionId"]
    );
    assert_eq!(
        result["callback"]["targetSessionId"],
        f.input["sourceSessionId"]
    );
    let body: Value =
        serde_json::from_str(result["callback"]["content"].as_str().unwrap()).unwrap();
    assert_eq!(body["manualContinuation"]["pendingReview"], true);
    assert_eq!(body["result"], result["message"]["result"]);
    assert!(body["turnId"].is_null());
    let after = repository::get(&f.db, &original.id).unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&original).unwrap(),
        serde_json::to_value(after).unwrap()
    );
    let (turn, queued): (String, i64) =
        f.db.conn()
            .query_row(
                "SELECT turn_id,(SELECT COUNT(*) FROM turn_queue) FROM messages WHERE id=?1",
                params![f.report],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
    assert_eq!(turn, f.turn);
    assert_eq!(queued, 0);
    let adopted = result["message"]["id"].as_str().unwrap();
    assert!(collaboration::begin_turn(
        &f.db,
        original.target_session_id.as_str(),
        adopted,
        None,
        None
    )
    .is_err());
    let callback = result["callback"]["id"].as_str().unwrap();
    let consuming =
        collaboration::begin_turn(&f.db, &original.source_session_id, callback, None, None)
            .unwrap();
    let notification = sessions::end_turn(&f.db, &consuming, "completed", None, None, true)
        .unwrap()
        .notification
        .unwrap();
    assert_eq!(
        notification.assistant_report.unwrap().task_message_id,
        adopted
    );
    let retry = handle(&f.db, &input, true).unwrap();
    assert_eq!(retry["message"], result["message"]);
    assert_eq!(retry["replayed"], true);
    let path = f._dir.path().join("test.sqlite");
    drop(f.db);
    let db = Database::open(&path).unwrap();
    assert_eq!(handle(&db, &input, true).unwrap()["message"]["id"], adopted);
}

#[test]
fn wrong_owner_worker_receipt_turn_report_and_unconfirmed_text_fail_closed() {
    let f = Fixture::new();
    let input = f.confirm_input();
    for key in [
        "sourceSessionId",
        "workerSessionId",
        "originalMessageId",
        "originalTurnId",
        "reportTurnId",
        "reportMessageId",
        "reportDigest",
    ] {
        let mut bad = input.clone();
        bad[key] = json!("wrong");
        assert!(handle(&f.db, &bad, true).is_err(), "{key}");
    }
    let mut bad = input.clone();
    bad["confirmation"] = json!(false);
    assert!(handle(&f.db, &bad, true).is_err());
    let mut bad = input.clone();
    bad["content"] = json!("forged");
    assert!(handle(&f.db, &bad, true).is_err());
    let good = handle(&f.db, &input, true).unwrap();
    let mut conflict = input.clone();
    conflict["reportMessageId"] = json!("another");
    assert!(handle(&f.db, &conflict, true)
        .unwrap_err()
        .to_string()
        .starts_with("IDEMPOTENCY_CONFLICT"));
    assert_eq!(
        handle(&f.db, &input, true).unwrap()["callback"]["id"],
        good["callback"]["id"]
    );
}

#[test]
fn terminal_chronology_and_report_integrity_are_rechecked_at_confirmation() {
    for mutation in [
        "UPDATE turns SET status='running' WHERE id=?1",
        "UPDATE turns SET status='aborted' WHERE id=?1",
        "UPDATE turns SET status='error' WHERE id=?1",
        "UPDATE turns SET error_code='failed' WHERE id=?1",
        "UPDATE turns SET started_at=1 WHERE id=?1",
        "UPDATE messages SET text='changed' WHERE turn_id=?1 AND role='assistant'",
        "UPDATE messages SET text='' WHERE turn_id=?1 AND role='assistant'",
        "UPDATE messages SET is_error=1 WHERE turn_id=?1 AND role='assistant'",
        "UPDATE messages SET role='tool' WHERE turn_id=?1 AND role='assistant'",
        "UPDATE messages SET role='assistant' WHERE turn_id=?1 AND role='user'",
    ] {
        let f = Fixture::new();
        let input = f.confirm_input();
        f.db.conn().execute(mutation, params![f.turn]).unwrap();
        assert!(handle(&f.db, &input, true).is_err(), "{mutation}");
    }
}

#[test]
fn original_status_permissions_and_deleted_sessions_are_not_bypassed() {
    for mutation in [
        "UPDATE sessions SET deleted_at=1 WHERE id=?1",
        "UPDATE sessions SET mode='plan' WHERE id=?1",
        "UPDATE sessions SET permission_mode='auto' WHERE id=?1",
    ] {
        for key in ["sourceSessionId", "workerSessionId"] {
            let f = Fixture::new();
            let input = f.confirm_input();
            f.db.conn()
                .execute(mutation, params![f.input[key].as_str().unwrap()])
                .unwrap();
            assert!(handle(&f.db, &input, true).is_err(), "{mutation} {key}");
        }
    }
    for status in ["completed", "failed", "cancelled", "running", "queued"] {
        let f = Fixture::new();
        let input = f.confirm_input();
        f.db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET status=?2 WHERE id=?1",
                params![f.input["originalMessageId"].as_str().unwrap(), status],
            )
            .unwrap();
        assert!(handle(&f.db, &input, true).is_err());
    }
}

#[test]
fn collaboration_turns_and_reports_with_provenance_are_not_candidates() {
    let f = Fixture::new();
    let mut message = repository::get(&f.db, f.input["originalMessageId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    message.id = Uuid::new_v4().to_string();
    message.turn_id = Some(f.turn.clone());
    message.status = "completed".into();
    repository::insert(&f.db, &message, "collaboration-turn").unwrap();
    assert_eq!(f.preview()["candidates"], json!([]));
}

#[test]
fn later_same_turn_output_invalidates_selected_report_and_busy_worker_blocks() {
    let f = Fixture::new();
    let input = f.confirm_input();
    sessions::append_message(
        &f.db,
        f.input["workerSessionId"].as_str().unwrap(),
        &ui("assistant", "new final"),
        Some(&f.turn),
    )
    .unwrap();
    assert!(handle(&f.db, &input, true).is_err());
    sessions::begin_turn(
        &f.db,
        f.input["workerSessionId"].as_str().unwrap(),
        None,
        None,
    )
    .unwrap();
    assert!(handle(&f.db, &f.input, false)
        .unwrap_err()
        .to_string()
        .contains("AGENT_BUSY"));
}

#[test]
fn oversized_reports_and_steering_initiators_are_excluded() {
    let f = Fixture::new();
    sessions::append_message(
        &f.db,
        f.input["workerSessionId"].as_str().unwrap(),
        &ui("assistant", &"x".repeat(REPORT_LIMIT + 1)),
        Some(&f.turn),
    )
    .unwrap();
    assert_eq!(f.preview()["candidates"], json!([]));
    let f = Fixture::new();
    let worker = f.input["workerSessionId"].as_str().unwrap();
    let turn = sessions::begin_turn(&f.db, worker, None, None).unwrap();
    let mut user = ui("user", "steering");
    user.steering = Some(true);
    sessions::append_message(&f.db, worker, &user, Some(&turn)).unwrap();
    sessions::append_message(
        &f.db,
        worker,
        &ui("assistant", "not ordinary initiation"),
        Some(&turn),
    )
    .unwrap();
    sessions::end_turn(&f.db, &turn, "completed", None, None, false).unwrap();
    assert_eq!(f.preview()["candidates"].as_array().unwrap().len(), 1);
}

#[test]
fn selected_older_report_is_not_replaced_by_latest_and_second_adoption_conflicts() {
    let f = Fixture::new();
    let first = f.confirm_input();
    let worker = f.input["workerSessionId"].as_str().unwrap();
    let next = sessions::begin_turn(&f.db, worker, None, None).unwrap();
    sessions::append_message(
        &f.db,
        worker,
        &ui("user", "another continuation"),
        Some(&next),
    )
    .unwrap();
    sessions::append_message(
        &f.db,
        worker,
        &ui("assistant", "different final report"),
        Some(&next),
    )
    .unwrap();
    sessions::end_turn(&f.db, &next, "completed", None, None, false).unwrap();
    let second = f.confirm_input();
    assert_ne!(first["reportTurnId"], second["reportTurnId"]);
    assert_eq!(f.preview()["candidates"].as_array().unwrap().len(), 2);
    let adopted = handle(&f.db, &first, true).unwrap();
    assert_eq!(
        adopted["message"]["result"],
        "  Exact final <script>report</script>\n"
    );
    assert!(handle(&f.db, &second, true)
        .unwrap_err()
        .to_string()
        .contains("IDEMPOTENCY_CONFLICT"));
}

#[test]
fn provenance_and_nonfinal_transcript_metadata_are_rejected_without_ledger_binding() {
    for field in ["provenance", "aborted", "streaming", "error"] {
        let f = Fixture::new();
        let worker = f.input["workerSessionId"].as_str().unwrap();
        let mut report = sessions::get_session_message(&f.db, worker, &f.report)
            .unwrap()
            .unwrap();
        if field == "provenance" {
            report.session_message = Some(json!({"messageId":"removed-collaboration"}));
        } else {
            report.status = Some(field.into());
        }
        let (record, _) = sessions::ui_to_record(&report);
        assert!(crate::transcripts::update_message(f.db.data_dir(), worker, &record).unwrap());
        assert_eq!(f.preview()["candidates"], json!([]), "{field}");
    }
}

#[test]
fn task_grant_revocation_and_expiry_are_rechecked_without_new_authority() {
    for (revoked, expires) in [(Some(1_i64), now_ms() + 100_000), (None, 1_i64)] {
        let f = Fixture::new();
        let input = f.confirm_input();
        f.db.conn().execute("INSERT INTO assistant_task_grants(id,task_id,source_session_id,source_turn_id,plugin_id,project_path,permission_ceiling,provider_id,model_id,created_at,expires_at,max_deliveries,revoked_at,remaining_hops)
            VALUES('grant','task',?1,'source-turn','test','workspace','ask','provider','model',1,?2,1,?3,2)",
            params![f.input["sourceSessionId"].as_str().unwrap(), expires, revoked]).unwrap();
        f.db.conn().execute("INSERT INTO assistant_task_deliveries(grant_id,delivery_key,message_id,request_json,provider_id,model_id) VALUES('grant','key',?1,'{}','provider','model')",
            params![f.input["originalMessageId"].as_str().unwrap()]).unwrap();
        assert!(handle(&f.db, &input, true)
            .unwrap_err()
            .to_string()
            .contains("revoked or expired"));
    }
}

#[test]
fn callback_failure_rolls_back_adoption_and_lineage() {
    let f = Fixture::new();
    let input = f.confirm_input();
    let count: i64 =
        f.db.conn()
            .query_row(
                "SELECT COUNT(*) FROM session_collaboration_messages",
                [],
                |r| r.get(0),
            )
            .unwrap();
    f.db.conn().execute_batch("CREATE TEMP TRIGGER reject_handback_callback BEFORE INSERT ON session_collaboration_messages WHEN NEW.kind='completion' BEGIN SELECT RAISE(ABORT,'test callback failure'); END;").unwrap();
    assert!(handle(&f.db, &input, true).is_err());
    assert_eq!(
        count,
        f.db.conn()
            .query_row(
                "SELECT COUNT(*) FROM session_collaboration_messages",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap()
    );
    assert_eq!(
        0,
        f.db.conn()
            .query_row("SELECT COUNT(*) FROM kv WHERE ns=?1", params![NS], |r| r
                .get::<_, i64>(0))
            .unwrap()
    );
    f.db.conn()
        .execute_batch("DROP TRIGGER reject_handback_callback;")
        .unwrap();
    assert_eq!(handle(&f.db, &input, true).unwrap()["replayed"], false);
}

#[test]
fn absent_original_turn_is_explicitly_empty_and_missing_turn_guard_is_rejected() {
    let mut f = Fixture::new();
    f.db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET turn_id=NULL WHERE id=?1",
            params![f.input["originalMessageId"].as_str().unwrap()],
        )
        .unwrap();
    f.input["originalTurnId"] = Value::Null;
    assert_eq!(f.preview()["candidates"], json!([]));
    f.input.as_object_mut().unwrap().remove("originalTurnId");
    assert!(handle(&f.db, &f.input, false).is_err());
}

#[test]
fn worker_queue_and_hard_session_deletion_fail_closed() {
    let f = Fixture::new();
    let input = f.confirm_input();
    let worker = f.input["workerSessionId"].as_str().unwrap();
    f.db.conn().execute("INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,created_at) VALUES('queued',?1,'desktop','hash','next','ask',1,1)",params![worker]).unwrap();
    assert!(handle(&f.db, &input, true)
        .unwrap_err()
        .to_string()
        .contains("AGENT_BUSY"));
    for key in ["sourceSessionId", "workerSessionId"] {
        let f = Fixture::new();
        let input = f.confirm_input();
        f.db.conn()
            .execute(
                "DELETE FROM sessions WHERE id=?1",
                params![f.input[key].as_str().unwrap()],
            )
            .unwrap();
        assert!(handle(&f.db, &input, true).is_err());
    }
}

#[test]
fn historical_model_mismatch_does_not_poison_other_reports() {
    let f = Fixture::new();
    let worker = f.input["workerSessionId"].as_str().unwrap();
    let source = f.input["sourceSessionId"].as_str().unwrap();
    let original = f.input["originalMessageId"].as_str().unwrap();
    let project = crate::db::canonical_project_path(&f._dir.path().to_string_lossy()).unwrap();
    sessions::move_session_project(&f.db, worker, &project).unwrap();
    f.db.conn()
        .execute(
            "UPDATE sessions SET provider_id='provider',model_id='model' WHERE id=?1",
            params![worker],
        )
        .unwrap();
    f.db.conn()
        .execute(
            "UPDATE turns SET provider_id='provider',model_id='model' WHERE id=?1",
            params![f.turn],
        )
        .unwrap();
    let now = now_ms();
    f.db.conn().execute("INSERT INTO assistant_task_grants (id,task_id,source_session_id,source_turn_id,plugin_id,project_path,permission_ceiling,provider_id,model_id,created_at,expires_at,max_deliveries,remaining_hops) VALUES ('test-grant','test-task',?1,'source-turn','asterdesk.desktop-assistant',?2,'ask','provider','model',?3,?4,2,8)", params![source,project,now,now+60000]).unwrap();
    f.db.conn().execute("INSERT INTO assistant_task_deliveries (grant_id,delivery_key,message_id,request_json,provider_id,model_id) VALUES ('test-grant','original',?1,'{}','provider','model')",params![original]).unwrap();
    let good = f.preview();
    assert_eq!(good["candidates"].as_array().unwrap().len(), 1);
    let valid = f.confirm_input();
    let bad_turn =
        sessions::begin_turn(&f.db, worker, Some("provider"), Some("other-model")).unwrap();
    let report = ui("assistant", "A report from a different model");
    sessions::append_message(
        &f.db,
        worker,
        &ui("user", "A separate manual check"),
        Some(&bad_turn),
    )
    .unwrap();
    sessions::append_message(&f.db, worker, &report, Some(&bad_turn)).unwrap();
    sessions::end_turn(&f.db, &bad_turn, "completed", None, None, false).unwrap();
    assert_eq!(f.preview()["candidates"], good["candidates"]);
    let mut invalid = valid.clone();
    invalid["reportTurnId"] = json!(bad_turn);
    invalid["reportMessageId"] = json!(report.id);
    assert!(handle(&f.db, &invalid, true)
        .unwrap_err()
        .to_string()
        .contains("no longer eligible"));
    // Current authorization failures remain hard errors, even without eligible history.
    for mutation in [
        "UPDATE sessions SET model_id='other-model' WHERE id=?1",
        "UPDATE sessions SET project_id=NULL WHERE id=?1",
        "UPDATE assistant_task_grants SET revoked_at=1",
        "UPDATE assistant_task_grants SET expires_at=1",
    ] {
        if mutation.contains("?1") {
            f.db.conn().execute(mutation, params![worker]).unwrap();
        } else {
            f.db.conn().execute_batch(mutation).unwrap();
        }
        assert!(
            handle(&f.db, &f.input, false)
                .unwrap_err()
                .to_string()
                .starts_with("PERMISSION_DENIED"),
            "{mutation}"
        );
        assert!(
            handle(&f.db, &valid, true)
                .unwrap_err()
                .to_string()
                .starts_with("PERMISSION_DENIED"),
            "{mutation}"
        );
        sessions::move_session_project(&f.db, worker, &project).unwrap();
        f.db.conn()
            .execute(
                "UPDATE sessions SET model_id='model' WHERE id=?1",
                params![worker],
            )
            .unwrap();
        f.db.conn()
            .execute(
                "UPDATE assistant_task_grants SET revoked_at=NULL,expires_at=?1",
                params![now + 60000],
            )
            .unwrap();
    }
    assert_eq!(
        handle(&f.db, &valid, true).unwrap()["message"]["status"],
        "completed"
    );
}
