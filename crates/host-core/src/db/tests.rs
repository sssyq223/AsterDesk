use super::*;

#[path = "team_compat_tests.rs"]
mod team_compat_tests;

#[test]
fn project_memory_is_path_scoped_and_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();

    assert_eq!(
        db.get_project_memory(first.to_str().unwrap())
            .unwrap()
            .content,
        ""
    );
    let saved = db
        .set_project_memory(first.to_str().unwrap(), "Keep the API stable.")
        .unwrap();
    assert_eq!(saved.content, "Keep the API stable.");
    assert!(saved.updated_at > 0);
    assert_eq!(
        db.get_project_memory(&format!("{}/", first.to_string_lossy()))
            .unwrap()
            .content,
        "Keep the API stable."
    );
    assert_eq!(
        db.get_project_memory(second.to_str().unwrap())
            .unwrap()
            .content,
        ""
    );
    let structured = serde_json::json!([
        {
            "id": "api",
            "title": "API",
            "content": "Keep the API stable."
        },
        {
            "id": "blank",
            "title": "Ignored",
            "content": "  "
        }
    ]);
    let structured_saved = db
        .set_project_memory_entries(first.to_str().unwrap(), &structured)
        .unwrap();
    assert_eq!(structured_saved.content, "## API\n\nKeep the API stable.");
    assert_eq!(structured_saved.entries.as_ref().unwrap().len(), 1);
    assert_eq!(
        db.get_project_memory(first.to_str().unwrap())
            .unwrap()
            .entries
            .unwrap()[0]
            .title,
        "API"
    );
    let oversized = "x".repeat(MAX_PROJECT_MEMORY_BYTES + 1);
    assert!(db
        .set_project_memory(first.to_str().unwrap(), &oversized)
        .is_err());
    assert_eq!(
        db.get_project_memory(first.to_str().unwrap())
            .unwrap()
            .content,
        "## API\n\nKeep the API stable."
    );
}

#[test]
fn memory_candidates_require_confirmation_and_reject_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn()
        .execute(
            "INSERT INTO sessions (id, created_at, updated_at) VALUES ('candidate-session', 1, 1)",
            [],
        )
        .unwrap();
    let candidate = db
        .memory_candidate_create(
            "candidate-session",
            "global",
            "",
            "Preferred editor",
            "Use the dark theme",
            "preference",
            "test",
            Some(0.98),
        )
        .unwrap();
    assert_eq!(candidate.status, "pending");
    assert!(db
        .memory_search("dark theme", "global", "", true, 10)
        .unwrap()
        .is_empty());
    let accepted = db
        .memory_candidate_resolve(
            "candidate-session",
            &candidate.id,
            true,
            None,
            None,
            None,
            None,
            "",
        )
        .unwrap()
        .unwrap();
    assert_eq!(accepted.status, "accepted");
    assert_eq!(
        db.memory_search("dark theme", "global", "", true, 10)
            .unwrap()
            .len(),
        1
    );
    let rejected = db.memory_candidate_create(
        "candidate-session",
        "global",
        "",
        "Secret",
        "api_key=do-not-store",
        "fact",
        "test",
        Some(0.99),
    );
    assert!(rejected.is_err());
}

#[test]
fn automatic_project_memory_is_scoped_and_audited() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let memory = db
        .memory_auto_save(
            Some(project.to_str().unwrap()),
            "API decision",
            "Keep API stable",
            "decision",
            Some(0.97),
        )
        .unwrap();
    assert_eq!(memory.scope, "project");
    assert_eq!(memory.source, "runtime-auto");
    assert_eq!(
        db.memory_search("API stable", "project", project.to_str().unwrap(), true, 10)
            .unwrap()
            .len(),
        1
    );
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .unwrap_or(false)
}

#[test]
fn v14_database_migrates_to_v15_with_the_turn_queue() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "DROP INDEX idx_turn_queue_idempotency;
                     DROP INDEX idx_turn_queue_session;
                     DROP TABLE turn_queue;",
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 14).unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(schema_version(db.conn()), SCHEMA_VERSION);
    assert!(table_exists(db.conn(), "turn_queue"));
    assert!(migration_backup_path(&path, 14).exists());
}

#[test]
fn v18_database_migrates_session_thinking_omit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 18).unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(schema_version(db.conn()), SCHEMA_VERSION);
    assert!(migration_backup_path(&path, 18).exists());
    let sql: String = db
        .conn()
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(sql.contains("'omit'"), "{sql}");
}

#[test]
fn v19_database_migrates_side_ask_provenance_column() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch("ALTER TABLE sessions DROP COLUMN side_ask_parent_json;")
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 19).unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(schema_version(db.conn()), SCHEMA_VERSION);
    let columns: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name = 'side_ask_parent_json'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(columns, 1);
    assert!(migration_backup_path(&path, 19).exists());
}

fn schema_version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap()
}

fn insert_raw_app_settings(db: &Database, raw: &str) {
    db.conn()
        .execute(
            "INSERT INTO kv (ns, key, value_json, updated_at)
                 VALUES ('app', 'app', ?1, 1)
                 ON CONFLICT(ns, key) DO UPDATE SET value_json = excluded.value_json",
            params![raw],
        )
        .unwrap();
}

fn assert_readable_migration_backup(path: &Path, version: i64) {
    let backup_path = migration_backup_path(path, version);
    assert!(
        backup_path.exists(),
        "missing {} backup",
        backup_path.display()
    );
    let backup = Connection::open(&backup_path).unwrap();
    assert_eq!(schema_version(&backup), version);
    let integrity: String = backup
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");
    drop(backup);
}

fn fail_v8_migration(path: &Path) -> String {
    let error = match Database::open(path) {
        Ok(db) => {
            drop(db);
            panic!("schema v8 migration unexpectedly succeeded")
        }
        Err(error) => error,
    };
    let source = Connection::open(path).unwrap();
    assert_eq!(schema_version(&source), 8);
    drop(source);
    assert_readable_migration_backup(path, 8);
    error.to_string()
}

