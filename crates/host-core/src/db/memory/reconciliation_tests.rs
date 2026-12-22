use super::*;

fn fixture() -> (tempfile::TempDir, Database) {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    db.conn()
        .execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES
           ('assistant','Assistant',1,1),('ordinary','Ordinary',1,1);
         INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES
           ('user','assistant',1,'user','Use concise replies. Revisit next Friday.',1000),
           ('boundary','assistant',2,'assistant','Not a user preference',2000),
           ('later','assistant',3,'user','Future evidence',3000),
           ('foreign','ordinary',1,'user','Foreign evidence',1000);",
        )
        .unwrap();
    crate::assistant_identity::register(&db, "assistant").unwrap();
    (dir, db)
}

fn candidate(scope: &str) -> Value {
    json!({"scope":scope,"kind":"preference","title":"Reply style",
        "content":"Use concise replies.","evidence":"Use concise replies."})
}

fn request(candidates: Vec<Value>) -> Value {
    json!({"sessionId":"assistant","checkpointId":"cp","throughMessageId":"boundary",
        "candidates":candidates})
}

#[test]
fn reconciliation_preserves_dates_sources_and_open_items_across_restart() {
    let (dir, db) = fixture();
    let result = db.memory_reconcile_compaction(&request(vec![json!({
        "scope":"session","kind":"open_item","title":"Follow up",
        "content":"Revisit next Friday; exact date unresolved.","evidence":"Revisit next Friday.",
        "eventDateText":"next Friday","datePrecision":"unknown","timezone":"Asia/Shanghai",
        "uncertain":true
    })])).unwrap();
    assert_eq!(result["saved"], 1);
    let id = result["ids"][0].as_str().unwrap().to_owned();
    let provenance = db.memory_compaction_source(&id).unwrap().unwrap();
    assert_eq!(provenance["messageId"], "user");
    assert_eq!(provenance["sourceCreatedAt"], 1000);
    assert_eq!(provenance["eventDateText"], "next Friday");
    assert_eq!(provenance["datePrecision"], "unknown");
    assert_eq!(provenance["timezone"], "Asia/Shanghai");
    assert_eq!(provenance["uncertain"], true);
    assert_eq!(provenance["checkpointId"], "cp");
    assert_eq!(provenance["throughMessageId"], "boundary");
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT session_id FROM memory_origins WHERE entity_id=?1",
                [id.as_str()],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "assistant"
    );
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    assert_eq!(
        db.memory_compaction_source(&id).unwrap().unwrap()["messageId"],
        "user"
    );
    assert_eq!(db.memory_get(&id, false).unwrap().unwrap().kind, "decision");
}

#[test]
fn reconciliation_saves_global_preferences_and_confirms_other_global_memory() {
    let (_dir, db) = fixture();
    let result = db
        .memory_reconcile_compaction(&request(vec![candidate("global")]))
        .unwrap();
    assert_eq!(result["saved"], 1);
    assert_eq!(result["candidates"], 0);
    let preference_id = result["ids"][0].as_str().unwrap();
    let preference = db.memory_get(preference_id, false).unwrap().unwrap();
    assert_eq!(preference.kind, "preference");
    assert_eq!(preference.source, "assistant-compaction");
    assert_eq!(
        db.memory_compaction_source(preference_id).unwrap().unwrap()["sessionId"],
        "assistant"
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT count(*) FROM memory_candidates WHERE status='pending'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );

    let mut decision = candidate("global");
    decision["kind"] = json!("decision");
    decision["title"] = json!("Release decision");
    decision["content"] = json!("Keep the release on this branch.");
    decision["evidence"] = json!("Use concise replies.");
    let result = db
        .memory_reconcile_compaction(&request(vec![decision]))
        .unwrap();
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 1);
    let id = result["ids"][0].as_str().unwrap();
    let pending = db.memory_candidate_get(id).unwrap().unwrap();
    assert_eq!(pending.status, "pending");
    db.memory_candidate_resolve("assistant", id, true, None, None, None, None, "")
        .unwrap();
    let saved_id: String = db
        .conn()
        .query_row(
            "SELECT id FROM memory_records WHERE kind='decision'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        db.memory_compaction_source(&saved_id).unwrap().unwrap()["sessionId"],
        "assistant"
    );
}

