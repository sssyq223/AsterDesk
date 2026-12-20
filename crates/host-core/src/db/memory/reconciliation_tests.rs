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
    db.memory_forget(first["ids"][0].as_str().unwrap()).unwrap();
    let third = db.memory_reconcile_compaction(&input).unwrap();
    assert_eq!(third["saved"], 0);
    assert_eq!(third["candidates"], 0);
}

#[test]
fn reconciliation_rolls_back_records_candidates_origins_provenance_and_audit() {
    let (_dir, db) = fixture();
    db.conn().execute_batch("CREATE TEMP TRIGGER fail_reconcile BEFORE INSERT ON audit_log
        WHEN NEW.kind='memory_compaction_reconciled' AND json_extract(NEW.payload_json,'$.scope')='global'
        BEGIN SELECT RAISE(ABORT,'forced reconciliation failure'); END;").unwrap();
    let input = request(vec![candidate("session"), candidate("global")]);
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
    invalid["kind"] = json!("fact");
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
