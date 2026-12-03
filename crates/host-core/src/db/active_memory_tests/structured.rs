use super::*;

#[test]
fn topic_key_upserts_across_days_within_partition_without_leaking() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = enabled_db(&dir.path().join("topics.sqlite"));

    let first = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-11-01",
                "topicKey": "  AsterDesk / Structured Memory ",
                "status": "active",
                "projectTag": "AsterDesk",
                "kind": "decision",
                "title": "AsterDesk structured memory plan",
                "content": "Keep SQLite authoritative with hot/cold status layering."
            }),
            "pilot",
            None,
        )
        .unwrap();
    assert_eq!(first["topicKey"], "asterdesk-/-structured-memory");
    assert_eq!(first["status"], "active");
    assert_eq!(first["projectTag"], "AsterDesk");
    assert_eq!(first["revision"], 1);

    // Updating the same topicKey on a later date in the same non-project
    // partition updates in place instead of spawning a second daily card.
    let updated = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-03",
                "topicKey": "asterdesk / structured memory",
                "status": "done",
                "projectTag": "AsterDesk",
                "kind": "decision",
                "title": "AsterDesk structured memory landed",
                "content": "Shipped v27 migration, topicKey upsert, and hot/cold layering."
            }),
            "pilot",
            None,
        )
        .unwrap();
    assert_eq!(updated["id"], first["id"]);
    assert_eq!(updated["revision"], 2);
    assert_eq!(updated["status"], "done");
    assert!(updated["scopeKey"].as_str().unwrap().contains("2026-12-03"));

    // Same topicKey in a DIFFERENT partition (project-scoped daily) must NOT
    // collide with the non-project record.
    let isolated = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "scope": "daily",
                "date": "2026-12-03",
                "topicKey": "asterdesk / structured memory",
                "title": "Project partition card",
                "content": "Scoped strictly to workspace project."
            }),
            "pilot",
            project.to_str(),
        )
        .unwrap();
    assert_ne!(isolated["id"], first["id"]);
}

#[test]
fn hot_cold_directory_excludes_reference_and_settled_while_recall_searches_all_dates() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("layers.sqlite"));

    let active_recent = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "topicKey": "asterdesk/active-branch",
                "status": "active",
                "projectTag": "AsterDesk",
                "title": "Active branch card",
                "content": "Implementing structured memory on feat/structured-memory-v2."
            }),
            "pilot",
            None,
        )
        .unwrap();

    // Older active topic card (>7 days ago) stays visible via olderActiveTopics.
    let active_old = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "date": "2026-10-01",
                "topicKey": "asterdesk/pending-decision",
                "status": "waiting",
                "projectTag": "AsterDesk",
                "title": "Waiting design decision",
                "content": "Awaiting user decision on cold storage cap."
            }),
            "pilot",
            None,
        )
        .unwrap();

    // Cold reference card from >30 days ago (e.g. ROVAI project discussion).
    let reference = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "date": "2026-09-15",
                "topicKey": "ref/rovai",
                "status": "reference",
                "title": "ROVAI architecture notes",
                "content": "Useful reference project for agent workflow ideas."
            }),
            "pilot",
            None,
        )
        .unwrap();

    let abandoned = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "topicKey": "asterdesk/heuristic-nudge",
                "status": "abandoned",
                "projectTag": "AsterDesk",
                "title": "Dropped heuristic project nudge",
                "content": "Removed text-scanning nudge because it overfitted unregistered paths."
            }),
            "pilot",
            None,
        )
        .unwrap();

    let hot_dir = db
        .active_memory_directory("pilot", None, None, 0, 4)
        .unwrap();
    assert_eq!(hot_dir["hotCount"], 2);
    assert_eq!(hot_dir["coldCount"], 2);
    assert_eq!(hot_dir["hotLimit"], memory::HOT_MEMORY_LIMIT);
    let hot_json = hot_dir.to_string();
    assert!(hot_json.contains(active_recent["id"].as_str().unwrap()));
    assert!(hot_json.contains(active_old["id"].as_str().unwrap()));
    assert!(hot_json.contains("\"olderActiveTopics\":true"));
    assert!(!hot_json.contains(reference["id"].as_str().unwrap()));
    assert!(!hot_json.contains(abandoned["id"].as_str().unwrap()));

    // Explicit includeArchived exposes cold entries when browsing without keywords.
    let archived_dir = db
        .execute_memory_tool(
            "memory_list",
            &json!({"view": "directory", "scope": "daily", "date": "2026-09-15", "includeArchived": true}),
            "pilot",
            None,
        )
        .unwrap();
    assert!(archived_dir
        .to_string()
        .contains(reference["id"].as_str().unwrap()));

    // memory_recall searches across ALL dates in the authorized partition,
    // including >30-day-old reference cards and abandoned decisions, plus projectTag.
    let rovai_hits = db
        .execute_memory_tool("memory_recall", &json!({"query": "ROVAI"}), "pilot", None)
        .unwrap();
    assert_eq!(rovai_hits.as_array().unwrap().len(), 1);
    assert_eq!(rovai_hits[0]["id"], reference["id"]);

    let abandoned_hits = db
        .execute_memory_tool(
            "memory_recall",
            &json!({"query": "heuristic overfitted"}),
            "pilot",
            None,
        )
        .unwrap();
    assert_eq!(abandoned_hits[0]["id"], abandoned["id"]);

    let tag_hits = db
        .execute_memory_tool(
            "memory_recall",
            &json!({"query": "AsterDesk"}),
            "pilot",
            None,
        )
        .unwrap();
    assert_eq!(tag_hits.as_array().unwrap().len(), 3);
}