#[test]
fn fresh_open_creates_latest_schema() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    for table in [
        "kv",
        "projects",
        "providers",
        "models",
        "sessions",
        "turns",
        "notifications",
        "messages",
        "message_revisions",
        "artifacts",
        "scheduled_tasks",
        "task_runs",
        "secrets_meta",
        "audit_log",
        "plan_approvals",
        "session_import_origins",
    ] {
        assert!(table_exists(db.conn(), table), "missing {table}");
    }
    let thinking_column: (String, String) = db
        .conn()
        .query_row(
            "SELECT name, dflt_value
                 FROM pragma_table_info('sessions')
                 WHERE name = 'thinking_level'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(thinking_column, ("thinking_level".into(), "'off'".into()));

    let index_count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name IN (
                   'idx_plan_approvals_session',
                   'idx_plan_approvals_pending',
                   'idx_plan_approvals_one_pending_session',
                   'idx_plan_approvals_execution_queue',
                   'idx_plan_approvals_execution_id'
                 )",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index_count, 5);
    let running_turn_index: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name = 'idx_turns_one_running_session'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(running_turn_index, 1);

    let scheduled_mode_columns: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*)
                 FROM pragma_table_info('scheduled_tasks')
                 WHERE name = 'mode'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(scheduled_mode_columns, 0);

    // v7: transcript payloads live in per-session files, not columns.
    for (table, column) in [
        ("messages", "content_json"),
        ("messages", "meta_json"),
        ("message_revisions", "messages_json"),
    ] {
        let n: i64 = db
            .conn()
            .query_row(
                &format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1"),
                params![column],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "{table}.{column} must not exist in v7");
    }
}

#[test]
fn migrates_v13_plugin_session_schema() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, created_at, updated_at)
                     VALUES ('existing-core', 1, 1)",
                [],
            )
            .unwrap();
        db.conn()
            .execute_batch(
                "DROP TABLE session_import_origins;
                     DROP INDEX idx_sessions_deleted;
                     ALTER TABLE sessions DROP COLUMN deleted_at;",
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 13).unwrap();
    }

    let db = Database::open(&path).unwrap();
    assert_eq!(schema_version(db.conn()), SCHEMA_VERSION);
    assert!(table_exists(db.conn(), "session_import_origins"));
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('sessions')
                     WHERE name = 'deleted_at'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1
    );
    assert_eq!(
        db.conn()
            .query_row(
                "SELECT deleted_at FROM sessions WHERE id = 'existing-core'",
                [],
                |row| row.get::<_, Option<i64>>(0),
            )
            .unwrap(),
        None
    );
    assert_readable_migration_backup(&path, 13);
}

#[test]
fn archives_pre_v7_database_and_starts_fresh() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY);
                 INSERT INTO sessions (id) VALUES ('legacy');",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 6).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let sessions: i64 = db
        .conn()
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(sessions, 0, "fresh database starts empty");

    let bak = dir.path().join("pi.sqlite.v6.bak");
    assert!(bak.exists(), "legacy file is archived for manual recovery");
    let old = Connection::open(&bak).unwrap();
    let preserved: i64 = old
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(preserved, 1, "archive keeps the legacy data");

    // Reopening the fresh v7 file is a plain open, not another reset.
    drop(db);
    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    assert!(table_exists(db.conn(), "messages"));
}

#[test]
fn kv_roundtrip_and_delete() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.kv_set("plugin:demo", "cfg", &serde_json::json!({ "on": true }))
        .unwrap();
    assert_eq!(
        db.kv_get("plugin:demo", "cfg").unwrap().unwrap(),
        serde_json::json!({ "on": true })
    );
    db.kv_delete("plugin:demo", "cfg").unwrap();
    assert!(db.kv_get("plugin:demo", "cfg").unwrap().is_none());
}

#[test]
fn migrates_v7_chat_modes_settings_and_scheduled_values_to_plan() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, mode, created_at, updated_at)
                     VALUES ('legacy-session', 'chat', 1, 1)",
                [],
            )
            .unwrap();
        db.kv_set(
            "app",
            "app",
            &serde_json::json!({
                "defaultMode": "chat",
                "theme": "dark",
                "planApprovalPermissionMode": "auto",
                "notification": { "mode": "silent" },
                "plugin": { "mode": "plugin", "defaultMode": "extension" }
            }),
        )
        .unwrap();
        db.conn()
                .execute(
                    "INSERT INTO scheduled_tasks
                        (id, title, prompt, config_json, created_at, updated_at)
                     VALUES (
                         'task-1', 'legacy', 'run',
                         '{\"mode\":\"chat\",\"notification\":{\"mode\":\"silent\"},\"plugin\":{\"defaultMode\":\"extension\",\"mode\":\"plugin\"}}',
                         1, 1
                     )",
                    [],
                )
                .unwrap();
        db.kv_set(
            "plugin:test",
            "config",
            &serde_json::json!({
                "mode": "chat",
                "defaultMode": "chat",
                "nested": { "operatingMode": "chat" }
            }),
        )
        .unwrap();
        // Simulate a real v7 file: the approval table did not exist until
        // the migration itself creates the canonical table and indexes.
        db.conn()
            .execute_batch("DROP TABLE plan_approvals;")
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 7).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let mode: String = db
        .conn()
        .query_row(
            "SELECT mode FROM sessions WHERE id = 'legacy-session'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mode, "plan");
    assert_eq!(
        db.get_setting("app").unwrap().unwrap()["defaultMode"],
        serde_json::json!("plan")
    );
    let settings = db.get_setting("app").unwrap().unwrap();
    assert_eq!(settings["theme"], serde_json::json!("dark"));
    assert_eq!(settings["notification"]["mode"], "silent");
    assert_eq!(
        settings["plugin"],
        serde_json::json!({ "mode": "plugin", "defaultMode": "extension" })
    );
    assert!(settings
        .get(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE)
        .is_none());
    let raw_settings = db.kv_get("app", "app").unwrap().unwrap();
    assert!(raw_settings
        .get(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE)
        .is_none());
    let config: String = db
        .conn()
        .query_row(
            "SELECT config_json FROM scheduled_tasks WHERE id = 'task-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&config).unwrap()["mode"],
        "plan"
    );
    let config_value = serde_json::from_str::<Value>(&config).unwrap();
    assert_eq!(config_value["notification"]["mode"], "silent");
    assert_eq!(
        config_value["plugin"],
        serde_json::json!({ "defaultMode": "extension", "mode": "plugin" })
    );
    assert_eq!(
        db.kv_get("plugin:test", "config").unwrap().unwrap(),
        serde_json::json!({
            "mode": "chat",
            "defaultMode": "chat",
            "nested": { "operatingMode": "chat" }
        })
    );
    assert!(table_exists(db.conn(), "plan_approvals"));
    let index_count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name IN (
                   'idx_plan_approvals_session',
                   'idx_plan_approvals_pending',
                   'idx_plan_approvals_one_pending_session',
                   'idx_plan_approvals_execution_queue',
                   'idx_plan_approvals_execution_id'
                 )",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index_count, 5);
    drop(db);
    assert_readable_migration_backup(&path, 8);
}