#[test]
fn reconciliation_rejects_foreign_future_non_user_and_invalid_evidence() {
    let (_dir, db) = fixture();
    let candidates = [
        "Foreign evidence",
        "Future evidence",
        "Not a user preference",
        "Absent",
    ]
    .into_iter()
    .map(|evidence| {
        let mut value = candidate("session");
        value["evidence"] = json!(evidence);
        value
    })
    .collect();
    let result = db
        .memory_reconcile_compaction(&request(candidates))
        .unwrap();
    assert_eq!(result["rejected"], 4);
    assert_eq!(result["saved"], 0);
}

#[test]
fn reconciliation_enforces_host_permissions_and_project_binding() {
    let (_dir, db) = fixture();
    let mut input = request(vec![candidate("session")]);
    input["sessionId"] = json!("ordinary");
    assert!(db.memory_reconcile_compaction(&input).is_err());
    input["sessionId"] = json!("assistant");
    input["throughMessageId"] = json!("foreign");
    assert!(db.memory_reconcile_compaction(&input).is_err());
    input["throughMessageId"] = json!("boundary");
    db.set_setting("activeMemory", &json!({"assistantEnabled":false}))
        .unwrap();
    assert!(db.memory_reconcile_compaction(&input).is_err());
    db.set_setting("activeMemory", &json!({"assistantEnabled":true}))
        .unwrap();
    db.conn()
        .execute("UPDATE sessions SET mode='plan' WHERE id='assistant'", [])
        .unwrap();
    assert!(db.memory_reconcile_compaction(&input).is_err());
    db.conn()
        .execute("UPDATE sessions SET mode='agent' WHERE id='assistant'", [])
        .unwrap();
    assert_eq!(
        db.memory_reconcile_compaction(&request(vec![candidate("project")]))
            .unwrap()["rejected"],
        1
    );
}

#[test]
fn reconciliation_is_idempotent_and_does_not_resurrect_forgotten_records() {
    let (_dir, db) = fixture();
    let input = request(vec![candidate("session"), candidate("global")]);
    let first = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(first["saved"], 2);
    assert_eq!(first["candidates"], 0);
    let second = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(second["saved"], 0);
    assert_eq!(second["candidates"], 0);
    assert_eq!(second["duplicates"], 2);
    db.memory_forget(first["ids"][0].as_str().unwrap()).unwrap();
    let third = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(third["saved"], 0);
    assert_eq!(third["candidates"], 0);
    assert_eq!(third["duplicates"], 2);
}

