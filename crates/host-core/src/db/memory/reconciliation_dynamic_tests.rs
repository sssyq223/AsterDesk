use super::*;

const QUOTES: [&str; 4] = [
    "I am working on AsterDesk.",
    "I am developing Companion Orb.",
    "I am looking for AI roles in Hangzhou.",
    "I discussed iOS and App Store review requirements.",
];

fn fixture() -> (tempfile::TempDir, Database) {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open_in_dir(dir.path()).unwrap();
    db.conn()
        .execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES
        ('assistant','Assistant',1,1),('other','Other assistant',1,1),('worker','Worker',1,1);
        INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES
        ('user','assistant',1,'user','Short replies. I studied literature.',1000),
        ('boundary','assistant',3,'assistant','Assistant-only claim.',3000),
        ('future','assistant',4,'user','Future claim.',4000),
        ('foreign','other',1,'user','Foreign claim.',1000);",
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES
        ('discussion','assistant',2,'user',?1,2000)",
            [QUOTES.join(" ")],
        )
        .unwrap();
    crate::assistant_identity::register(&db, "assistant").unwrap();
    crate::assistant_identity::register(&db, "other").unwrap();
    (dir, db)
}

fn discussion(index: usize) -> Value {
    json!({"scope":"session","kind":"fact","title":format!("Discussion {index}"),
        "profileSection":if index < 3 {"current_focus"} else {"recent_activity"},
        "content":QUOTES[index],"evidence":QUOTES[index]})
}

fn request(candidates: Vec<Value>) -> Value {
    json!({"sessionId":"assistant","checkpointId":"dynamic-checkpoint",
        "throughMessageId":"boundary","candidates":candidates})
}

fn profile(db: &Database) -> Value {
    db.memory_manage(&json!({"action":"list","profileSessionId":"assistant"}))
        .unwrap()
}