#[test]
fn migrates_v8_approvals_without_expiring_new_work() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, mode, created_at, updated_at)
                     VALUES ('v8-session', 'plan', 1, 1)",
                [],
            )
            .unwrap();
        db.conn()
            .execute_batch("DROP TABLE plan_approvals;")
            .unwrap();
        db.kv_set(
            "app",
            "app",
            &serde_json::json!({
                "theme": "light",
                "planApprovalPermissionMode": "accept-edits"
            }),
        )
        .unwrap();
        db.conn()
            .execute_batch(
                "CREATE TABLE plan_approvals (
                       request_id TEXT PRIMARY KEY,
                       session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                       turn_id TEXT NOT NULL,
                       tool_call_id TEXT NOT NULL UNIQUE,
                       plan_json TEXT NOT NULL,
                       status TEXT NOT NULL CHECK (status IN (
                         'pending', 'approved', 'changes_requested', 'rejected',
                         'expired', 'interrupted'
                       )),
                       action TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
                       target_permission_mode TEXT CHECK (
                         target_permission_mode IN ('ask', 'accept-edits', 'auto')
                       ),
                       feedback TEXT,
                       created_at INTEGER NOT NULL,
                       expires_at INTEGER NOT NULL,
                       resolved_at INTEGER,
                       error_code TEXT
                     );
                     INSERT INTO plan_approvals (
                       request_id, session_id, turn_id, tool_call_id, plan_json,
                       status, created_at, expires_at
                     ) VALUES
                       ('terminal-v8', 'v8-session', 'turn-terminal', 'call-terminal',
                        'terminal plan', 'approved', 10, 20),
                       ('pending-v8', 'v8-session', 'turn-pending', 'call-pending',
                        'pending plan', 'pending', 11, 21);",
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let terminal: (String, Option<String>, i64) = db
        .conn()
        .query_row(
            "SELECT status, error_code, version FROM plan_approvals
                 WHERE request_id = 'terminal-v8'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(terminal, ("approved".into(), None, 1));
    let pending: (String, Option<String>, Option<String>, i64) = db
        .conn()
        .query_row(
            "SELECT status, error_code, artifact_relative_path, version
                 FROM plan_approvals WHERE request_id = 'pending-v8'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        pending,
        (
            "interrupted".into(),
            Some("PLAN_APPROVAL_INTERRUPTED".into()),
            None,
            2
        )
    );
    let settings = db.get_setting("app").unwrap().unwrap();
    assert_eq!(settings["theme"], serde_json::json!("light"));
    assert!(settings
        .get(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE)
        .is_none());
    let raw_settings = db.kv_get("app", "app").unwrap().unwrap();
    assert!(raw_settings
        .get(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE)
        .is_none());
    drop(db);
    assert_readable_migration_backup(&path, 8);
}

#[test]
fn v8_migration_rejects_malformed_app_settings_and_preserves_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, mode, created_at, updated_at)
                     VALUES ('malformed-app-session', 'agent', 1, 1)",
                [],
            )
            .unwrap();
        insert_raw_app_settings(&db, "{not-json");
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let error = fail_v8_migration(&path);
    assert!(error.contains("app settings JSON is malformed"), "{error}");
    let source = Connection::open(&path).unwrap();
    let mode: String = source
        .query_row(
            "SELECT mode FROM sessions WHERE id = 'malformed-app-session'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mode, "agent");
    drop(source);
}

#[test]
fn v8_migration_rejects_malformed_scheduled_config_and_preserves_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO scheduled_tasks
                        (id, title, prompt, config_json, created_at, updated_at)
                     VALUES ('malformed-config-task', 'broken', 'run', '{not-json', 1, 1)",
                [],
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let error = fail_v8_migration(&path);
    assert!(
        error.contains("scheduled task 'malformed-config-task' config_json is malformed"),
        "{error}"
    );
    let source = Connection::open(&path).unwrap();
    let config: String = source
        .query_row(
            "SELECT config_json FROM scheduled_tasks
                 WHERE id = 'malformed-config-task'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(config, "{not-json");
    drop(source);
}

#[test]
fn v8_migration_rejects_invalid_session_mode_and_preserves_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, mode, created_at, updated_at)
                     VALUES ('invalid-mode-session', 'invalid', 1, 1)",
                [],
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let error = fail_v8_migration(&path);
    assert!(
        error.contains("session 'invalid-mode-session' has invalid mode 'invalid'"),
        "{error}"
    );
    let source = Connection::open(&path).unwrap();
    let mode: String = source
        .query_row(
            "SELECT mode FROM sessions WHERE id = 'invalid-mode-session'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(mode, "invalid");
    drop(source);
}