#[test]
fn verbose_write_emits_conciseness_guidance_and_batch_management_preserves_global_and_restore() {
    let dir = tempfile::tempdir().unwrap();
    let db = enabled_db(&dir.path().join("manage-v2.sqlite"));

    let verbose = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "title": "Verbose card",
                "content": "a".repeat(500)
            }),
            "pilot",
            None,
        )
        .unwrap();
    assert!(verbose["guidance"]
        .as_str()
        .unwrap()
        .contains("Card is verbose"));

    let concise = db
        .execute_memory_tool(
            "memory_save",
            &json!({
                "title": "Concise card",
                "content": "Short decision note.",
                "status": "reference"
            }),
            "pilot",
            None,
        )
        .unwrap();
    assert!(concise.get("guidance").is_none());

    let global_pref = db
        .memory_save(
            None,
            "global",
            "",
            "Style preference",
            "Keep replies concise",
            "preference",
            "user",
            None,
            true,
        )
        .unwrap();

    // Filter by hot / cold / exact status in memory_manage.
    assert_eq!(
        db.memory_manage(&json!({"action": "list", "status": "hot"}))
            .unwrap()["total"],
        2
    );
    assert_eq!(
        db.memory_manage(&json!({"action": "list", "status": "reference"}))
            .unwrap()["total"],
        1
    );

    // archiveBatch moves selected records to cold status.
    let archived = db
        .memory_manage(&json!({
            "action": "archiveBatch",
            "ids": [verbose["id"]],
            "status": "done"
        }))
        .unwrap();
    assert_eq!(archived["updatedCount"], 1);
    assert_eq!(
        db.memory_get(verbose["id"].as_str().unwrap(), false)
            .unwrap()
            .unwrap()
            .status,
        "done"
    );

    // forgetFiltered on scope='daily' cleans daily logs while protecting global.
    let cleared = db
        .memory_manage(&json!({
            "action": "forgetFiltered",
            "scope": "daily"
        }))
        .unwrap();
    assert_eq!(cleared["forgottenCount"], 2);
    assert!(db.memory_get(&global_pref.id, false).unwrap().is_some());
    assert!(db
        .memory_get(verbose["id"].as_str().unwrap(), false)
        .unwrap()
        .is_none());

    // Soft-deleted records remain reversible and survive session deletion.
    assert!(crate::sessions::delete_session(&db, "pilot").unwrap());
    let restored = db
        .memory_manage(&json!({"action": "restore", "id": concise["id"]}))
        .unwrap();
    assert_eq!(restored["memory"]["status"], "reference");
}

#[test]
fn v26_to_v27_migration_adds_structured_columns_and_rebuilds_fts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v26.sqlite");
    {
        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        conn.execute_batch(
            "DROP TRIGGER memory_records_ai;
             DROP TRIGGER memory_records_ad;
             DROP TRIGGER memory_records_au;
             DROP TABLE memory_records_fts;
             DROP TABLE memory_records;
             CREATE TABLE memory_records (
               rowid        INTEGER PRIMARY KEY,
               id           TEXT NOT NULL UNIQUE,
               scope        TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'daily')),
               scope_key    TEXT NOT NULL,
               title        TEXT NOT NULL DEFAULT '',
               content      TEXT NOT NULL,
               kind         TEXT NOT NULL,
               source       TEXT NOT NULL,
               confidence   REAL,
               pinned       INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
               created_at   INTEGER NOT NULL,
               updated_at   INTEGER NOT NULL,
               accessed_at  INTEGER NOT NULL,
               deleted_at   INTEGER,
               revision     INTEGER NOT NULL DEFAULT 1
             );
             CREATE VIRTUAL TABLE memory_records_fts USING fts5(
               title, content, scope_key,
               content='memory_records', content_rowid='rowid', tokenize='unicode61'
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO memory_records
               (id, scope, scope_key, title, content, kind, source, pinned, created_at, updated_at, accessed_at, revision)
             VALUES ('legacy-1', 'global', '', 'Legacy note', 'Preserved across v27', 'fact', 'user', 0, 1, 2, 3, 1)",
            [],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 26i64).unwrap();
    }
    let migrated = Database::open(&path).unwrap();
    assert_eq!(
        migrated
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    let legacy = migrated.memory_get("legacy-1", false).unwrap().unwrap();
    assert_eq!(legacy.status, "active");
    assert_eq!(legacy.topic_key, None);
    assert_eq!(legacy.project_tag, None);
    assert_eq!(
        migrated
            .memory_search("Preserved", "global", "", false, 10)
            .unwrap()
            .len(),
        1
    );
    assert!(migration_backup_path(&path, 26).exists());
}
