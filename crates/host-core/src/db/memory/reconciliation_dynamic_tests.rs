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
fn dynamic_profile_saves_discussions_without_global_confirmation_bypass() {
    let (_dir, db) = fixture();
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
    let result = db
        .memory_reconcile_compaction(&request(values.clone()))
        .unwrap();
    assert_eq!(result["saved"], 6);
    assert_eq!(result["candidates"], 1);
    assert_eq!(result["rejected"], 0);
    let before = profile(&db);
    assert_eq!(before["total"], 5);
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
    let replay = db.memory_reconcile_compaction(&request(values)).unwrap();
    assert_eq!(replay["duplicates"], 7);
    assert_eq!(before["memories"], profile(&db)["memories"]);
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
