use super::*;
use crate::db::{migration_backup_path, Database};

fn legacy() -> (tempfile::TempDir, Database) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn().execute_batch("DROP TABLE plan_task_proposals; DROP TABLE plan_task_slots; PRAGMA user_version=36;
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
        37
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
    assert!(migration_backup_path(&path, 36).exists());
}