#[test]
fn v8_migration_rejects_invalid_shell_and_preserves_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let invalid_shell = if cfg!(windows) {
        crate::tools::shell::BASH_ID
    } else {
        crate::tools::shell::WINDOWS_POWERSHELL_ID
    };
    {
        let db = Database::open(&path).unwrap();
        insert_raw_app_settings(
            &db,
            &serde_json::json!({
                "defaultCommandShell": invalid_shell,
                "theme": "dark"
            })
            .to_string(),
        );
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let error = fail_v8_migration(&path);
    assert!(
        error.contains("app settings defaultCommandShell")
            && error.contains("unavailable on this platform"),
        "{error}"
    );
    let source = Connection::open(&path).unwrap();
    let raw: String = source
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&raw).unwrap()["defaultCommandShell"],
        invalid_shell
    );
    drop(source);
}

#[test]
fn v8_migration_rejects_unknown_shell_and_preserves_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let unknown_shell = "not-a-real-command-shell";
    {
        let db = Database::open(&path).unwrap();
        insert_raw_app_settings(
            &db,
            &serde_json::json!({
                "defaultCommandShell": unknown_shell,
                "theme": "dark"
            })
            .to_string(),
        );
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 8).unwrap();
    }

    let error = fail_v8_migration(&path);
    assert!(
        error.contains("app settings defaultCommandShell has unknown shell ID")
            && error.contains(unknown_shell),
        "{error}"
    );
    let source = Connection::open(&path).unwrap();
    let raw: String = source
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&raw).unwrap()["defaultCommandShell"],
        unknown_shell
    );
    drop(source);
}

#[test]
fn migration_accepts_current_platform_shell_when_catalog_marks_it_unavailable() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE kv (
                ns TEXT NOT NULL,
                key TEXT NOT NULL,
                value_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (ns, key)
            ) WITHOUT ROWID;",
    )
    .unwrap();
    let shell_id = crate::tools::shell::default_shell_id();
    conn.execute(
        "INSERT INTO kv (ns, key, value_json, updated_at)
             VALUES ('app', 'app', ?1, 1)",
        params![serde_json::json!({
            "defaultCommandShell": shell_id,
            "defaultMode": "chat"
        })
        .to_string()],
    )
    .unwrap();
    let catalog = crate::tools::shell::catalog_for_platform(
        crate::tools::shell::current_platform(),
        Some(shell_id),
        |_| false,
    );
    assert!(catalog
        .choices
        .iter()
        .any(|choice| { choice.id == shell_id && !choice.available }));

    let tx = conn.unchecked_transaction().unwrap();
    migrate_app_settings(&tx, &catalog).unwrap();
    tx.commit().unwrap();

    let raw: String = conn
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let settings = serde_json::from_str::<Value>(&raw).unwrap();
    assert_eq!(settings["defaultCommandShell"], shell_id);
    assert_eq!(settings["defaultMode"], "plan");
}

#[test]
fn boot_interrupts_pending_and_queued_plan_work_without_replaying_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, mode, permission_mode, created_at, updated_at)
                     VALUES ('execution-session', 'agent', 'auto', 1, 1)",
                [],
            )
            .unwrap();
        db.conn()
                .execute(
                    "INSERT INTO plan_approvals (
                       request_id, session_id, turn_id, tool_call_id, plan_json,
                       title, question, status, created_at, updated_at,
                       artifact_relative_path, artifact_sha256, artifact_size_bytes,
                       version, execution_id, execution_state, target_permission_mode
                     ) VALUES
                       ('running-proposal', 'execution-session', 'turn-1', 'call-1',
                        'running', 'Running', '?', 'approved', 1, 1,
                        '.pi/plan/running.md', 'hash', 7, 1, 'running-execution', 'running', 'auto'),
                       ('queued-proposal', 'execution-session', 'turn-2', 'call-2',
                        'queued', 'Queued', '?', 'approved', 2, 2,
                        '.pi/plan/queued.md', 'hash', 6, 1, 'queued-execution', 'queued', 'auto'),
                       ('pending-proposal', 'execution-session', 'turn-3', 'call-3',
                        'pending', 'Pending', '?', 'pending', 3, 3,
                        '.pi/plan/pending.md', 'hash', 7, 1, NULL, NULL, 'auto')",
                    [],
                )
                .unwrap();
    }
    let db = Database::open(&path).unwrap();
    let running: (String, Option<String>) = db
        .conn()
        .query_row(
            "SELECT execution_state, error_code FROM plan_approvals
                 WHERE execution_id = 'running-execution'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        running,
        (
            "interrupted".into(),
            Some("PLAN_EXECUTION_INTERRUPTED".into())
        )
    );
    let queued: String = db
        .conn()
        .query_row(
            "SELECT execution_state FROM plan_approvals
                 WHERE execution_id = 'queued-execution'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(queued, "interrupted");
    let pending: (String, Option<String>) = db
        .conn()
        .query_row(
            "SELECT status, error_code FROM plan_approvals
                 WHERE request_id = 'pending-proposal'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        pending,
        (
            "interrupted".into(),
            Some("PLAN_APPROVAL_INTERRUPTED".into())
        )
    );
    let execution_audits: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM audit_log
                 WHERE kind = 'plan_execution_interrupted'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(execution_audits, 2);
    let approval_audits: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM audit_log
                 WHERE kind = 'plan_approval_interrupted'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(approval_audits, 1);
    let session_config: (String, String) = db
        .conn()
        .query_row(
            "SELECT mode, permission_mode FROM sessions
                 WHERE id = 'execution-session'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(session_config, ("agent".into(), "auto".into()));
}

#[test]
fn migrates_v9_running_turns_before_creating_single_turn_index() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch("DROP INDEX idx_turns_one_running_session;")
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO sessions (id, created_at, updated_at)
                     VALUES ('migration-session', 1, 1)",
                [],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO turns (id, session_id, started_at)
                     VALUES ('old-turn-1', 'migration-session', 1),
                            ('old-turn-2', 'migration-session', 2)",
                [],
            )
            .unwrap();
        db.conn()
            .execute(
                "INSERT INTO scheduled_tasks
                        (id, title, prompt, config_json, created_at, updated_at)
                     VALUES ('migration-task', 'legacy', 'run', '{\"mode\":\"chat\"}', 1, 1)",
                [],
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 9).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let states: Vec<(String, Option<String>, Option<i64>)> = {
        let mut stmt = db
            .conn()
            .prepare(
                "SELECT status, error_code, ended_at FROM turns
                     WHERE session_id = 'migration-session' ORDER BY id",
            )
            .unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    };
    assert_eq!(states.len(), 2);
    for (status, error_code, ended_at) in states {
        assert_eq!(status, "aborted");
        assert_eq!(error_code.as_deref(), Some("TURN_ABORTED"));
        assert!(ended_at.is_some());
    }
    let index_exists: bool = db
        .conn()
        .query_row(
            "SELECT EXISTS(
                   SELECT 1 FROM sqlite_master
                   WHERE type = 'index' AND name = 'idx_turns_one_running_session'
                 )",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(index_exists);
    let config: String = db
        .conn()
        .query_row(
            "SELECT config_json FROM scheduled_tasks WHERE id = 'migration-task'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&config).unwrap()["mode"],
        "plan"
    );
    drop(db);
    assert_readable_migration_backup(&path, 9);
}

