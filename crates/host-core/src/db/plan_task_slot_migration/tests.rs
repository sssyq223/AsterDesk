use super::*;
use crate::db::{migration_backup_path, Database};

fn legacy() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn().execute_batch("DROP TRIGGER interrupt_expert_confirmation; DROP TABLE expert_confirmations;
        DROP TABLE plan_task_slot_changes; DROP TABLE plan_task_proposals; DROP TABLE plan_task_slots;
        PRAGMA user_version=36;
        INSERT INTO sessions(id,title,mode,created_at,updated_at) VALUES
        ('draft','draft','plan',1,2),('pending','pending','goal',1,2),('queued','queued','agent',1,2),
        ('running','running','agent',1,2),('history','history','agent',1,2),('ordinary','chat','agent',1,2),('worker','background','agent',1,2);
        INSERT INTO session_experts VALUES ('pending','fixture-plugin','fixture-expert','1.2.3');
        INSERT INTO session_expert_kv VALUES ('pending','state','{\"progress\":3}');
        INSERT INTO session_expert_files VALUES ('pending','note',X'010203');
        INSERT INTO plan_approvals(request_id,session_id,turn_id,tool_call_id,kind,plan_json,status,created_at,updated_at,execution_id,execution_state) VALUES
        ('p','pending','turn-p','call-p','goal','pending body','pending',1,2,NULL,NULL),
        ('q','queued','turn-q','call-q','plan','queued body','approved',1,2,'eq','queued'),
        ('r','running','turn-r','call-r','goal','running body','approved',1,2,'er','running'),
        ('old','history','turn-h','call-h','plan','old body','approved',1,2,'eh','interrupted'),
        ('done','history','turn-d','call-d','goal','done body','approved',1,2,'ed','completed');
        INSERT INTO audit_log(ts,kind,session_id,payload_json) VALUES (1,'goal_progress','running','{\"executionId\":\"er\",\"checkpoint\":\"kept\"}');").unwrap();
    (dir, db)
}

fn rows(conn: &Connection, sql: &str) -> Vec<String> {
    conn.prepare(sql)
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

#[test]
fn persistent_task_slot_migration_backup_idempotence_history_and_bindings() {
    let (dir, db) = legacy();
    let path = dir.path().join("pi.sqlite");
    // Completion proof survives retention even after its task has released;
    // active progress also survives while unrelated old audit rows still expire.
    db.conn()
        .execute_batch(
            "INSERT INTO audit_log(ts,kind,session_id,payload_json) VALUES
        (1,'goal_completion_audit','history','{\"executionId\":\"ed\",\"accepted\":true}'),
        (1,'ordinary_old_event','ordinary','{}');",
        )
        .unwrap();
    let before = rows(db.conn(),"SELECT json_array(request_id,session_id,turn_id,tool_call_id,kind,plan_json,status,execution_id,execution_state,version) FROM plan_approvals ORDER BY request_id");
    migrate(db.conn(), &path).unwrap();
    let backup = Connection::open(migration_backup_path(&path, 36)).unwrap();
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        36
    );
    assert!(backup.prepare("SELECT * FROM plan_task_slots").is_err());
    assert_eq!(before,rows(db.conn(),"SELECT json_array(request_id,session_id,turn_id,tool_call_id,kind,plan_json,status,execution_id,execution_state,version) FROM plan_approvals ORDER BY request_id"));
    assert_eq!(
        rows(
            db.conn(),
            "SELECT session_id FROM plan_task_slots ORDER BY session_id"
        ),
        ["draft", "pending", "queued", "running"]
    );
    for sql in [
        "SELECT json_array(session_id,plugin_id,expert_id,bound_version) FROM session_experts",
        "SELECT json_array(session_id,key,value_json) FROM session_expert_kv",
        "SELECT hex(contents) FROM session_expert_files",
        "SELECT payload_json FROM audit_log WHERE kind='goal_progress'",
    ] {
        assert_eq!(rows(db.conn(), sql), rows(&backup, sql));
    }
    let slots = rows(db.conn(),"SELECT json_array(id,session_id,phase,proposal_id,execution_id,version) FROM plan_task_slots ORDER BY session_id");
    migrate(db.conn(), &path).unwrap();
    assert_eq!(slots,rows(db.conn(),"SELECT json_array(id,session_id,phase,proposal_id,execution_id,version) FROM plan_task_slots ORDER BY session_id"));
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert_eq!(
        rows(db.conn(), "SELECT DISTINCT phase FROM plan_task_slots"),
        ["interrupted"]
    );
    assert_eq!(rows(db.conn(),"SELECT request_id FROM plan_approvals WHERE status='pending' OR execution_state IN ('queued','running')"),Vec::<String>::new());
    assert_eq!(
        rows(
            db.conn(),
            "SELECT payload_json FROM audit_log WHERE kind='goal_progress'"
        ),
        ["{\"executionId\":\"er\",\"checkpoint\":\"kept\"}"]
    );
    assert_eq!(rows(db.conn(),"SELECT json_array(request_id,execution_state) FROM plan_approvals WHERE session_id='history' ORDER BY request_id"),["[\"done\",\"completed\"]","[\"old\",\"interrupted\"]"]);
    assert_eq!(
        rows(
            db.conn(),
            "SELECT payload_json FROM audit_log WHERE kind='goal_completion_audit'"
        ),
        ["{\"executionId\":\"ed\",\"accepted\":true}"]
    );
    assert!(rows(
        db.conn(),
        "SELECT payload_json FROM audit_log WHERE kind='ordinary_old_event'"
    )
    .is_empty());
    assert_eq!(rows(db.conn(), "SELECT json_array(id,mode,created_at,updated_at) FROM sessions WHERE id IN ('ordinary','worker','history') ORDER BY id"),
        rows(&backup, "SELECT json_array(id,mode,created_at,updated_at) FROM sessions WHERE id IN ('ordinary','worker','history') ORDER BY id"));
}

