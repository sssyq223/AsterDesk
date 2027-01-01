use super::*;

fn fixture() -> (tempfile::TempDir, Database) {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    db.conn.execute_batch("INSERT INTO sessions(id,title,created_at,updated_at) VALUES
        ('assistant','Assistant',1,1),('other','Other',1,1),('worker','Worker',1,1);
        INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES
        ('boundary','assistant',1,'user','I studied literature. Short replies. I work on AsterDesk. I live in Paris.',1000);").unwrap();
    crate::assistant_identity::register(&db, "assistant").unwrap();
    crate::assistant_identity::register(&db, "other").unwrap();
    (dir, db)
}

fn request(checkpoint: &str, candidates: Vec<Value>) -> Value {
    json!({"sessionId":"assistant","checkpointId":checkpoint,"throughMessageId":"boundary",
        "candidates":candidates,"profileDiagnostics":{"status":"completed","chunks":1,"failedChunks":0}})
}

fn checkpoint(input: &Value, response: &Value) -> crate::transcripts::CompactionRecord {
    let saved = response["saved"].as_u64().unwrap();
    let candidates = response["candidates"].as_u64().unwrap();
    let rejected = response["rejected"].as_u64().unwrap();
    let status = if saved > 0 || candidates > 0 {
        "saved"
    } else if rejected > 0 {
        "rejected"
    } else {
        "unchanged"
    };
    crate::transcripts::CompactionRecord {
        id: input["checkpointId"].as_str().unwrap().to_owned(),
        summary: "Fixture continuation".into(),
        first_kept_message_id: None,
        through_message_id: input["throughMessageId"].as_str().unwrap().to_owned(),
        tokens_before: 100,
        usage: None,
        retained_tail: None,
        details: Some(
            json!({"assistantProfileExtraction":input["profileDiagnostics"],
            "assistantMemoryReconciliation":{"status":status,"counts":{
                "saved":saved,"candidates":candidates,"duplicates":response["duplicates"],"rejected":rejected}}}),
        ),
        provider_id: None,
        model_id: None,
        created_at: "2026-12-22T00:00:00Z".into(),
    }
}

fn reconcile_and_append(db: &Database, input: &Value) -> Result<Value> {
    let response = db.memory_reconcile_compaction(input)?;
    let compaction = checkpoint(input, &response);
    crate::sessions::append_compaction(db, input["sessionId"].as_str().unwrap(), &compaction)?;
    Ok(response)
}

fn version_count(db: &Database) -> i64 {
    db.conn
        .query_row("SELECT COUNT(*) FROM profile_document_versions", [], |r| {
            r.get(0)
        })
        .unwrap()
}

fn candidate(section: &str, content: &str) -> Value {
    let (scope, kind, evidence) = match section {
        "stable_preferences" => ("global", "preference", "Short replies."),
        "work_learning" => ("global", "fact", "I studied literature."),
        "personal" => ("global", "fact", "I live in Paris."),
        _ => ("session", "fact", "I work on AsterDesk."),
    };
    json!({"scope":scope,"kind":kind,"profileSection":section,"title":content,"content":content,"evidence":evidence})
}

fn current(db: &Database) -> Value {
    db.memory_manage(&json!({"action":"profileDocument","profileSessionId":"assistant"}))
        .unwrap()["document"]
        .clone()
}

fn history(db: &Database) -> Value {
    db.memory_manage(&json!({"action":"profileHistory","profileSessionId":"assistant"}))
        .unwrap()
}

fn content<'a>(document: &'a Value, name: &str) -> &'a str {
    document["sections"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["section"] == name)
        .unwrap()["content"]
        .as_str()
        .unwrap()
}

fn save_input(expected: Value, sections: Value) -> Value {
    json!({"action":"profileSave","profileSessionId":"assistant","expectedVersionId":expected,"sections":sections})
}

fn blank_sections() -> Value {
    json!(PROFILE_SECTIONS
        .iter()
        .map(|name| json!({"section":name,"content":""}))
        .collect::<Vec<_>>())
}

