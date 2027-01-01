use super::*;
use crate::db::{follow_up_authorizations as auth, follow_up_cursors as cursors, Database};

fn assert_candidate_tables(db: &Database) {
    for table in [
        "assistant_follow_up_candidates",
        "assistant_follow_up_commits",
    ] {
        assert!(db.conn().prepare(&format!("SELECT * FROM {table}")).is_ok());
    }
}

#[test]
fn schema46_fresh_and_reopen_keep_foreign_keys_valid() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host.db");
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert_candidate_tables(&db);
    let mut statement = db.conn().prepare("PRAGMA foreign_key_check").unwrap();
    assert!(statement.query([]).unwrap().next().unwrap().is_none());
    drop(statement);
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_candidate_tables(&db);
}
#[test]
fn schema45_upgrade_retires_legacy_authorization_and_cursor_and_makes_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host.db");
    let db = Database::open(&path).unwrap();
    db.conn()
        .execute(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','s',1,1)",
            [],
        )
        .unwrap();
    auth::set(db.conn(), "s", 0, true).unwrap();
    let authorization = auth::get(db.conn(), "s").unwrap();
    assert!(cursors::get(db.conn(), "s", authorization.revision).is_ok());
    db.conn().execute_batch("DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; DROP TABLE assistant_natural_follow_up_evidence; DROP TABLE assistant_natural_follow_up_budget; DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; ALTER TABLE owner_inputs DROP COLUMN received_time_zone; DROP TABLE assistant_follow_up_candidates; DROP TABLE assistant_follow_up_commits; PRAGMA user_version=45;").unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        crate::db::SCHEMA_VERSION
    );
    assert_candidate_tables(&db);
    let retired = auth::get(db.conn(), "s").unwrap();
    assert!(!retired.enabled);
    assert_eq!(retired.revision, authorization.revision + 1);
    assert_eq!(retired.enabled_after_seq, authorization.enabled_after_seq);
    assert!(cursors::get(db.conn(), "s", authorization.revision).is_err());
    crate::db::migrations::verify_migration_backup(
        &crate::db::migration_backup_path(&path, 45),
        45,
    )
    .unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_candidate_tables(&db);
    let retired = auth::get(db.conn(), "s").unwrap();
    assert!(!retired.enabled);
    assert_eq!(retired.revision, authorization.revision + 1);
    assert_eq!(retired.enabled_after_seq, authorization.enabled_after_seq);
    assert!(cursors::get(db.conn(), "s", authorization.revision).is_err());
}
#[test]
fn failed46_install_rolls_back_tables_and_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host.db");
    let db = Database::open(&path).unwrap();
    db.conn().execute_batch("DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; DROP TABLE assistant_natural_follow_up_evidence; DROP TABLE assistant_natural_follow_up_budget; DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; ALTER TABLE owner_inputs DROP COLUMN received_time_zone; DROP TABLE assistant_follow_up_candidates; DROP TABLE assistant_follow_up_commits; CREATE TABLE assistant_follow_up_candidates(id TEXT); PRAGMA user_version=45;").unwrap();
    drop(db);
    assert!(Database::open(&path).is_err());
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        45
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name='assistant_follow_up_commits'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}
