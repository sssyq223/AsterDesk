use super::{schema_version, Connection, Database, Path};
use crate::{sessions, turn_queue};

fn fixture(path: &Path, version: i64) {
    let db = Database::open(path).unwrap();
    db.conn()
        .execute_batch(
            "DROP TABLE team_dispatches;
         DROP TABLE team_entries;
         DROP TABLE team_members;
         DROP TABLE team_conversations;",
        )
        .unwrap();
    db.conn()
        .execute_batch(match version {
            29 => include_str!("team_v29.sql"),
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
fn opens_team_previews_with_native_sessions_and_intact_queued_work() {
    for version in [29, 30] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        fixture(&path, version);
        let db = Database::open(&path).unwrap();
        let visible = sessions::list_sessions(&db).unwrap();
        assert!(visible.iter().any(|s| s.id == "shared"));
        assert!(visible.iter().any(|s| s.id == "lead"));
        assert!(!visible.iter().any(|s| s.id == "private"));
        assert_eq!(turn_queue::list(&db, None).unwrap().len(), 2);
        let job = crate::session_collaboration::handle(
            &db,
            "session.collaboration.message",
            &serde_json::json!({"messageId":"job"}),
        )
        .unwrap();
        assert_eq!(job["message"]["id"], "job");
        let live = db.live_session_ids().unwrap();
        assert!(live.contains("lead"));
        assert_eq!(live.contains("private"), version == 30);
        let ordinary =
            sessions::create_session(&db, Some("Ordinary".into()), None, None, None, None).unwrap();
        db.kv_set("test", "sample", &serde_json::json!(42)).unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(schema_version(db.conn()), 30);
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
        assert_eq!(schema_version(&conn), 30);
        let violations: i64 = conn
            .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(violations, 0);
    }
}

#[test]
fn rejects_unrecognized_schema_before_boot_maintenance() {
    for (actual, stamp) in [(28, 29), (29, 30), (30, 29), (30, 31), (30, 30)] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        if actual > 28 {
            fixture(&path, actual);
        } else {
            let db = Database::open(&path).unwrap();
            db.conn()
                .execute_batch(
                    "DROP TABLE team_dispatches; DROP TABLE team_entries;
                DROP TABLE team_members; DROP TABLE team_conversations;",
                )
                .unwrap();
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
