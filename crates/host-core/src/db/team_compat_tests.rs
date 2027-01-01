use super::{schema_version, Connection, Database, Path};
use crate::{session_search, sessions, turn_queue};

fn fixture(path: &Path, version: i64) {
    let db = Database::open(path).unwrap();
    assert_eq!(schema_version(db.conn()), super::SCHEMA_VERSION);
    db.conn().execute_batch("DROP INDEX idx_messages_turn; DROP INDEX idx_notifications_session; DROP INDEX idx_task_runs_session; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; DROP TABLE assistant_natural_follow_up_evidence; DROP TABLE assistant_natural_follow_up_budget; DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; ALTER TABLE owner_inputs DROP COLUMN received_time_zone; DROP TABLE assistant_follow_up_candidates; DROP TABLE assistant_follow_up_commits;").unwrap();
    db.conn()
        .execute_batch(match version {
            29 => include_str!("fixtures/team_v29.sql"),
            30 => include_str!("fixtures/team_v30.sql"),
            _ => unreachable!(),
        })
        .unwrap();
    db.conn().execute_batch("
        INSERT INTO sessions(id,title,created_at,updated_at) VALUES
            ('lead','Team preview',1,1),('shared','Ordinary contributor',2,2);
        INSERT INTO team_conversations(session_id,created_at,updated_at) VALUES('lead',1,1);
        INSERT INTO team_members(id,team_session_id,session_id,name,created_at) VALUES
            ('a','lead','lead','Leader',1),('b','lead','shared','Contributor',2);
        INSERT INTO team_entries(id,team_session_id,seq,kind,speaker_kind,speaker_name,text,created_at)
            VALUES ('e','lead',1,'message','user','User','Keep this entry',1);
        INSERT INTO messages(id,session_id,seq,role,text,created_at) VALUES ('m','lead',1,'user','Team preview',1);
        INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,created_at)
            VALUES ('q','lead','local','hash','Pending','ask',1,1);
        INSERT INTO session_collaboration_messages(id,plugin_id,source_session_id,source_title,target_session_id,target_title,
            kind,content,status,idempotency_key,remaining_hops,permission_ceiling,created_at,updated_at) VALUES
            ('job','p','lead','Team','shared','Worker','message','Pending','queued','k1',1,'ask',1,1),
            ('reply','p','shared','Worker','lead','Team','completion','Pending','queued','k2',1,'ask',1,1);
        INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,created_at,session_message_id)
            VALUES ('q2','shared','local','hash','Pending','ask',1,1,'job');").unwrap();
    if version == 30 {
        db.conn().execute_batch("
            INSERT INTO sessions(id,title,created_at,updated_at) VALUES ('private','Team worker',3,3);
            INSERT INTO team_members(id,team_session_id,session_id,name,create_idempotency_key,created_at)
              VALUES ('c','lead','private','Worker','unique',3);").unwrap();
    }
    db.conn()
        .pragma_update(None, "user_version", version)
        .unwrap();
}