fn save(db: &Database, title: &str, scope: &str, key: &str, status: &str) -> MemoryRecord {
    db.memory_save_with_meta(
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
    .unwrap()
}

#[test]
fn dynamic_profile_saves_validated_background_and_discussions_before_confirmation_and_restart() {
    let (dir, db) = fixture();
    db.conn().execute("UPDATE messages SET text=?1 WHERE id='user'",
        ["Short replies. I studied literature. I live in Paris. This build uses SQLite. Keep release on this branch."]).unwrap();
    let mut values: Vec<Value> = (0..4).map(discussion).collect();
    values.push(
        json!({"scope":"global","kind":"fact","profileSection":"work_learning",
        "title":"Education","content":"I studied literature.","evidence":"I studied literature."}),
    );
    values.push(
        json!({"scope":"global","kind":"preference","profileSection":"stable_preferences",
        "title":"Reply style","content":"Short replies.","evidence":"Short replies."}),
    );
    values.push(
        json!({"scope":"session","kind":"open_item","title":"Follow up",
        "content":"Review requirements","evidence":QUOTES[3]}),
    );
    values.push(
        json!({"scope":"global","kind":"fact","profileSection":"personal",
        "title":"Home","content":"I live in Paris.","evidence":"I live in Paris."}),
    );
    for (kind, quote) in [
        ("fact", "This build uses SQLite."),
        ("decision", "Keep release on this branch."),
    ] {
        values.push(json!({"scope":"global","kind":kind,"title":kind,
            "content":quote,"evidence":quote}));
    }
    let result = db
        .memory_reconcile_compaction(&request(values.clone()))
        .unwrap();
    assert_eq!(result["saved"], 8);
    assert_eq!(result["candidates"], 2);
    assert_eq!(result["rejected"], 0);
    let before = profile(&db);
    assert_eq!(before["total"], 7);
    assert_eq!(before["candidateTotal"], 0);
    for index in 0..4 {
        let memory = before["memories"]
            .as_array()
            .unwrap()
            .iter()
            .find(|memory| memory["content"] == QUOTES[index])
            .unwrap();
        assert_eq!(memory["scope"], "session");
        assert_eq!(memory["scopeKey"], "assistant");
        assert_eq!(memory["kind"], "fact");
        assert_eq!(
            memory["profileSection"],
            discussion(index)["profileSection"]
        );
        let source = db
            .memory_compaction_source(memory["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(source["messageId"], "discussion");
        assert_eq!(source["evidence"], QUOTES[index]);
    }
    for (section, quote) in [
        ("work_learning", "I studied literature."),
        ("personal", "I live in Paris."),
    ] {
        let memory = before["memories"]
            .as_array()
            .unwrap()
            .iter()
            .find(|memory| memory["profileSection"] == section)
            .unwrap();
        assert_eq!(memory["scope"], "global");
        assert_eq!(memory["kind"], "fact");
        assert_eq!(memory["status"], "active");
        assert_eq!(memory["source"], "assistant-compaction");
        assert_eq!(memory["content"], quote);
        let id = memory["id"].as_str().unwrap();
        assert!(db.memory_candidate_get(id).unwrap().is_none());
        let source = db.memory_compaction_source(id).unwrap().unwrap();
        assert_eq!(source["messageId"], "user");
        assert_eq!(source["evidence"], quote);
        assert_eq!(source["sourceCreatedAt"], 1000);
        assert_eq!(source["checkpointId"], "dynamic-checkpoint");
        assert!(source.get("evidenceSource").is_none());
        let audit: String = db.conn().query_row(
            "SELECT payload_json FROM audit_log WHERE kind='memory_saved' AND json_extract(payload_json,'$.memoryId')=?1",
            [id], |row| row.get(0)).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&audit).unwrap()["source"],
            "assistant-compaction"
        );
    }
    for index in [8, 9] {
        let id = result["ids"][index].as_str().unwrap();
        assert!(db.memory_get(id, false).unwrap().is_none());
        assert_eq!(
            db.memory_candidate_get(id).unwrap().unwrap().status,
            "pending"
        );
    }
    let replay = db
        .memory_reconcile_compaction(&request(values.clone()))
        .unwrap();
    assert_eq!(replay["duplicates"], 10);
    assert_eq!(replay["saved"], 0);
    assert_eq!(replay["candidates"], 0);
    assert_eq!(before["memories"], profile(&db)["memories"]);
    drop(db);
    let db = Database::open_in_dir(dir.path()).unwrap();
    assert_eq!(before, profile(&db));
    let mut next = request(values);
    next["checkpointId"] = json!("after-restart");
    let replay = db.memory_reconcile_compaction(&next).unwrap();
    assert_eq!(replay["duplicates"], 10);
    assert_eq!(replay["saved"], 0);
    assert_eq!(before, profile(&db));
    let accepted: i64 = db.conn().query_row(
        "SELECT count(*) FROM audit_log WHERE kind='memory_candidate_accepted' OR json_extract(payload_json,'$.source')='user-confirmed'",
        [], |row| row.get(0)).unwrap();
    assert_eq!(accepted, 0);
    let activity = before["memories"]
        .as_array()
        .unwrap()
        .iter()
        .find(|memory| memory["content"] == QUOTES[3])
        .unwrap();
    for patch in [
        json!({"profileSection":"personal"}),
        json!({"kind":"preference"}),
    ] {
        let mut update = patch;
        update["action"] = json!("update");
        update["id"] = activity["id"].clone();
        update["revision"] = activity["revision"].clone();
        assert!(db.memory_manage(&update).is_err());
    }
    let edited = db
        .memory_manage(&json!({"action":"update","id":activity["id"],
        "revision":activity["revision"],"content":"Discussed App Store requirements.",
        "profileSection":"recent_activity"}))
        .unwrap();
    assert_eq!(edited["memory"]["scope"], "session");
    assert_eq!(edited["memory"]["profileSection"], "recent_activity");
    assert_eq!(profile(&db)["total"], 7);
    for index in [4, 7] {
        let id = result["ids"][index].as_str().unwrap();
        db.memory_forget(id).unwrap();
        let replay = db
            .memory_reconcile_compaction(&request(vec![next["candidates"][index].clone()]))
            .unwrap();
        assert_eq!(replay["duplicates"], 1);
        assert_eq!(replay["saved"], 0);
        assert!(db.memory_get(id, false).unwrap().is_none());
    }
    assert_eq!(profile(&db)["total"], 5);
}

#[test]
fn dynamic_profile_rejects_incompatible_sections_and_non_user_evidence() {
    let (_dir, db) = fixture();
    let mut values = Vec::new();
    for (kind, section) in [
        ("fact", "personal"),
        ("preference", "stable_preferences"),
        ("decision", "current_focus"),
        ("open_item", "recent_activity"),
    ] {
        let mut value = discussion(0);
        value["kind"] = json!(kind);
        value["profileSection"] = json!(section);
        values.push(value);
    }
    for evidence in ["Foreign claim.", "Assistant-only claim.", "Future claim."] {
        let mut value = discussion(3);
        value["evidence"] = json!(evidence);
        values.push(value);
    }
    let mut dated = discussion(3);
    dated["datePrecision"] = json!("day");
    values.push(dated);
    let result = db.memory_reconcile_compaction(&request(values)).unwrap();
    assert_eq!(result["saved"], 0);
    assert_eq!(result["rejected"], 8);
    assert_eq!(result["rejectionReasons"]["invalid_profile_section"], 4);
    assert_eq!(result["rejectionReasons"]["invalid_evidence"], 3);
    assert_eq!(result["rejectionReasons"]["unsupported_date_metadata"], 1);
}

#[test]
fn dynamic_profile_enforces_independent_durable_focus_and_activity_quotas() {
    for (durable, focus, recent) in [(9, 4, 3), (8, 5, 3), (8, 3, 5)] {
        let (_dir, db) = fixture();
        let mut values = Vec::new();
        for index in 0..durable {
            values.push(
                json!({"scope":"session","kind":"open_item","title":format!("Todo {index}"),
                "content":"Review requirements","evidence":QUOTES[3]}),
            );
        }
        for (section, count) in [("current_focus", focus), ("recent_activity", recent)] {
            for index in 0..count {
                let mut value = discussion(3);
                value["profileSection"] = json!(section);
                value["title"] = json!(format!("{section} {index}"));
                values.push(value);
            }
        }
        let result = db.memory_reconcile_compaction(&request(values)).unwrap();
        assert_eq!(result["saved"], 15);
        assert_eq!(result["rejected"], 1);
        assert_eq!(result["rejectionReasons"]["candidate_quota_exceeded"], 1);
        assert_eq!(profile(&db)["total"], focus.min(4) + recent.min(4));
    }
}

#[test]
fn dynamic_profile_listing_uses_owned_scope_not_mutable_origin() {
    let (_dir, db) = fixture();
    let own = save(&db, "Owned discussion", "session", "assistant", "active");
    let foreign = save(&db, "Foreign discussion", "session", "other", "active");
    save(&db, "Worker discussion", "session", "worker", "active");
    save(&db, "Global fact", "global", "", "active");
    db.conn()
        .execute(
            "INSERT INTO memory_origins VALUES(?1,'other','Other')",
            [&own.id],
        )
        .unwrap();
    db.conn()
        .execute(
            "INSERT INTO memory_origins VALUES(?1,'assistant','Assistant')",
            [&foreign.id],
        )
        .unwrap();
    let result = profile(&db);
    assert_eq!(result["total"], 2);
    let ids: Vec<&str> = result["memories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|memory| memory["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&own.id.as_str()));
    assert!(!ids.contains(&foreign.id.as_str()));
    assert_eq!(
        db.memory_manage(&json!({"action":"list"})).unwrap()["total"],
        4
    );
    for invalid in [json!("worker"), json!("missing"), json!(""), Value::Null] {
        assert!(db
            .memory_manage(&json!({"action":"list","profileSessionId":invalid}))
            .is_err());
    }
}