#[test]
fn profile_document_lifecycle_regenerates_all_chapters_and_keeps_manual_history_across_restart() {
    let (dir, db) = fixture();
    assert_eq!(current(&db), Value::Null);
    assert_eq!(history(&db), json!({"versions":[],"currentVersionId":null}));
    let first_request = request(
        "first",
        vec![
            candidate("work_learning", "Studied literature"),
            candidate("current_focus", "AsterDesk"),
            candidate("stable_preferences", "Short replies"),
        ],
    );
    let admitted = reconcile_and_append(&db, &first_request).unwrap();
    let original_memory = db
        .memory_get(admitted["ids"][0].as_str().unwrap(), true)
        .unwrap()
        .unwrap();
    let first = current(&db);
    assert_eq!(
        (
            first["major"].clone(),
            first["minor"].clone(),
            first["source"].clone()
        ),
        (json!(1), json!(0), json!("compaction"))
    );
    assert_eq!(content(&first, "work_learning"), "Studied literature");
    let mut sections = first["sections"].clone();
    for section in sections.as_array_mut().unwrap() {
        section["content"] = json!("User-authored prose");
    }
    sections[3]["content"] = json!("");
    let edit = save_input(first["id"].clone(), sections.clone());
    let manual = db.memory_manage(&edit).unwrap()["document"].clone();
    assert_eq!(
        (
            manual["major"].clone(),
            manual["minor"].clone(),
            manual["source"].clone()
        ),
        (json!(1), json!(1), json!("manual"))
    );
    assert_eq!(current(&db), manual);
    assert!(db
        .memory_manage(&edit)
        .unwrap_err()
        .to_string()
        .starts_with("CONFLICT:"));
    assert!(db
        .memory_manage(&save_input(Value::Null, sections.clone()))
        .is_err());
    assert_eq!(history(&db)["versions"].as_array().unwrap().len(), 2);
    let unchanged = db.memory_get(&original_memory.id, true).unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(unchanged).unwrap(),
        serde_json::to_value(original_memory).unwrap()
    );
    let manual2 = db
        .memory_manage(&save_input(manual["id"].clone(), sections))
        .unwrap()["document"]
        .clone();
    assert_eq!(manual2["minor"], 2);
    let next = request(
        "second",
        vec![
            candidate("work_learning", "New evidence-backed education"),
            candidate("recent_activity", "New activity"),
            candidate("personal", "Paris"),
        ],
    );
    reconcile_and_append(&db, &next).unwrap();
    let second = current(&db);
    assert_eq!(
        (second["major"].clone(), second["minor"].clone()),
        (json!(2), json!(0))
    );
    assert!(content(&second, "work_learning").contains("New evidence-backed education"));
    assert!(content(&second, "work_learning").contains("User-authored prose"));
    assert!(content(&second, "personal").contains("Paris"));
    assert!(content(&second, "personal").contains("User-authored prose"));
    assert_eq!(
        content(&second, "stable_preferences"),
        "User-authored prose"
    );
    assert!(content(&second, "recent_activity").contains("New activity"));
    assert!(content(&second, "recent_activity").contains("User-authored prose"));
    assert_eq!(content(&second, "current_focus"), "");
    let ctx = db.assistant_profile_context("assistant").unwrap();
    assert!(ctx["existingProfile"]
        .to_string()
        .contains("User-authored prose"));
    reconcile_and_append(&db, &first_request).unwrap();
    reconcile_and_append(&db, &next).unwrap();
    let full = history(&db);
    assert_eq!(full["versions"].as_array().unwrap().len(), 4);
    assert_eq!(full["currentVersionId"], second["id"]);
    assert!(full["versions"][0].get("sections").is_none());
    let limited = db
        .memory_manage(&json!({"action":"profileHistory","profileSessionId":"assistant","limit":1}))
        .unwrap();
    assert_eq!(limited["versions"].as_array().unwrap().len(), 1);
    assert_eq!(limited["currentVersionId"], second["id"]);
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    assert_eq!(current(&db), second);
    let old = db.memory_manage(&json!({"action":"profileDocument","profileSessionId":"assistant","versionId":first["id"]})).unwrap();
    assert_eq!(old["document"], first);
    for manual_snapshot in [&manual, &manual2] {
        let old_manual = db.memory_manage(&json!({"action":"profileDocument","profileSessionId":"assistant","versionId":manual_snapshot["id"]})).unwrap();
        assert_eq!(&old_manual["document"], manual_snapshot);
    }
    let foreign = db
        .memory_manage(
            &json!({"action":"profileDocument","profileSessionId":"other","versionId":first["id"]}),
        )
        .unwrap();
    assert!(foreign["document"].is_null());
    let foreign_save = json!({"action":"profileSave","profileSessionId":"other","expectedVersionId":second["id"],"sections":blank_sections()});
    assert!(db.memory_manage(&foreign_save).is_err());
    db.conn
        .execute("DELETE FROM sessions WHERE id='assistant'", [])
        .unwrap();
    assert_eq!(
        db.conn
            .query_row("SELECT COUNT(*) FROM profile_document_versions", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap(),
        0
    );
}