#[test]
fn migrates_v10_approvals_by_labelling_them_plan_contracts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "ALTER TABLE plan_approvals DROP COLUMN kind;
                     INSERT INTO sessions (id, mode, created_at, updated_at)
                     VALUES ('legacy-session', 'plan', 1, 1);
                     INSERT INTO plan_approvals
                        (request_id, session_id, turn_id, tool_call_id, plan_json,
                         status, created_at, updated_at)
                     VALUES ('legacy-approval', 'legacy-session', 'legacy-turn',
                             'legacy-call', '# Plan', 'approved', 1, 1);",
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 10).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    let kind: String = db
        .conn()
        .query_row(
            "SELECT kind FROM plan_approvals WHERE request_id = 'legacy-approval'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kind, "plan");
    // The new column still refuses anything outside the two contracts.
    assert!(db
        .conn()
        .execute(
            "UPDATE plan_approvals SET kind = 'sprint' WHERE request_id = 'legacy-approval'",
            [],
        )
        .is_err());
    db.conn()
        .execute(
            "UPDATE plan_approvals SET kind = 'goal' WHERE request_id = 'legacy-approval'",
            [],
        )
        .unwrap();
    drop(db);
    assert_readable_migration_backup(&path, 10);
}

#[test]
fn migrates_v12_by_dropping_a2a_tables() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "CREATE TABLE a2a_tasks (id TEXT PRIMARY KEY);
                     CREATE TABLE a2a_messages (id TEXT PRIMARY KEY);
                     CREATE TABLE a2a_artifacts (id TEXT PRIMARY KEY);
                     CREATE TABLE a2a_push_configs (id TEXT PRIMARY KEY);",
            )
            .unwrap();
        db.conn().execute_batch("DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins;").unwrap();
        db.conn().pragma_update(None, "user_version", 12).unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, SCHEMA_VERSION);
    for table in [
        "a2a_tasks",
        "a2a_messages",
        "a2a_artifacts",
        "a2a_push_configs",
    ] {
        assert!(!table_exists(db.conn(), table), "leftover {table}");
    }
    drop(db);
    assert_readable_migration_backup(&path, 12);
}

#[test]
fn goal_is_a_valid_persisted_session_mode() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn()
        .execute(
            "INSERT INTO sessions (id, mode, created_at, updated_at)
                 VALUES ('goal-session', 'goal', 1, 1)",
            [],
        )
        .unwrap();
    let tx = db.conn().unchecked_transaction().unwrap();
    validate_session_modes(&tx).unwrap();
    let mut settings = serde_json::json!({ "defaultMode": "goal" });
    migrate_and_validate_top_level_mode(&mut settings, "defaultMode", "app settings").unwrap();
    assert_eq!(settings["defaultMode"], "goal");
    let mut invalid = serde_json::json!({ "defaultMode": "sprint" });
    assert!(
        migrate_and_validate_top_level_mode(&mut invalid, "defaultMode", "app settings").is_err()
    );
}

#[test]
fn project_group_roundtrips_roots_and_shared_context() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("app");
    let second = dir.path().join("docs");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();

    let group = db
        .create_project_group(
            "Acme workspace",
            &[
                first.to_string_lossy().into(),
                second.to_string_lossy().into(),
            ],
        )
        .unwrap();
    assert!(!group.legacy);
    assert_eq!(group.name, "Acme workspace");
    let canonical_first = crate::db::canonical_project_path(&first.to_string_lossy()).unwrap();
    assert_eq!(group.primary_path, canonical_first);
    assert_eq!(group.roots.len(), 2);
    assert_eq!(db.list_project_groups().unwrap().len(), 1);

    let memory = db
        .set_project_group_memory(
            &group.id,
            &serde_json::json!([{
                "id": "stack",
                "title": "Stack",
                "content": "Use Rust for services."
            }]),
        )
        .unwrap();
    assert_eq!(memory.content, "## Stack\n\nUse Rust for services.");
    assert_eq!(
        db.set_project_group_instructions(&group.id, "Keep changes backwards compatible.")
            .unwrap(),
        "Keep changes backwards compatible."
    );
    let context = db
        .project_group_context_for_path(&second.to_string_lossy())
        .unwrap()
        .unwrap();
    assert_eq!(context.group_id, group.id);
    assert_eq!(context.instructions, "Keep changes backwards compatible.");
    assert_eq!(context.memory.content, "## Stack\n\nUse Rust for services.");

    let renamed = db
        .rename_project_group(&group.id, "Renamed workspace")
        .unwrap();
    assert_eq!(renamed.name, "Renamed workspace");
    assert!(db
        .create_project_group("Duplicate", &[first.to_string_lossy().into()])
        .is_err());
}