#[test]
fn dynamic_profile_listing_excludes_cold_deleted_and_pending_across_pages_and_search() {
    let (_dir, db) = fixture();
    for index in 0..61 {
        save(
            &db,
            &format!("Discussion {index:03}"),
            "session",
            "assistant",
            "active",
        );
    }
    save(&db, "Cold discussion", "session", "assistant", "reference");
    save(&db, "Waiting discussion", "session", "assistant", "waiting");
    let deleted = save(&db, "Deleted discussion", "session", "assistant", "active");
    db.memory_forget(&deleted.id).unwrap();
    let first = db
        .memory_manage(
            &json!({"action":"list","profileSessionId":"assistant","includeDeleted":true}),
        )
        .unwrap();
    let second = db
        .memory_manage(&json!({"action":"list","profileSessionId":"assistant","offset":50}))
        .unwrap();
    assert_eq!(first["total"], 61);
    assert_eq!(first["memories"].as_array().unwrap().len(), 50);
    assert_eq!(second["total"], 61);
    assert_eq!(second["memories"].as_array().unwrap().len(), 11);
    let mut ids: Vec<&Value> = first["memories"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["memories"].as_array().unwrap())
        .map(|memory| &memory["id"])
        .collect();
    ids.sort_by_key(|id| id.as_str().unwrap());
    ids.dedup();
    assert_eq!(ids.len(), 61);
    let search = db
        .memory_manage(
            &json!({"action":"list","profileSessionId":"assistant","query":"Discussion 060"}),
        )
        .unwrap();
    assert_eq!(search["total"], 1);
    assert_eq!(search["memories"][0]["title"], "Discussion 060");
}