#[test]
fn profile_document_manual_baseline_and_successful_empty_compaction_numbering() {
    let (_dir, db) = fixture();
    let mut sections = blank_sections();
    sections[0]["content"] = json!("Manual baseline");
    let first = db
        .memory_manage(&save_input(Value::Null, sections))
        .unwrap()["document"]
        .clone();
    assert_eq!(
        (first["major"].clone(), first["minor"].clone()),
        (json!(0), json!(1))
    );
    reconcile_and_append(&db, &request("first", vec![])).unwrap();
    let next = current(&db);
    assert_eq!(
        (next["major"].clone(), next["minor"].clone()),
        (json!(1), json!(0))
    );
    assert_eq!(content(&next, "work_learning"), "Manual baseline");
    assert_eq!(content(&next, "personal"), "");
    reconcile_and_append(
        &db,
        &request(
            "second",
            vec![
                candidate("work_learning", "Fresh education"),
                candidate("current_focus", "Fresh focus"),
            ],
        ),
    )
    .unwrap();
    assert_eq!(current(&db)["major"], 2);
    assert!(content(&current(&db), "work_learning").contains("Fresh education"));
    assert!(content(&current(&db), "work_learning").contains("Manual baseline"));
    assert_eq!(content(&current(&db), "current_focus"), "Fresh focus");
    let old = db.memory_manage(&json!({"action":"profileDocument","profileSessionId":"assistant","versionId":first["id"]})).unwrap();
    assert_eq!(old["document"], first);
    assert_eq!(
        db.conn
            .query_row("SELECT COUNT(*) FROM memory_records", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn profile_document_failed_partial_absent_or_malformed_extraction_never_versions() {
    let (_dir, db) = fixture();
    for (index, diagnostic) in [
        Value::Null,
        json!({"status":"failed","chunks":1,"failedChunks":1}),
        json!({"status":"completed","chunks":0,"failedChunks":0}),
        json!({"status":"completed","chunks":2,"failedChunks":1}),
        json!({"status":"completed","chunks":1,"failedChunks":0,"error":"provider_failed"}),
        json!({"status":"completed","chunks":"1","failedChunks":0}),
    ]
    .into_iter()
    .enumerate()
    {
        let mut input = request(&format!("failed{index}"), vec![]);
        input["profileDiagnostics"] = diagnostic;
        reconcile_and_append(&db, &input).unwrap();
        assert!(current(&db).is_null());
    }
    let mut absent = request(
        "absent",
        vec![candidate("work_learning", "Saved without a snapshot")],
    );
    absent.as_object_mut().unwrap().remove("profileDiagnostics");
    assert_eq!(reconcile_and_append(&db, &absent).unwrap()["saved"], 1);
    assert!(current(&db).is_null());
    absent["profileDiagnostics"] = json!({"status":"completed","chunks":1,"failedChunks":0});
    reconcile_and_append(&db, &absent).unwrap();
    assert_eq!(current(&db)["major"], 1);
}

#[test]
fn profile_document_validates_complete_chapters_limits_secrets_and_access() {
    let (_dir, db) = fixture();
    let base = save_input(Value::Null, blank_sections());
    let mut invalid = vec![];
    let mut missing = base.clone();
    missing.as_object_mut().unwrap().remove("expectedVersionId");
    invalid.push(missing);
    let mut partial = base.clone();
    partial["sections"].as_array_mut().unwrap().pop();
    invalid.push(partial);
    let mut duplicate = base.clone();
    duplicate["sections"][1]["section"] = json!("work_learning");
    invalid.push(duplicate);
    let mut unknown = base.clone();
    unknown["sections"][0]["section"] = json!("unknown");
    invalid.push(unknown);
    let mut inflated = base.clone();
    inflated["sections"][0]["confirmed"] = json!(true);
    invalid.push(inflated);
    let mut secret = base.clone();
    secret["sections"][0]["content"] = json!("password=fixture-not-a-real-password");
    invalid.push(secret);
    let mut large = base.clone();
    large["sections"][0]["content"] = json!("文".repeat(20_001));
    invalid.push(large);
    let mut total = base.clone();
    for section in total["sections"].as_array_mut().unwrap() {
        section["content"] = json!("x".repeat(16_001));
    }
    invalid.push(total);
    for input in invalid {
        assert!(db.memory_manage(&input).is_err());
    }
    for limit in [json!(0), json!(-1), json!(201), json!(1.5), Value::Null] {
        assert!(db
            .memory_manage(
                &json!({"action":"profileHistory","profileSessionId":"assistant","limit":limit})
            )
            .is_err());
    }
    assert!(db
        .memory_manage(
            &json!({"action":"profileDocument","profileSessionId":"assistant","versionId":null})
        )
        .is_err());
    for action in ["profileHistory", "profileDocument", "profileSave"] {
        for session in ["worker", "missing", ""] {
            let mut input = base.clone();
            input["action"] = json!(action);
            input["profileSessionId"] = json!(session);
            assert!(db.memory_manage(&input).is_err());
        }
    }
    db.set_setting("activeMemory", &json!({"assistantEnabled":false}))
        .unwrap();
    for action in ["profileHistory", "profileDocument", "profileSave"] {
        let mut input = base.clone();
        input["action"] = json!(action);
        assert!(db.memory_manage(&input).is_err());
    }
    db.set_setting("activeMemory", &json!({"assistantEnabled":true}))
        .unwrap();
    let mut maximum = base.clone();
    for index in 0..4 {
        maximum["sections"][index]["content"] = json!("文".repeat(20_000));
    }
    assert_eq!(db.memory_manage(&maximum).unwrap()["document"]["minor"], 1);
    db.conn
        .execute("UPDATE sessions SET deleted_at=1 WHERE id='assistant'", [])
        .unwrap();
    assert!(db
        .memory_manage(&json!({"action":"profileHistory","profileSessionId":"assistant"}))
        .is_err());
}

#[test]
fn profile_document_projection_excludes_foreign_deleted_waiting_and_project_records() {
    let (_dir, db) = fixture();
    let own = reconcile_and_append(
        &db,
        &request("initial", vec![candidate("current_focus", "Own focus")]),
    )
    .unwrap();
    let own_id = own["ids"][0].as_str().unwrap();
    db.conn
        .execute(
            "UPDATE memory_origins SET session_id='other' WHERE entity_id=?1",
            [own_id],
        )
        .unwrap();
    for (scope, key, status, title, deleted) in [
        ("session", "other", "active", "Foreign", false),
        ("session", "assistant", "waiting", "Waiting", false),
        ("session", "assistant", "active", "Forgotten", true),
    ] {
        let record = db
            .memory_save_with_meta(
                None,
                scope,
                key,
                title,
                title,
                "fact",
                "user",
                None,
                false,
                MemoryMeta {
                    status: Some(status),
                    profile_section: Some("recent_activity"),
                    ..MemoryMeta::default()
                },
            )
            .unwrap();
        if deleted {
            db.conn
                .execute(
                    "UPDATE memory_records SET deleted_at=1 WHERE id=?1",
                    [record.id],
                )
                .unwrap();
        }
    }
    reconcile_and_append(&db, &request("next", vec![])).unwrap();
    assert_eq!(content(&current(&db), "current_focus"), "Own focus");
    assert_eq!(content(&current(&db), "recent_activity"), "");
    assert_eq!(
        db.memory_manage(&json!({"action":"profileHistory","profileSessionId":"other"}))
            .unwrap()["versions"],
        json!([])
    );
}

#[test]
fn profile_document_v32_migration_is_additive_backed_up_and_idempotent() {
    for version in [31, 32] {
        let (dir, db) = fixture();
        db.memory_save(
            None,
            "global",
            "",
            "Existing",
            "Preserve evidence",
            "fact",
            "user",
            None,
            false,
        )
        .unwrap();
        db.conn
            .execute_batch("DROP VIEW profile_history; DROP TABLE daily_profile_versions; DROP TABLE profile_document_versions;")
            .unwrap();
        if version == 31 {
            db.conn
                .execute_batch("ALTER TABLE memory_records DROP COLUMN profile_section;")
                .unwrap();
        }
        db.conn
            .pragma_update(None, "user_version", version)
            .unwrap();
        drop(db);
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.conn
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            crate::db::SCHEMA_VERSION
        );
        assert_eq!(
            db.conn
                .query_row("SELECT content FROM memory_records", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "Preserve evidence"
        );
        assert!(current(&db).is_null());
        assert!(crate::db::migration_backup_path(&path, 32).exists());
        assert_eq!(
            db.conn
                .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r
                    .get::<_, i64>(
                    0
                ))
                .unwrap(),
            0
        );
        drop(db);
        assert!(current(&Database::open(&path).unwrap()).is_null());
    }
}

#[test]
fn profile_document_occ_checks_latest_state_from_another_connection() {
    let (dir, db) = fixture();
    let second = Database::open_in_dir(dir.path()).unwrap();
    let first = db
        .memory_manage(&save_input(Value::Null, blank_sections()))
        .unwrap()["document"]
        .clone();
    assert!(second
        .memory_manage(&save_input(Value::Null, blank_sections()))
        .unwrap_err()
        .to_string()
        .starts_with("CONFLICT:"));
    let latest = second
        .memory_manage(&save_input(first["id"].clone(), blank_sections()))
        .unwrap()["document"]
        .clone();
    assert!(db
        .memory_manage(&save_input(first["id"].clone(), blank_sections()))
        .is_err());
    assert_eq!(current(&db), latest);
}

#[test]
fn profile_document_finalizer_rollback_preserves_continuation_memory_and_manual_atomicity() {
    let (_dir, db) = fixture();
    db.conn
        .execute_batch(
            "CREATE TEMP TRIGGER fail_snapshot AFTER INSERT ON profile_document_versions
        BEGIN SELECT RAISE(ABORT,'fixture snapshot failure'); END;",
        )
        .unwrap();
    let input = request("failed", vec![candidate("work_learning", "Education")]);
    let response = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(response["saved"], 1);
    assert_eq!(version_count(&db), 0);
    let cp = checkpoint(&input, &response);
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(version_count(&db), 0);
    assert_eq!(
        crate::transcripts::read_compactions(db.data_dir(), "assistant").unwrap()[0].id,
        cp.id
    );
    assert_eq!(
        db.conn
            .query_row("SELECT COUNT(*) FROM memory_records", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.conn
            .query_row(
                "SELECT COUNT(*) FROM kv WHERE ns='memory.compaction-source.v1'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
    assert_eq!(
        db.conn
            .query_row(
                "SELECT COUNT(*) FROM audit_log WHERE kind='memory_compaction_reconciled'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
    db.conn.execute_batch("DROP TRIGGER fail_snapshot;
        CREATE TEMP TRIGGER fail_profile_audit BEFORE INSERT ON audit_log WHEN NEW.kind='profile_document_saved'
        BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;").unwrap();
    assert!(db
        .memory_manage(&save_input(Value::Null, blank_sections()))
        .is_err());
    assert!(current(&db).is_null());
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    let first = current(&db);
    assert_eq!(first["major"], 1);
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(current(&db), first);
    assert_eq!(version_count(&db), 1);
}

#[test]
fn profile_document_finalizer_requires_append_not_just_reconciliation() {
    let (_dir, db) = fixture();
    let input = request("uninstalled", vec![candidate("work_learning", "Education")]);
    let response = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(response["saved"], 1);
    assert!(current(&db).is_null());
    let cp = checkpoint(&input, &response);
    let mut invalid = cp.clone();
    invalid.summary.clear();
    assert!(crate::sessions::append_compaction(&db, "assistant", &invalid).is_err());
    assert_eq!(version_count(&db), 0);
    assert!(crate::sessions::append_compaction(&db, "missing", &cp).is_err());
    let path = crate::transcripts::transcript_path(db.data_dir(), "assistant").unwrap();
    std::fs::create_dir_all(&path).unwrap();
    assert!(crate::sessions::append_compaction(&db, "assistant", &cp).is_err());
    assert_eq!(version_count(&db), 0);
    std::fs::remove_dir(&path).unwrap();
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(current(&db)["major"], 1);
}

#[test]
fn profile_document_finalizer_waits_for_progress_completion() {
    let (_dir, db) = fixture();
    let input = request("progress", vec![]);
    let response = db.memory_reconcile_compaction(&input).unwrap();
    let cp = checkpoint(&input, &response);
    db.kv_set(
        "session.compaction-progress.v1",
        "assistant",
        &json!({"invalid":"fixture"}),
    )
    .unwrap();
    assert!(crate::sessions::append_compaction(&db, "assistant", &cp).is_err());
    assert_eq!(version_count(&db), 0);
    assert_eq!(
        crate::transcripts::read_compactions(db.data_dir(), "assistant")
            .unwrap()
            .len(),
        1
    );
    db.kv_delete("session.compaction-progress.v1", "assistant")
        .unwrap();
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(current(&db)["major"], 1);
}

#[test]
fn profile_document_finalizer_rejects_unsafe_outcomes_and_unowned_boundaries() {
    let (_dir, db) = fixture();
    let input = request("safe", vec![]);
    let response = db.memory_reconcile_compaction(&input).unwrap();
    let base = checkpoint(&input, &response);
    let mut cases = Vec::new();
    for status in ["rejected", "failed", "skipped", "unknown"] {
        let mut cp = base.clone();
        cp.details.as_mut().unwrap()["assistantMemoryReconciliation"]["status"] = json!(status);
        cases.push(cp);
    }
    let mut no_counts = base.clone();
    no_counts.details.as_mut().unwrap()["assistantMemoryReconciliation"]["counts"] = Value::Null;
    cases.push(no_counts);
    let mut all_rejected = base.clone();
    all_rejected.details.as_mut().unwrap()["assistantMemoryReconciliation"]["counts"]["rejected"] =
        json!(1);
    cases.push(all_rejected);
    let mut invalid_counts = base.clone();
    invalid_counts.details.as_mut().unwrap()["assistantMemoryReconciliation"]["counts"]["saved"] =
        json!(-1);
    cases.push(invalid_counts);
    let mut error = base.clone();
    error.details.as_mut().unwrap()["assistantMemoryReconciliation"]["error"] = json!("rpc_failed");
    cases.push(error);
    let mut old = base.clone();
    old.details = None;
    cases.push(old);
    let mut foreign = base.clone();
    foreign.through_message_id = "foreign".into();
    cases.push(foreign);
    let mut missing = base.clone();
    missing.through_message_id = "absent".into();
    cases.push(missing);
    db.conn.execute("INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES ('foreign','other',1,'user','Fixture',1)", []).unwrap();
    for (index, mut cp) in cases.into_iter().enumerate() {
        cp.id = format!("unsafe-{index}");
        crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
        assert_eq!(version_count(&db), 0);
    }
    let mut rejected = candidate("work_learning", "Rejected claim");
    rejected["evidence"] = json!("Not in transcript");
    let response = reconcile_and_append(&db, &request("all-rejected", vec![rejected])).unwrap();
    assert_eq!(response["rejected"], 1);
    assert_eq!(version_count(&db), 0);
    crate::sessions::append_compaction(&db, "assistant", &base).unwrap();
    assert_eq!(current(&db)["major"], 1);
}

#[test]
fn profile_document_finalizer_requires_live_enabled_assistant_in_agent_mode() {
    let (_dir, db) = fixture();
    let input = request("permissions", vec![]);
    let response = db.memory_reconcile_compaction(&input).unwrap();
    let cp = checkpoint(&input, &response);
    db.conn.execute("INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES ('worker-boundary','worker',1,'user','Fixture',1)", []).unwrap();
    let mut worker = cp.clone();
    worker.through_message_id = "worker-boundary".into();
    crate::sessions::append_compaction(&db, "worker", &worker).unwrap();
    assert_eq!(version_count(&db), 0);
    db.set_setting("activeMemory", &json!({"assistantEnabled":false}))
        .unwrap();
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(version_count(&db), 0);
    db.set_setting("activeMemory", &json!({"assistantEnabled":true}))
        .unwrap();
    db.conn
        .execute("UPDATE sessions SET mode='plan' WHERE id='assistant'", [])
        .unwrap();
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(version_count(&db), 0);
    db.conn
        .execute(
            "UPDATE sessions SET mode='agent',deleted_at=1 WHERE id='assistant'",
            [],
        )
        .unwrap();
    let _ = crate::sessions::append_compaction(&db, "assistant", &cp);
    assert_eq!(version_count(&db), 0);
    db.conn
        .execute(
            "UPDATE sessions SET deleted_at=NULL WHERE id='assistant'",
            [],
        )
        .unwrap();
    crate::sessions::append_compaction(&db, "assistant", &cp).unwrap();
    assert_eq!(current(&db)["major"], 1);
}

#[test]
fn profile_document_v38_upgrade_keeps_manual_history_and_backs_up() {
    let (dir, db) = fixture();
    db.memory_manage(&save_input(Value::Null, blank_sections()))
        .unwrap();
    let before = current(&db);
    db.conn
        .execute_batch(
            "DROP VIEW profile_history; DROP TABLE daily_profile_versions; PRAGMA user_version=38;",
        )
        .unwrap();
    drop(db);
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    assert_eq!(current(&db), before);
    assert!(crate::db::migration_backup_path(&path, 38).exists());
    assert_eq!(
        db.conn
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
}