#[test]
fn project_group_update_adjusts_roots_without_orphaning_chats() {
    let dir = tempfile::tempdir().unwrap();
    let primary = dir.path().join("primary");
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    std::fs::create_dir_all(&primary).unwrap();
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let group = db
        .create_project_group(
            "Editable",
            &[
                primary.to_string_lossy().into(),
                first.to_string_lossy().into(),
            ],
        )
        .unwrap();

    let updated = db
        .update_project_group(
            &group.id,
            "Adjusted",
            &[
                primary.to_string_lossy().into(),
                second.to_string_lossy().into(),
            ],
        )
        .unwrap();
    assert_eq!(updated.name, "Adjusted");
    assert_eq!(updated.roots.len(), 2);
    assert_eq!(updated.roots[0].path, group.primary_path);
    assert_eq!(
        updated.roots[1].path,
        crate::db::canonical_project_path(&second.to_string_lossy()).unwrap()
    );
    assert_eq!(updated.detached_paths.len(), 1);
    assert_eq!(db.list_project_groups().unwrap().len(), 1);

    let session = crate::sessions::create_session(
        &db,
        Some("Existing chat".into()),
        Some("agent".into()),
        None,
        None,
        Some(second.to_string_lossy().into_owned()),
    )
    .unwrap();
    assert!(db
        .update_project_group(
            &updated.id,
            "Adjusted again",
            &[second.to_string_lossy().into()],
        )
        .unwrap_err()
        .to_string()
        .contains("primary folder"));
    let canonical_second = crate::db::canonical_project_path(&second.to_string_lossy()).unwrap();
    assert_eq!(
        session.project_path.as_deref(),
        Some(canonical_second.as_str())
    );

    assert!(db
        .update_project_group(
            &updated.id,
            "Adjusted again",
            &[primary.to_string_lossy().into()],
        )
        .unwrap_err()
        .to_string()
        .contains("still has chats"));
}

#[test]
fn editing_a_legacy_project_with_an_extra_folder_upgrades_it_to_a_group() {
    let dir = tempfile::tempdir().unwrap();
    let primary = dir.path().join("primary");
    let extra = dir.path().join("extra");
    std::fs::create_dir_all(&primary).unwrap();
    std::fs::create_dir_all(&extra).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.ensure_project(&primary.to_string_lossy(), false)
        .unwrap();
    db.set_project_memory(&primary.to_string_lossy(), "Remember this.")
        .unwrap();
    let legacy = db.list_project_groups().unwrap().pop().unwrap();
    db.set_project_memory(&extra.to_string_lossy(), "Remember the extra root too.")
        .unwrap();
    assert!(legacy.legacy);

    let upgraded = db
        .update_project_group(
            &legacy.id,
            "Upgraded",
            &[
                primary.to_string_lossy().into(),
                extra.to_string_lossy().into(),
            ],
        )
        .unwrap();
    assert!(!upgraded.legacy);
    let memory = db.get_project_group_memory(&upgraded.id).unwrap();
    assert!(memory.content.contains("Remember this."));
    assert!(memory.content.contains("Remember the extra root too."));
    assert_eq!(db.list_project_groups().unwrap().len(), 1);
}

#[test]
fn old_path_projects_are_legacy_single_root_groups() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("legacy");
    std::fs::create_dir_all(&root).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.ensure_project(&root.to_string_lossy(), false).unwrap();

    let groups = db.list_project_groups().unwrap();
    assert_eq!(groups.len(), 1);
    assert!(groups[0].legacy);
    assert_eq!(groups[0].roots.len(), 1);
    assert!(db
        .project_group_context_for_path(&root.to_string_lossy())
        .unwrap()
        .is_none());
}

#[test]
fn ensure_project_upserts_by_path() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let a = db.ensure_project("/tmp/demo", true).unwrap();
    let b = db.ensure_project("/tmp/demo/", false).unwrap();
    assert_eq!(a, b);
    assert_eq!(db.project_path(a).unwrap().as_deref(), Some("/tmp/demo"));
    let projects = db.list_projects().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0].path, "/tmp/demo");
    assert_eq!(projects[0].name, "demo");

    let windows = db.ensure_project("C:\\work\\project\\", false).unwrap();
    assert_eq!(
        db.project_path(windows).unwrap().as_deref(),
        Some("C:/work/project")
    );
}

#[test]
fn list_projects_propagates_row_decode_errors() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn()
        .execute(
            "INSERT INTO projects
                    (path, name, pinned, created_at, last_opened_at)
                 VALUES ('/tmp/broken', 'broken', 'not-a-number', 1, 1)",
            [],
        )
        .unwrap();

    assert!(db.list_projects().is_err());
}

#[cfg(unix)]
#[test]
fn ensure_project_dedupes_symlinked_spellings() {
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real-project");
    std::fs::create_dir_all(&real).unwrap();
    let link = dir.path().join("link-project");
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let a = db.ensure_project(&real.to_string_lossy(), true).unwrap();
    let b = db.ensure_project(&link.to_string_lossy(), true).unwrap();
    assert_eq!(a, b, "symlinked path spellings must share one project row");
    assert_eq!(db.list_projects().unwrap().len(), 1);
}

#[test]
fn normalize_project_path_strips_extended_length_prefix() {
    // Forward-slash variant stored by older DB versions on Windows
    assert_eq!(
        normalize_project_path("//?/C:/Users/mi/project"),
        Some("C:/Users/mi/project".to_string()),
    );
    assert_eq!(
        normalize_project_path("//?/D:/work/app"),
        Some("D:/work/app".to_string()),
    );
    // Backslash variant coming directly from canonicalize on Windows
    assert_eq!(
        normalize_project_path(r"\\?\C:\Users\mi\project"),
        Some("C:/Users/mi/project".to_string()),
    );
    // Non-drive UNC paths should NOT be stripped
    assert_eq!(
        normalize_project_path("//?/UNC/server/share"),
        Some("//?/UNC/server/share".to_string()),
    );
    // Normal paths remain unchanged
    assert_eq!(
        normalize_project_path("C:/Users/mi/project"),
        Some("C:/Users/mi/project".to_string()),
    );
    assert_eq!(
        normalize_project_path("/home/user/project"),
        Some("/home/user/project".to_string()),
    );
}