fn profile_source_record(db: &Database, scope: &str, key: &str, title: &str) -> MemoryRecord {
    db.memory_save_with_meta(
        None,
        scope,
        key,
        title,
        title,
        "fact",
        "agent:worker",
        None,
        false,
        MemoryMeta {
            status: Some("active"),
            ..MemoryMeta::default()
        },
    )
    .unwrap()
}
fn source_grant(db: &Database, enabled: bool) {
    db.set_setting(
        "activeMemory",
        &json!({"enabled":true,"sessionIds":["assistant","other","worker"],
        "assistantCrossProjectRead":enabled}),
    )
    .unwrap();
}
fn sourced_candidate(record: &MemoryRecord) -> Value {
    json!({"scope":"session","kind":"fact","profileSection":"recent_activity",
        "title":"Project progress","content":"Project progress was recorded.","evidence":record.content,
        "evidenceSource":{"memoryId":record.id,"revision":record.revision}})
}
#[test]
fn profile_context_grant_partition_bounds_and_projection() {
    let (dir, db) = fixture();
    let key = dir.path().to_str().unwrap();
    let record = profile_source_record(&db, "project", key, "AsterDesk implementation is ongoing.");
    let global = save(&db, "Confirmed background", "global", "", "active");
    let own = save(&db, "Own discussion", "session", "assistant", "active");
    let foreign = save(&db, "Foreign discussion", "session", "other", "active");
    source_grant(&db, false);
    let context = db.assistant_profile_context("assistant").unwrap();
    assert!(context["sources"].as_array().unwrap().is_empty());
    let ids: Vec<_> = context["existingProfile"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&global.id.as_str()) && ids.contains(&own.id.as_str()));
    assert!(!ids.contains(&foreign.id.as_str()));
    assert!(db.assistant_profile_context("worker").is_err());
    source_grant(&db, true);
    let today = chrono::Local::now().date_naive();
    let own_daily = profile_source_record(
        &db,
        "daily",
        &json!(["assistant-memory:assistant", today.to_string()]).to_string(),
        "Own daily progress",
    );
    let other_daily = profile_source_record(
        &db,
        "daily",
        &json!(["assistant-memory:other", today.to_string()]).to_string(),
        "Private other daily",
    );
    let old = profile_source_record(
        &db,
        "daily",
        &json!([key, (today - chrono::Duration::days(7)).to_string()]).to_string(),
        "Old daily",
    );
    let context = db.assistant_profile_context("assistant").unwrap();
    let ids: Vec<_> = context["sources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&record.id.as_str()) && ids.contains(&own_daily.id.as_str()));
    assert!(!ids.contains(&other_daily.id.as_str()) && !ids.contains(&old.id.as_str()));
    assert!(!ids.contains(&global.id.as_str()) && !ids.contains(&own.id.as_str()));
    for i in 0..70 {
        profile_source_record(&db, "project", key, &format!("Bounded record {i}"));
    }
    let context = db.assistant_profile_context("assistant").unwrap();
    assert!(context["sources"].as_array().unwrap().len() <= 48);
    assert!(context.to_string().len() < 49_000);
    assert_eq!(context["truncated"], true);
}
#[test]
fn authorized_memory_source_reconciles_projects_into_session_profile_with_provenance() {
    let (dir, db) = fixture();
    source_grant(&db, true);
    let record = profile_source_record(
        &db,
        "project",
        dir.path().to_str().unwrap(),
        "Project implementation advanced.",
    );
    let result = db
        .memory_reconcile_compaction(&request(vec![sourced_candidate(&record)]))
        .unwrap();
    assert_eq!(
        (result["saved"].as_u64(), result["rejected"].as_u64()),
        (Some(1), Some(0))
    );
    let id = result["ids"][0].as_str().unwrap();
    let provenance = db.memory_compaction_source(id).unwrap().unwrap();
    assert!(provenance["messageId"].is_null());
    assert_eq!(provenance["evidenceSource"]["memoryId"], record.id);
    assert_eq!(provenance["evidenceSource"]["revision"], record.revision);
    assert_eq!(provenance["evidenceSource"]["quote"], record.content);
    assert_eq!(profile(&db)["memories"].as_array().unwrap().len(), 1);
}
#[test]
fn memory_source_rechecks_revision_deletion_status_scope_and_grant() {
    for failure in [
        "revision",
        "deleted",
        "status",
        "grant",
        "foreign",
        "global",
        "profile",
        "quote",
        "promotion",
        "promotion_work_learning",
        "date",
    ] {
        let (dir, db) = fixture();
        source_grant(&db, true);
        let record = profile_source_record(
            &db,
            "project",
            dir.path().to_str().unwrap(),
            "Project implementation advanced.",
        );
        let mut candidate = sourced_candidate(&record);
        match failure {
            "revision" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET revision=revision+1 WHERE id=?1",
                        [&record.id],
                    )
                    .unwrap();
            }
            "deleted" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET deleted_at=1 WHERE id=?1",
                        [&record.id],
                    )
                    .unwrap();
            }
            "status" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET status='done' WHERE id=?1",
                        [&record.id],
                    )
                    .unwrap();
            }
            "grant" => source_grant(&db, false),
            "foreign" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET scope='daily',scope_key=?2 WHERE id=?1",
                        params![
                            record.id,
                            json!([
                                "assistant-memory:other",
                                chrono::Local::now().date_naive().to_string()
                            ])
                            .to_string()
                        ],
                    )
                    .unwrap();
            }
            "global" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET scope='global',scope_key='' WHERE id=?1",
                        [&record.id],
                    )
                    .unwrap();
            }
            "profile" => {
                db.conn()
                    .execute(
                        "UPDATE memory_records SET profile_section='recent_activity' WHERE id=?1",
                        [&record.id],
                    )
                    .unwrap();
            }
            "quote" => candidate["evidence"] = json!("A forged statement"),
            "promotion" | "promotion_work_learning" => {
                candidate["scope"] = json!("global");
                candidate["profileSection"] = json!(if failure == "promotion" {
                    "personal"
                } else {
                    "work_learning"
                });
            }
            "date" => {
                candidate["eventDateText"] = json!("2026-12-21");
                candidate["datePrecision"] = json!("day");
            }
            _ => unreachable!(),
        }
        let result = db
            .memory_reconcile_compaction(&request(vec![candidate]))
            .unwrap();
        assert_eq!(result["rejected"], 1, "{failure}");
        assert_eq!(result["saved"], 0, "{failure}");
        assert!(
            profile(&db)["memories"]
                .as_array()
                .unwrap()
                .iter()
                .all(|item| item["title"] != "Project progress"),
            "{failure}"
        );
    }
}
#[test]
fn malformed_memory_reference_never_falls_back_to_user_evidence() {
    for reference in [
        Value::Null,
        json!({}),
        json!({"memoryId":"missing","revision":0}),
        json!({"memoryId":"missing","revision":1,"extra":true}),
    ] {
        let (_dir, db) = fixture();
        let mut candidate = json!({"scope":"session","kind":"fact","profileSection":"recent_activity",
            "title":"Malformed source","content":"Quoted user text","evidence":"Short replies."});
        candidate["evidenceSource"] = reference;
        let result = db
            .memory_reconcile_compaction(&request(vec![candidate]))
            .unwrap();
        assert_eq!(result["rejected"], 1);
        assert_eq!(result["saved"], 0);
    }
}