#[test]
fn persistent_task_slot_migration_ambiguity_rolls_back_without_cancelling() {
    let (dir, db) = legacy();
    let path = dir.path().join("pi.sqlite");
    db.conn().execute_batch("INSERT INTO plan_approvals(request_id,session_id,turn_id,tool_call_id,kind,plan_json,status,created_at,updated_at,execution_id,execution_state)
        VALUES ('conflict','pending','turn-conflict','call-conflict','plan','untouched','approved',1,2,'conflicting-execution','queued');").unwrap();
    let error = migrate(db.conn(), &path).unwrap_err();
    assert!(format!("{error:#}").contains("TASK_SLOT_BACKFILL_CONFLICT"));
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        36
    );
    assert!(db.conn().prepare("SELECT * FROM plan_task_slots").is_err());
    assert_eq!(
        rows(
            db.conn(),
            "SELECT status FROM plan_approvals WHERE request_id='p'"
        ),
        ["pending"]
    );
    assert_eq!(
        rows(
            db.conn(),
            "SELECT execution_state FROM plan_approvals WHERE request_id='conflict'"
        ),
        ["queued"]
    );
    let backup = migration_backup_path(&path, 36);
    assert!(backup.exists());
    drop(db);
    // A second boot must still fail before maintenance, not silently pick a winner.
    let error = Database::open(&path).err().unwrap();
    assert!(format!("{error:#}").contains("TASK_SLOT_BACKFILL_CONFLICT"));
    let saved = Connection::open(backup).unwrap();
    assert_eq!(
        rows(
            &saved,
            "SELECT request_id FROM plan_approvals WHERE session_id='pending' ORDER BY request_id"
        ),
        ["conflict", "p"]
    );
    assert!(saved.prepare("SELECT * FROM plan_task_slots").is_err());
    assert!(!migration_backup_path(&path, 37).exists());
}

#[test]
fn combined_upgrade_backfills_before_boot_and_preserves_backups() {
    for stamp in [36, 38] {
        let (dir, db) = legacy();
        let path = dir.path().join("pi.sqlite");
        db.conn().execute_batch("INSERT INTO turns(id,session_id,started_at) VALUES('turn-p','pending',1);
            INSERT INTO messages(id,session_id,turn_id,seq,role,text,created_at) VALUES('msg','pending','turn-p',1,'user','kept',1);").unwrap();
        if stamp == 38 {
            // The standalone expert build installed confirmations without task slots.
            db.conn()
                .execute_batch(crate::db::expert_confirmations_migration::SCHEMA)
                .unwrap();
            db.conn().execute_batch("INSERT INTO expert_confirmations VALUES
                ('card','pending','turn-p','fixture-plugin','fixture-expert','1.2.3','review','digest','{}','pending');").unwrap();
            db.conn()
                .pragma_update(None, "user_version", stamp)
                .unwrap();
        }
        let bindings = rows(db.conn(), "SELECT session_id FROM session_experts");
        let history = "SELECT request_id FROM plan_approvals ORDER BY request_id";
        let approvals = rows(db.conn(), history);
        drop(db);
        let db = Database::open(&path).unwrap();
        let conn = db.conn();
        let owners = "SELECT session_id FROM plan_task_slots ORDER BY session_id";
        assert_eq!(
            rows(conn, owners),
            ["draft", "pending", "queued", "running"]
        );
        assert_eq!(rows(conn, history), approvals);
        assert_eq!(
            rows(conn, "SELECT session_id FROM session_experts"),
            bindings
        );
        assert_eq!(rows(conn, "PRAGMA integrity_check"), ["ok"]);
        assert!(rows(conn, "PRAGMA foreign_key_check").is_empty());
        assert_eq!(
            rows(
                conn,
                "SELECT text FROM messages WHERE id='msg' AND turn_id='turn-p'"
            ),
            ["kept"]
        );
        assert_eq!(
            rows(conn, "SELECT DISTINCT phase FROM plan_task_slots"),
            ["interrupted"]
        );
        assert!(conn.prepare("SELECT * FROM expert_confirmations").is_ok());
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            crate::db::SCHEMA_VERSION
        );
        let backup = Connection::open(migration_backup_path(&path, stamp)).unwrap();
        assert_eq!(rows(&backup, history), approvals);
        assert!(backup.prepare(owners).is_err());
        if stamp == 36 {
            let mid = Connection::open(migration_backup_path(&path, 37)).unwrap();
            assert_eq!(
                mid.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                37
            );
            assert_eq!(rows(&mid, owners), rows(conn, owners));
            assert!(mid.prepare("SELECT * FROM expert_confirmations").is_err());
        } else {
            let status = "SELECT status FROM expert_confirmations WHERE confirmation_id='card'";
            assert_eq!(rows(&backup, status), ["pending"]);
            assert_eq!(rows(conn, status), ["interrupted"]);
        }
        let ids = "SELECT id FROM plan_task_slots ORDER BY id";
        let before = rows(conn, ids);
        drop(db);
        let reopened = Database::open(&path).unwrap();
        assert_eq!(rows(reopened.conn(), ids), before);
        assert!(!migration_backup_path(&path, crate::db::SCHEMA_VERSION).exists());
    }
}