/// The v16 → v17 step runs after the v15 → v16 step in the same launch, so a
/// file one version behind must land on the current version with both changes
/// applied rather than stopping at the version the first step stamps.
#[test]
fn a_v16_file_gains_the_provider_owner_column() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let provider_id;
    {
        let db = Database::open(&path).unwrap();
        provider_id = db
            .conn()
            .query_row(
                "INSERT INTO providers (id, name, created_at, updated_at)
                 VALUES ('p-user', 'Mine', 1, 1) RETURNING id",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        // Back to a file that predates the ownership column. SQLite will not
        // drop a column an index still references, so the index goes first.
        db.conn()
            .execute_batch(
                "DROP INDEX idx_providers_owner;
                 ALTER TABLE providers DROP COLUMN owner_plugin_id;
                 DROP TRIGGER IF EXISTS memory_candidate_origin; DROP TRIGGER IF EXISTS memory_record_origin; DROP TRIGGER IF EXISTS memory_confirmation_origin; DROP TRIGGER IF EXISTS memory_origin_before_session_delete; DROP TABLE IF EXISTS memory_origins; PRAGMA user_version=16;",
            )
            .unwrap();
    }
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    assert!(migration_backup_path(&path, 16).exists());
    // The existing row survives and stays user-owned.
    let owner: Option<String> = db
        .conn()
        .query_row(
            "SELECT owner_plugin_id FROM providers WHERE id = ?1",
            params![provider_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(owner.is_none());
}

#[test]
fn active_memory_is_scoped_searchable_revisioned_and_soft_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let other = dir.path().join("other");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let project_key = project.to_str().unwrap();
    let other_key = other.to_str().unwrap();

    let global = db
        .memory_save(
            None,
            "global",
            "",
            "API policy",
            "Use stable public APIs",
            "decision",
            "agent",
            Some(0.9),
            false,
        )
        .unwrap();
    let local = db
        .memory_save(
            None,
            "project",
            project_key,
            "Release procedure",
            "Run cargo test before release",
            "procedure",
            "agent",
            None,
            false,
        )
        .unwrap();
    db.memory_save(
        None,
        "project",
        other_key,
        "Other project",
        "Unrelated context",
        "fact",
        "agent",
        None,
        false,
    )
    .unwrap();

    let results = db
        .memory_search("release cargo", "project", project_key, true, 10)
        .unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].memory.id, local.id);
    assert!(db
        .memory_search("API policy", "project", project_key, true, 10)
        .unwrap()
        .iter()
        .any(|result| result.memory.id == global.id));

    let updated = db
        .memory_update(
            &local.id,
            None,
            Some("Release checklist"),
            None,
            None,
            None,
            Some(true),
        )
        .unwrap();
    assert_eq!(updated.revision, 2);
    assert!(db
        .memory_update(
            &local.id,
            Some(1),
            Some("Stale write"),
            None,
            None,
            None,
            None,
        )
        .is_err());
    assert!(updated.pinned);

    assert!(db.memory_forget(&local.id).unwrap());
    assert!(db.memory_get(&local.id, false).unwrap().is_none());
    let deleted = db.memory_get(&local.id, true).unwrap().unwrap();
    assert!(deleted.deleted_at.is_some());
    assert_eq!(deleted.revision, 3);
    assert!(db
        .memory_list("project", project_key, false, 10)
        .unwrap()
        .is_empty());
}

#[test]
fn project_memory_markdown_is_sqlite_projection_and_excludes_deleted_records() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let key = project.to_str().unwrap();
    let record = db
        .memory_save(
            None,
            "project",
            key,
            "Important decision",
            "Keep the durable decision in SQLite",
            "decision",
            "compaction-refiner",
            Some(0.95),
            false,
        )
        .unwrap();
    db.memory_sync_project_markdown(key).unwrap();
    let projection = std::fs::read_to_string(project.join("MEMORY.md")).unwrap();
    assert!(projection.contains("Important decision"));
    assert!(projection.contains("Keep the durable decision in SQLite"));
    assert!(!projection.contains(&record.id));
    assert!(!projection.contains("compaction-refiner"));

    db.memory_forget(&record.id).unwrap();
    db.memory_sync_project_markdown(key).unwrap();
    let projection = std::fs::read_to_string(project.join("MEMORY.md")).unwrap();
    assert!(!projection.contains("Important decision"));
    assert!(projection.contains("No durable project memory"));
}

#[test]
fn memory_restore_is_scoped_audited_and_reversible() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let project_key = project.to_str().unwrap();
    db.conn()
        .execute(
            "INSERT INTO sessions (id, created_at, updated_at) VALUES ('session-a', 1, 1)",
            [],
        )
        .unwrap();
    assert!(!db.active_memory_allowed("session-a").unwrap());
    assert!(db
        .execute_memory_tool(
            "memory_search",
            &serde_json::json!({"query": "release"}),
            "session-a",
            Some(project_key)
        )
        .is_err());
    db.set_setting(
        "activeMemory",
        &serde_json::json!({"enabled": true, "sessionIds": ["session-a"]}),
    )
    .unwrap();
    assert!(db.active_memory_allowed("session-a").unwrap());
    assert!(!db.active_memory_allowed("another-session").unwrap());
    let record = db
        .memory_save(
            None,
            "project",
            project_key,
            "Release gate",
            "Run the full test suite before publishing",
            "procedure",
            "agent",
            Some(0.8),
            false,
        )
        .unwrap();

    let fetched = db
        .execute_memory_tool(
            "memory_get",
            &serde_json::json!({ "id": record.id, "scope": "project" }),
            "session-a",
            Some(project_key),
        )
        .unwrap();
    assert_eq!(fetched["id"], record.id);
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &serde_json::json!({ "id": record.id, "scope": "global" }),
            "session-a",
            Some(project_key),
        )
        .is_err());

    assert!(db
        .execute_memory_tool(
            "memory_forget",
            &serde_json::json!({ "id": record.id, "scope": "global" }),
            "session-a",
            Some(project_key),
        )
        .is_err());
    db.execute_memory_tool(
        "memory_forget",
        &serde_json::json!({ "id": record.id, "scope": "project" }),
        "session-a",
        Some(project_key),
    )
    .unwrap();
    assert!(db.memory_get(&record.id, false).unwrap().is_none());

    let restored = db
        .execute_memory_tool(
            "memory_restore",
            &serde_json::json!({ "id": record.id, "scope": "project" }),
            "session-a",
            Some(project_key),
        )
        .unwrap();
    assert!(!restored.as_object().unwrap().contains_key("deletedAt"));
    assert!(db.memory_get(&record.id, false).unwrap().is_some());

    let audit_count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM audit_log WHERE kind IN ('memory_forgotten', 'memory_restored')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(audit_count, 2);
    db.set_setting(
        "activeMemory",
        &serde_json::json!({"enabled": false, "sessionIds": ["session-a"]}),
    )
    .unwrap();
    assert!(db
        .execute_memory_tool(
            "memory_get",
            &serde_json::json!({"id": record.id}),
            "session-a",
            Some(project_key)
        )
        .is_err());
    assert!(db.memory_get(&record.id, false).unwrap().is_some());
}