#[test]
fn reconciliation_rolls_back_records_candidates_origins_provenance_and_audit() {
    let (_dir, db) = fixture();
    db.conn().execute_batch("CREATE TEMP TRIGGER fail_reconcile BEFORE INSERT ON audit_log
        WHEN NEW.kind='memory_compaction_reconciled' AND json_extract(NEW.payload_json,'$.scope')='global'
          AND json_extract(NEW.payload_json,'$.kind')='preference'
        BEGIN SELECT RAISE(ABORT,'forced reconciliation failure'); END;").unwrap();
    let mut fact = candidate("global");
    fact["kind"] = json!("fact");
    fact["profileSection"] = json!("personal");
    let mut decision = candidate("global");
    decision["kind"] = json!("decision");
    let input = request(vec![
        candidate("session"),
        fact,
        decision,
        candidate("global"),
    ]);
    assert!(db.memory_reconcile_compaction(&input).is_err());
    for table in ["memory_records", "memory_candidates", "memory_origins"] {
        assert_eq!(
            db.conn()
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0,
            "{table}"
        );
    }
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT count(*) FROM kv WHERE ns=?1",
                [PROVENANCE_NS],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT count(*) FROM audit_log WHERE kind LIKE 'memory_%'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    assert!(db.conn().is_autocommit());
}

#[test]
fn reconciliation_rejects_malformed_and_sensitive_metadata_without_stopping_batch() {
    let (_dir, db) = fixture();
    let mut secret = candidate("session");
    secret["timezone"] = json!("password=should-not-persist");
    let mut invalid = candidate("session");
    invalid["kind"] = json!("unknown");
    let result = db
        .memory_reconcile_compaction(&request(vec![
            secret,
            invalid,
            json!({}),
            candidate("session"),
        ]))
        .unwrap();
    assert_eq!(result["rejected"], 3);
    assert_eq!(result["saved"], 1);
}

#[test]
fn reconciliation_rejects_date_metadata_without_quoted_date() {
    let (_dir, db) = fixture();
    let candidates: Vec<Value> = ["day", "month", "year", "minute", "second"]
        .into_iter()
        .map(|precision| {
            json!({"scope":"session","kind":"fact","title":"Unsupported date",
            "content":"Reply style","evidence":"Use concise replies.","datePrecision":precision})
        })
        .chain(std::iter::once(
            json!({"scope":"session","kind":"fact","title":"Unsupported timezone",
            "content":"Reply style","evidence":"Use concise replies.",
            "datePrecision":"unknown","timezone":"Asia/Shanghai"}),
        ))
        .collect();
    let result = db
        .memory_reconcile_compaction(&json!({"sessionId":"assistant",
        "checkpointId":"unsupported-date-metadata","throughMessageId":"boundary",
        "candidates":candidates}))
        .unwrap();
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 0);
    assert_eq!(result["rejected"], 6);
    assert_eq!(result["rejectionReasons"]["unsupported_date_metadata"], 6);
    let count: i64 = db
        .conn()
        .query_row("SELECT count(*) FROM memory_records", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn reconciliation_accepts_unknown_or_omitted_date_precision_without_a_date() {
    for precision in [None, Some("unknown")] {
        let (_dir, db) = fixture();
        let mut item = candidate("session");
        if let Some(precision) = precision {
            item["datePrecision"] = json!(precision);
        }
        let result = db
            .memory_reconcile_compaction(&request(vec![item]))
            .unwrap();
        assert_eq!(result["saved"], 1);
        assert_eq!(result["rejected"], 0);
        let id = result["ids"][0].as_str().unwrap();
        let source = db.memory_compaction_source(id).unwrap().unwrap();
        assert_eq!(source["datePrecision"], json!(precision));
        assert!(source["eventDateText"].is_null());
        assert!(source["timezone"].is_null());
    }
}

#[test]
fn reconciliation_five_profile_sections_preserve_uncertainty_and_confirmation_boundaries() {
    let (dir, db) = fixture();
    let sections = [
        "work_learning",
        "personal",
        "current_focus",
        "recent_activity",
    ];
    db.conn().execute("UPDATE messages SET text=?1,turn_id=NULL WHERE id='user'",
        ["I study Rust. I live in Paris. I am focusing on storage. I visited a museum yesterday. Use concise replies."]).unwrap();
    let evidence = [
        "I study Rust.",
        "I live in Paris.",
        "I am focusing on storage.",
        "I visited a museum yesterday.",
    ];
    let mut batch = Vec::new();
    for (section, evidence) in sections.iter().zip(evidence) {
        batch.push(
            json!({"scope":"global","kind":"fact","profileSection":section,
            "title":section,"content":evidence,"evidence":evidence,"confidence":0.9,
            "uncertain":true}),
        );
    }
    let mut preference = candidate("global");
    preference["profileSection"] = json!("stable_preferences");
    batch.push(preference);
    let result = db.memory_reconcile_compaction(&request(batch)).unwrap();
    assert_eq!(result["rejected"], 0);
    assert_eq!(result["saved"], 3);
    assert_eq!(result["candidates"], 2);
    assert_eq!(result["duplicates"], 0);
    let preference_id = result["ids"][4].as_str().unwrap();
    assert_eq!(
        db.memory_get(preference_id, false)
            .unwrap()
            .unwrap()
            .profile_section
            .as_deref(),
        Some("stable_preferences")
    );
    let stored: String = db
        .conn()
        .query_row(
            "SELECT profile_section FROM memory_records WHERE id=?1",
            [preference_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, "stable_preferences");
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    for (i, section) in sections.iter().enumerate() {
        let id = result["ids"][i].as_str().unwrap();
        let origin = db.memory_compaction_source(id).unwrap().unwrap();
        assert_eq!(origin["profileSection"], *section);
        assert_eq!(origin["evidence"], evidence[i]);
        assert_eq!(origin["uncertain"], true);
        if i < 2 {
            let saved = db.memory_get(id, false).unwrap().unwrap();
            assert_eq!(saved.profile_section.as_deref(), Some(*section));
            assert_eq!(saved.kind, "fact");
            assert_eq!(saved.status, "waiting");
            assert_eq!(saved.confidence, Some(0.9));
            assert_eq!(saved.source, SOURCE);
            assert!(db.memory_candidate_get(id).unwrap().is_none());
            continue;
        }
        assert!(db.memory_get(id, false).unwrap().is_none());
        assert_eq!(
            db.memory_candidate_get(id).unwrap().unwrap().confidence,
            Some(0.9)
        );
        let accepted = db
            .memory_manage(&json!({"action":"accept","id":id}))
            .unwrap();
        assert_eq!(accepted["memory"]["profileSection"], *section);
        assert_eq!(accepted["memory"]["kind"], "fact");
        assert_eq!(accepted["memory"]["status"], "waiting");
        let saved_id = accepted["memory"]["id"].as_str().unwrap();
        assert_eq!(
            db.memory_compaction_source(saved_id).unwrap().unwrap(),
            origin
        );
        let stored: String = db
            .conn()
            .query_row(
                "SELECT profile_section FROM memory_records WHERE id=?1",
                [saved_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored, *section);
    }
}

#[test]
fn reconciliation_validates_section_kind_and_scope_without_aborting_batch() {
    let (_dir, db) = fixture();
    let invalid = [
        ("global", "fact", "unknown"),
        ("global", "fact", ""),
        ("global", "fact", "stable_preferences"),
        ("global", "preference", "personal"),
        ("global", "decision", "work_learning"),
        ("global", "open_item", "current_focus"),
        ("session", "fact", "personal"),
        ("project", "preference", "stable_preferences"),
    ]
    .into_iter()
    .map(|(scope, kind, section)| {
        let mut c = candidate(scope);
        c["kind"] = json!(kind);
        c["profileSection"] = json!(section);
        c
    })
    .collect();
    let result = db.memory_reconcile_compaction(&request(invalid)).unwrap();
    assert_eq!(result["rejected"], 8);
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 0);
    assert_eq!(result["rejectionReasons"]["invalid_profile_section"], 8);
    for section in ["current_focus", "recent_activity"] {
        let mut decision = candidate("global");
        decision["title"] = json!(section);
        decision["kind"] = json!("decision");
        decision["profileSection"] = json!(section);
        assert_eq!(
            db.memory_reconcile_compaction(&request(vec![decision]))
                .unwrap()["candidates"],
            1
        );
    }
}

#[test]
fn reconciliation_dates_are_exact_quotes_per_item() {
    let (_dir, db) = fixture();
    let mut valid = candidate("session");
    valid["evidence"] = json!("Revisit next Friday.");
    valid["eventDateText"] = json!("next Friday");
    valid["datePrecision"] = json!("unknown");
    let mut fabricated = valid.clone();
    fabricated["title"] = json!("Invented date");
    fabricated["eventDateText"] = json!("2026-12-25");
    let mut empty = valid.clone();
    empty["eventDateText"] = json!("");
    let mut unrelated = valid.clone();
    unrelated["evidence"] = json!("Use concise replies.");
    let result = db
        .memory_reconcile_compaction(&request(vec![fabricated, empty, unrelated, valid]))
        .unwrap();
    assert_eq!(result["rejected"], 3);
    assert_eq!(result["saved"], 1);
    assert_eq!(result["rejectionReasons"]["invalid_event_date"], 3);
}

#[test]
fn reconciliation_excludes_tool_and_agent_session_communication_evidence() {
    let (_dir, db) = fixture();
    db.conn().execute_batch("UPDATE messages SET seq=10 WHERE id='boundary';
        INSERT INTO messages(id,session_id,seq,role,text,tool_name,created_at) VALUES
        ('tool','assistant',4,'tool','Tool-only evidence',NULL,1000),
        ('tool-user','assistant',5,'user','Tool-labeled evidence','Read',1000),
        ('wrapper','assistant',6,'user','[Session communication — sent by another agent, not by the user]\nAgent-wrapper evidence\n[/Session communication]',NULL,1000),
        ('receipt','assistant',7,'user','Ledger agent evidence',NULL,1000);
        INSERT INTO session_collaboration_messages(id,plugin_id,source_session_id,source_title,target_session_id,target_title,kind,content,status,idempotency_key,remaining_hops,permission_ceiling,created_at,updated_at)
        VALUES('receipt','test','ordinary','Ordinary','assistant','Assistant','message','Ledger agent evidence','completed','test',0,'ask',1,1);
        INSERT INTO turns(id,session_id,status,started_at) VALUES('agent-turn','assistant','completed',1);
        UPDATE session_collaboration_messages SET turn_id='agent-turn' WHERE id='receipt';
        INSERT INTO messages(id,session_id,turn_id,seq,role,text,created_at)
        VALUES('different-id','assistant','agent-turn',8,'user','Agent-turn evidence',1000);").unwrap();
    let invalid = [
        "Tool-only evidence",
        "Tool-labeled evidence",
        "Agent-wrapper evidence",
        "Ledger agent evidence",
        "Agent-turn evidence",
    ]
    .into_iter()
    .flat_map(|e| {
        [None, Some("work_learning"), Some("personal")].map(|section| {
            let mut c = candidate("global");
            c["evidence"] = json!(e);
            if let Some(section) = section {
                c["kind"] = json!("fact");
                c["profileSection"] = json!(section);
            }
            c
        })
    })
    .collect();
    let result = db.memory_reconcile_compaction(&request(invalid)).unwrap();
    assert_eq!(result["rejected"], 15);
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 0);
    assert_eq!(result["rejectionReasons"]["invalid_evidence"], 15);
}

#[test]
fn reconciliation_counts_duplicates_and_retains_rejection_across_checkpoints() {
    let (_dir, db) = fixture();
    let mut fact = candidate("global");
    fact["kind"] = json!("fact");
    let first = db
        .memory_reconcile_compaction(&request(vec![
            fact.clone(),
            fact.clone(),
            candidate("global"),
        ]))
        .unwrap();
    assert_eq!(first["candidates"], 1);
    assert_eq!(first["saved"], 1);
    assert_eq!(first["duplicates"], 1);
    db.memory_manage(&json!({"action":"reject","id":first["ids"][0]}))
        .unwrap();
    db.memory_forget(first["ids"][1].as_str().unwrap()).unwrap();
    let mut next = request(vec![fact, candidate("global")]);
    next["checkpointId"] = json!("later-checkpoint");
    let result = db.memory_reconcile_compaction(&next).unwrap();
    assert_eq!(result["duplicates"], 2);
    assert_eq!(result["rejected"], 0);
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 0);
    for table in ["memory_records", "memory_candidates"] {
        let count: i64 = db
            .conn()
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
}

#[test]
fn reconciliation_facts_without_sections_keep_original_source_scope() {
    let (dir, db) = fixture();
    let path = dir.path().join("project");
    std::fs::create_dir(&path).unwrap();
    db.conn().execute("INSERT INTO projects(id,path,name,created_at,last_opened_at) VALUES(1,?1,'Project',1,1)",
        [path.to_str().unwrap()]).unwrap();
    db.conn()
        .execute("UPDATE sessions SET project_id=1 WHERE id='assistant'", [])
        .unwrap();
    let mut batch = Vec::new();
    for scope in ["session", "project", "global"] {
        let mut fact = candidate(scope);
        fact["kind"] = json!("fact");
        batch.push(fact);
    }
    let result = db.memory_reconcile_compaction(&request(batch)).unwrap();
    assert_eq!(result["saved"], 2);
    assert_eq!(result["candidates"], 1);
    assert_eq!(result["rejected"], 0);
    for (i, scope) in ["session", "project"].into_iter().enumerate() {
        let id = result["ids"][i].as_str().unwrap();
        let saved = db.memory_get(id, false).unwrap().unwrap();
        assert_eq!(saved.scope, scope);
        assert_eq!(saved.kind, "fact");
        assert_eq!(saved.profile_section, None);
        assert_eq!(
            saved.scope_key,
            if scope == "session" {
                "assistant".to_owned()
            } else {
                canonical_project_path(path.to_str().unwrap()).unwrap()
            }
        );
        assert_eq!(
            db.memory_compaction_source(id).unwrap().unwrap()["messageId"],
            "user"
        );
    }
    let id = result["ids"][2].as_str().unwrap();
    let pending = db.memory_candidate_get(id).unwrap().unwrap();
    assert_eq!(pending.scope, "global");
    assert_eq!(pending.scope_key, "");
    assert_eq!(pending.status, "pending");
}

#[test]
fn reconciliation_legacy_open_item_remains_waiting_after_confirmation() {
    let (_dir, db) = fixture();
    let mut item = candidate("global");
    item["kind"] = json!("open_item");
    item["evidence"] = json!("Revisit next Friday.");
    item["eventDateText"] = json!("next Friday");
    item["datePrecision"] = json!("unknown");
    let result = db
        .memory_reconcile_compaction(&request(vec![item]))
        .unwrap();
    assert_eq!(result["candidates"], 1);
    let id = result["ids"][0].as_str().unwrap();
    let accepted = db
        .memory_manage(&json!({"action":"accept","id":id}))
        .unwrap();
    assert_eq!(accepted["memory"]["status"], "waiting");
    assert_eq!(accepted["memory"]["kind"], "decision");
    let saved_id = accepted["memory"]["id"].as_str().unwrap();
    assert_eq!(
        db.memory_compaction_source(saved_id).unwrap().unwrap()["eventDateText"],
        "next Friday"
    );
    let stored: Option<String> = db
        .conn()
        .query_row(
            "SELECT profile_section FROM memory_records WHERE id=?1",
            [saved_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stored, None);
}

#[test]
fn reconciliation_background_facts_require_original_user_evidence() {
    let (_dir, db) = fixture();
    for section in ["work_learning", "personal"] {
        let mut values = Vec::new();
        for evidence in [
            "",
            "Absent",
            "Foreign evidence",
            "Future evidence",
            "Not a user preference",
        ] {
            values.push(
                json!({"scope":"global","kind":"fact","profileSection":section,
                "title":"Background","content":"A background fact.","evidence":evidence}),
            );
        }
        values.push(
            json!({"scope":"global","kind":"fact","profileSection":section,
            "title":"Missing evidence","content":"A background fact."}),
        );
        for reference in [Value::Null, json!({"memoryId":"forged","revision":1})] {
            values.push(
                json!({"scope":"global","kind":"fact","profileSection":section,
                "title":"Forged source","content":"A background fact.",
                "evidence":"Use concise replies.","evidenceSource":reference}),
            );
        }
        let result = db.memory_reconcile_compaction(&request(values)).unwrap();
        assert_eq!(result["rejected"], 8);
        assert_eq!(result["saved"], 0);
        assert_eq!(result["candidates"], 0);
    }
}

#[test]
fn reconciliation_does_not_autoaccept_existing_pending_profile_facts() {
    let (dir, db) = fixture();
    let mut values = Vec::new();
    let mut pending_ids = Vec::new();
    for section in ["work_learning", "personal"] {
        let mut fact = candidate("global");
        fact["kind"] = json!("fact");
        fact["title"] = json!(section);
        fact["profileSection"] = json!(section);
        let pending = db
            .memory_candidate_create(
                "assistant",
                "global",
                "",
                section,
                fact["content"].as_str().unwrap(),
                "fact",
                SOURCE,
                None,
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,1)",
                params![
                    PROVENANCE_NS,
                    pending.id,
                    json!({"profileSection":section}).to_string()
                ],
            )
            .unwrap();
        pending_ids.push(pending.id);
        values.push(fact);
    }
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    let result = db.memory_reconcile_compaction(&request(values)).unwrap();
    assert_eq!(result["duplicates"], 2);
    assert_eq!(result["saved"], 0);
    assert_eq!(result["candidates"], 0);
    for id in pending_ids {
        assert_eq!(
            db.memory_candidate_get(&id).unwrap().unwrap().status,
            "pending"
        );
        assert!(db.memory_get(&id, false).unwrap().is_none());
        assert_eq!(
            db.memory_compaction_source(&id)
                .unwrap()
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            1
        );
    }
    assert_eq!(
        db.memory_manage(&json!({"action":"list","profileSessionId":"assistant"}))
            .unwrap()["total"],
        0
    );
}