#[test]
fn opens_team_previews_without_changing_storage_or_running_team_work() {
    for version in [29, 30] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        fixture(&path, version);
        let db = Database::open(&path).unwrap();
        for table in [
            "assistant_natural_follow_ups",
            "assistant_natural_follow_up_deliveries",
            "assistant_follow_up_candidates",
            "assistant_follow_up_commits",
        ] {
            assert!(db.conn().prepare(&format!("SELECT * FROM {table}")).is_ok());
        }
        assert_eq!(schema_version(db.conn()), version);
        assert_eq!(
            db.conn()
                .query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN
             ('idx_messages_turn','idx_notifications_session','idx_task_runs_session')",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            3
        );
        let visible = sessions::list_sessions(&db).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, "shared");
        assert!(sessions::get_session(&db, "lead").unwrap().is_none());
        assert!(session_search::search(&db, "Team", 0)
            .unwrap()
            .hits
            .is_empty());
        for term in ["Te", "Team"] {
            assert!(sessions::search_messages(&db, term, 5).unwrap().is_empty());
        }
        assert!(turn_queue::list(&db, None).unwrap().is_empty());
        assert!(turn_queue::list(&db, Some("shared")).unwrap().is_empty());
        let pending = crate::session_collaboration::handle(
            &db,
            "session.collaboration.pending",
            &serde_json::json!({}),
        )
        .unwrap();
        assert_eq!(pending["messages"], serde_json::json!([]));
        let hidden = crate::session_collaboration::handle(
            &db,
            "session.collaboration.message",
            &serde_json::json!({"messageId":"job"}),
        )
        .unwrap();
        assert!(hidden["message"].is_null());
        let cancelled = crate::session_collaboration::handle(
            &db,
            "session.collaboration.cancel",
            &serde_json::json!({"sessionId":"shared"}),
        )
        .unwrap();
        assert_eq!(cancelled["messageIds"], serde_json::json!([]));
        assert!(turn_queue::remove(&db, "q2").is_err());
        assert!(turn_queue::remove(&db, "q").is_err());
        let live = db.live_session_ids().unwrap();
        assert!(live.contains("lead"));
        assert_eq!(live.contains("private"), version == 30);
        assert!(sessions::begin_turn(&db, "lead", None, None).is_err());
        assert!(sessions::delete_session(&db, "lead").is_err());
        assert!(sessions::delete_session(&db, "shared").is_err());
        let ordinary =
            sessions::create_session(&db, Some("Ordinary".into()), None, None, None, None).unwrap();
        db.kv_set("test", "sample", &serde_json::json!(42)).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(schema_version(db.conn()), version);
        for table in [
            "assistant_natural_follow_ups",
            "assistant_natural_follow_up_deliveries",
            "assistant_follow_up_candidates",
            "assistant_follow_up_commits",
        ] {
            assert!(db.conn().prepare(&format!("SELECT * FROM {table}")).is_ok());
        }
        assert!(sessions::session_exists(&db, &ordinary.id).unwrap());
        assert_eq!(
            db.kv_get("test", "sample").unwrap(),
            Some(serde_json::json!(42))
        );
        assert!(sessions::delete_session(&db, &ordinary.id).unwrap());
        drop(db);
        let conn = Connection::open(&path).unwrap();
        let (text, queued): (String, i64) = conn
            .query_row(
                "SELECT text,(SELECT COUNT(*) FROM turn_queue) FROM team_entries",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(text, "Keep this entry");
        assert_eq!(queued, 2);
        let pending: i64 = conn
            .query_row(
                "SELECT count(*) FROM session_collaboration_messages WHERE status='queued'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, 2);
        assert_eq!(schema_version(&conn), version);
        let violations: i64 = conn
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(violations, 0);
    }
}

#[test]
fn team_compat_memory_management_adds_profile_section_column() {
    for version in [29_i64, 30_i64] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        fixture(&path, version);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("ALTER TABLE memory_records DROP COLUMN profile_section;")
                .unwrap();
            assert!(!has_column(&conn, "memory_records", "profile_section"));
        }
        let db = Database::open(&path).unwrap();
        assert!(has_column(db.conn(), "memory_records", "profile_section"));
        assert_eq!(schema_version(db.conn()), version);
        let managed = db
            .memory_manage(&serde_json::json!({"action": "list"}))
            .unwrap();
        assert!(managed["memories"].is_array());
    }
}

fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    let mut statement = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .unwrap();
    let names = statement
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .filter_map(Result::ok)
        .collect::<Vec<_>>();
    names.iter().any(|name| name == column)
}

#[test]
fn rejects_unrecognized_schema_before_boot_maintenance() {
    for (actual, stamp) in [(28, 29), (29, 30), (30, 29), (30, 32), (30, 30)] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        if actual > 28 {
            fixture(&path, actual);
        } else {
            drop(Database::open(&path).unwrap());
        }
        let conn = Connection::open(&path).unwrap();
        if actual == stamp {
            conn.execute_batch("ALTER TABLE sessions DROP COLUMN fast_mode")
                .unwrap();
        }
        conn.pragma_update(None, "user_version", stamp).unwrap();
        conn.execute_batch(
            "INSERT INTO sessions(id,created_at,updated_at) VALUES ('foo',0,0);
             INSERT INTO turns(id,session_id,status,started_at) VALUES ('bar','foo','running',1)",
        )
        .unwrap();
        drop(conn);
        assert!(Database::open(&path).is_err());
        let conn = Connection::open(&path).unwrap();
        assert_eq!(schema_version(&conn), stamp);
        let status: String = conn
            .query_row("SELECT status FROM turns WHERE id='bar'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "running");
    }
}

#[test]
fn reminder_series_upgrades_legacy_preview_without_changing_version() {
    for version in [29, 30] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        fixture(&path, version);
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "DROP INDEX idx_reminder_enrollments;
            ALTER TABLE assistant_reminder_check_ins DROP COLUMN request_settings;
            ALTER TABLE assistant_reminder_check_ins DROP COLUMN grant_request_id;
            DROP TABLE assistant_reminder_series;",
            )
            .unwrap();
        for _ in 0..2 {
            let db = Database::open(&path).unwrap();
            assert_eq!(schema_version(db.conn()), version);
            assert!(super::reminder_series::policies(db.conn(), "lead")
                .unwrap()
                .is_empty());
            db.conn()
                .prepare(
                    "SELECT grant_request_id,request_settings FROM assistant_reminder_check_ins",
                )
                .unwrap();
        }
    }
}