#[test]
fn memory_rejects_sensitive_content_and_invalid_scopes() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let key = project.to_str().unwrap();

    let error = db
        .memory_save(
            None,
            "project",
            key,
            "Token",
            "authorization: Bearer abc",
            "fact",
            "agent",
            None,
            false,
        )
        .unwrap_err();
    assert!(error.to_string().contains("secret"));
    assert!(db.memory_list("workspace", key, false, 10).is_err());
}

#[test]
fn memory_recall_is_ranked_and_does_not_cross_projects() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("first");
    let second = dir.path().join("second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let first_key = first.to_str().unwrap();
    let second_key = second.to_str().unwrap();
    let project = db
        .memory_save(
            None,
            "project",
            first_key,
            "Local release",
            "Release uses cargo test",
            "procedure",
            "agent",
            Some(0.95),
            true,
        )
        .unwrap();
    db.memory_save(
        None,
        "project",
        second_key,
        "Other release",
        "Other project secret context",
        "fact",
        "agent",
        Some(1.0),
        true,
    )
    .unwrap();
    db.memory_save(
        None,
        "global",
        "",
        "Global release",
        "Release policy is documented",
        "decision",
        "user",
        Some(0.6),
        false,
    )
    .unwrap();
    let recalled = db
        .memory_recall("release", "session-a", Some(first_key), 10)
        .unwrap();
    assert!(recalled.iter().any(|item| item.memory.id == project.id));
    assert!(recalled
        .iter()
        .all(|item| item.memory.scope_key != second_key));
    assert!(recalled.iter().any(|item| item.source_scope == "global"));
    assert!(recalled.iter().all(|item| !item.sort_reason.is_empty()));
}

#[test]
fn remote_project_binding_survives_existing_database_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("remote.sqlite");
    let local = dir.path().join("local");
    std::fs::create_dir(&local).unwrap();
    let identity;
    let local_id;
    {
        let db = Database::open(&file).unwrap();
        let local_group = db
            .create_project_group("Local", &[local.to_string_lossy().into_owned()])
            .unwrap();
        let old_record = db
            .kv_get("projectGroups", &local_group.id)
            .unwrap()
            .unwrap();
        assert!(old_record.get("remote").is_none());
        local_id = db.ensure_project(local.to_str().unwrap(), true).unwrap();
        db.kv_set("app", "keep", &serde_json::json!({"value": 42}))
            .unwrap();
        drop(db);
    }
    {
        let db = Database::open(&file).unwrap();
        let local_group = db.list_project_groups().unwrap().pop().unwrap();
        assert_eq!(local_group.name, "Local");
        assert!(local_group.remote.is_none());
        let group = db
            .create_remote_project_group("Remote", "host-a", "/Work/CaseSensitive")
            .unwrap();
        identity = group.primary_path.clone();
        assert!(identity.starts_with("remote-project:"));
        assert!(uuid::Uuid::parse_str(identity.trim_start_matches("remote-project:")).is_ok());
        assert_ne!(identity, "/Work/CaseSensitive");
        assert_eq!(group.roots[0].path, identity);
        assert!(db.get_project(local_id).unwrap().is_some());
        assert!(db
            .create_remote_project_group("Invalid", "", "/tmp")
            .is_err());
        assert!(db
            .create_remote_project_group("Invalid", "host-a", "relative")
            .is_err());
        assert!(db
            .create_project_group("Local", std::slice::from_ref(&identity))
            .is_err());
        let renamed = db
            .update_project_group(&group.id, "Renamed", std::slice::from_ref(&identity))
            .unwrap();
        assert_eq!(renamed.name, "Renamed");
        assert_eq!(renamed.remote.as_ref().unwrap().path, "/Work/CaseSensitive");
        assert!(db.update_project_group(&group.id, "Invalid", &[]).is_err());
        assert!(db
            .update_project_group(&group.id, "Invalid", &[local.to_str().unwrap().to_string()])
            .is_err());
        assert!(db
            .update_project_group(
                &local_group.id,
                "Invalid",
                &[local_group.primary_path, identity.clone()]
            )
            .is_err());
        assert!(db
            .memory_sync_project_markdown(&identity)
            .unwrap_err()
            .to_string()
            .contains("remote projects"));
        assert!(crate::agent_capabilities::capability_dir(
            crate::agent_capabilities::CapabilityLevel::Project,
            Some(&identity),
            "skills"
        )
        .is_err());
    }
    let db = Database::open(&file).unwrap();
    let group = db.project_group_for_path(&identity).unwrap().unwrap();
    let remote = group.remote.unwrap();
    assert_eq!(remote.host_key, "host-a");
    assert_eq!(remote.path, "/Work/CaseSensitive");
    assert_eq!(group.primary_path, identity);
    assert_eq!(db.kv_get("app", "keep").unwrap().unwrap()["value"], 42);
    assert_eq!(db.list_projects().unwrap().len(), 2);
    assert_eq!(db.list_project_groups().unwrap().len(), 2);
}
