use super::*;

#[test]
fn pause_outcome_requires_owned_completed_same_turn_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let source = session(&db, "source");
    let target = session(&db, "worker");
    let task = send(&db, &source, &target, "pause-task");
    let evidence = send_record(&db,&json!({"sourceSessionId":source,"pluginId":"pi.session-orchestrator","content":"Pause after this segment","idempotencyKey":"pause-evidence","metadata":{"hostTaskOutcome":{"state":"paused"}}}),&target,"message").unwrap();
    assert!(repository::get(&db, &evidence.id)
        .unwrap()
        .unwrap()
        .task_outcome
        .is_none());
    let input = json!({"sourceSessionId":source,"pluginId":"pi.session-orchestrator","sessionId":target,"messageId":task.id,"evidenceMessageId":evidence.id,"note":"Worker confirmed segment 1; remaining segments await continuation"});
    assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    let turn = begin_turn(&db, &target, &task.id, None, None).unwrap();
    db.conn().execute("UPDATE session_collaboration_messages SET status='completed',turn_id=?3,result='Stopped after segment 1' WHERE id IN (?1,?2)",params![task.id,evidence.id,turn]).unwrap();
    let mut bad = input.clone();
    bad["sourceSessionId"] = json!(target);
    assert!(handle(&db, "session.collaboration.recordPause", &bad).is_err());
    bad = input.clone();
    bad["pluginId"] = json!("another-plugin");
    assert!(handle(&db, "session.collaboration.recordPause", &bad).is_err());
    bad = input.clone();
    bad["evidenceMessageId"] = json!(task.id);
    assert!(handle(&db, "session.collaboration.recordPause", &bad).is_err());
    for status in ["running", "cancelled", "failed", "interrupted"] {
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET status=?1 WHERE id=?2",
                params![status, task.id],
            )
            .unwrap();
        assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    }
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET status='completed' WHERE id=?1",
            params![task.id],
        )
        .unwrap();
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET turn_id=NULL WHERE id=?1",
            params![evidence.id],
        )
        .unwrap();
    assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET turn_id=?2 WHERE id=?1",
            params![evidence.id, turn],
        )
        .unwrap();
    bad = input.clone();
    bad["sessionId"] = json!(source);
    assert!(handle(&db, "session.collaboration.recordPause", &bad).is_err());
    bad = input.clone();
    bad["note"] = json!("   ");
    assert!(handle(&db, "session.collaboration.recordPause", &bad).is_err());
    for status in ["queued", "running", "cancelled", "failed", "interrupted"] {
        db.conn()
            .execute(
                "UPDATE session_collaboration_messages SET status=?1 WHERE id=?2",
                params![status, evidence.id],
            )
            .unwrap();
        assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    }
    db.conn()
        .execute(
            "UPDATE session_collaboration_messages SET status='completed',result='' WHERE id=?1",
            params![evidence.id],
        )
        .unwrap();
    assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    db.conn().execute("UPDATE session_collaboration_messages SET result='Stopped after segment 1' WHERE id=?1",params![evidence.id]).unwrap();
    let stale = send(&db, &source, &target, "newer-task");
    // Same-millisecond admission still counts as a newer dispatch.
    db.conn().execute("UPDATE session_collaboration_messages SET created_at=(SELECT created_at FROM session_collaboration_messages WHERE id=?2) WHERE id=?1",params![stale.id,task.id]).unwrap();
    assert!(handle(&db, "session.collaboration.recordPause", &input).is_err());
    db.conn()
        .execute(
            "DELETE FROM session_collaboration_messages WHERE id=?1",
            params![stale.id],
        )
        .unwrap();
    let result = handle(&db, "session.collaboration.recordPause", &input).unwrap();
    assert_eq!(result["message"]["status"], "completed");
    assert_eq!(result["message"]["taskOutcome"]["state"], "paused");
    assert_eq!(
        handle(&db, "session.collaboration.recordPause", &input).unwrap(),
        result
    );
    let projection = handle(
        &db,
        "session.collaboration.status",
        &json!({"sessionId":target,"messageId":task.id}),
    )
    .unwrap();
    assert!(projection.to_string().contains("paused"));
    let next = send(&db, &source, &target, "resume-task");
    assert!(next.task_outcome.is_none());
    assert_eq!(
        repository::get(&db, &task.id)
            .unwrap()
            .unwrap()
            .task_outcome
            .unwrap()["state"],
        "paused"
    );
}

#[test]
fn pause_outcomes_upgrade_v25_and_survive_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let source = session(&db, "source");
    let target = session(&db, "target");
    let task = send(&db, &source, &target, "task");
    db.conn()
        .execute_batch("DROP TABLE session_collaboration_outcomes; PRAGMA user_version=25;")
        .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert!(repository::get(&db, &task.id)
        .unwrap()
        .unwrap()
        .task_outcome
        .is_none());
    db.conn()
        .execute(
            "INSERT INTO session_collaboration_outcomes VALUES(?1,?2)",
            params![
                task.id,
                json!({"state":"paused","evidenceMessageId":"fixture"}).to_string()
            ],
        )
        .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        repository::get(&db, &task.id)
            .unwrap()
            .unwrap()
            .task_outcome
            .unwrap()["state"],
        "paused"
    );
    db.conn()
        .execute(
            "DELETE FROM session_collaboration_messages WHERE id=?1",
            params![task.id],
        )
        .unwrap();
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT COUNT(*) FROM session_collaboration_outcomes",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}