#[test]
fn daily_profile_is_dated_authorized_and_idempotent() {
    let (dir, db) = fixture();
    let key = dir.path().to_str().unwrap();
    source_grant(&db, true);
    let prepare = json!({"sessionId":"assistant","action":"prepare"});
    profile_source_record(&db, "project", key, "Related project");
    assert!(db.daily_profile(&prepare).unwrap().is_null());
    let today = chrono::Local::now().date_naive();
    profile_source_record(
        &db,
        "daily",
        &json!([key, today.to_string()]).to_string(),
        "Still in progress",
    );
    assert!(db.daily_profile(&prepare).unwrap().is_null());
    let yesterday = (today - chrono::Duration::days(1)).to_string();
    let daily = profile_source_record(
        &db,
        "daily",
        &json!([key, yesterday]).to_string(),
        "Completed project review",
    );
    let job = db.daily_profile(&prepare).unwrap();
    assert_eq!(job["day"], yesterday);
    assert_eq!(job["context"]["sources"].as_array().unwrap().len(), 2);
    let apply = json!({"sessionId":"assistant","action":"apply","job":job,"candidates":[sourced_candidate(&daily)]});
    source_grant(&db, false);
    assert!(db.daily_profile(&apply).is_err());
    source_grant(&db, true);
    db.daily_profile(&apply).unwrap();
    assert!(db.daily_profile(&apply).is_err());
    assert!(db.daily_profile(&prepare).unwrap().is_null());
    let args = json!({"view":"profile"});
    assert!(db
        .execute_memory_tool("memory_list", &args, "worker", None)
        .is_err());
    let profile = db
        .execute_memory_tool("memory_list", &args, "assistant", None)
        .unwrap();
    assert_eq!(profile["day"], yesterday);
    assert_eq!(profile["sections"].as_array().unwrap().len(), 2);
    assert!(profile
        .to_string()
        .contains("Project progress was recorded."));
    let history = db
        .memory_manage(&json!({"action":"profileHistory","profileSessionId":"assistant"}))
        .unwrap();
    assert_eq!(history["versions"][0]["source"], "daily");
    assert_eq!(history["versions"][0]["day"], yesterday);
    let directory = db
        .active_memory_directory("assistant", Some("session"), None, 0, 20)
        .unwrap();
    assert!(!directory.to_string().contains("Project progress"));
    let doc = db
        .memory_manage(&json!({"action":"profileDocument","profileSessionId":"assistant"}))
        .unwrap()["document"]
        .clone();
    let saved=db.memory_manage(&json!({"action":"profileSave","profileSessionId":"assistant","expectedVersionId":doc["id"],"sections":doc["sections"]})).unwrap();
    assert_eq!(saved["document"]["minor"], 1);
    source_grant(&db, false);
    assert!(db
        .execute_memory_tool("memory_list", &args, "assistant", None)
        .is_err());
}
