use super::*;
use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
#[test]
fn schema47_fresh_v46_upgrade_backup_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
            .unwrap(),
        47
    );
    db.conn()
        .execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('keep','Keep',1,1);",
        )
        .unwrap();
    crate::db::follow_up_authorizations::set(db.conn(), "keep", 0, true).unwrap();
    db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; PRAGMA user_version=46;").unwrap();
    drop(db);
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    assert!(migration_backup_path(&path, 46).exists());
    let backup = Connection::open(migration_backup_path(&path, 46)).unwrap();
    assert_eq!(
        backup
            .pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
            .unwrap(),
        46
    );
    assert!(
        crate::db::follow_up_authorizations::get(db.conn(), "keep")
            .unwrap()
            .enabled
    );
    assert!(items(db.conn(), "keep", 1).unwrap().is_empty());
    assert!(db
        .conn()
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .query([])
        .unwrap()
        .next()
        .unwrap()
        .is_none());
    drop(db);
    Database::open(&path).unwrap();
}
#[test]
fn schema47_failed_upgrade_preserves_version_and_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; CREATE TABLE assistant_natural_follow_ups(id TEXT); PRAGMA user_version=46;").unwrap();
    drop(db);
    assert!(Database::open(&path).is_err());
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        conn.pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
            .unwrap(),
        46
    );
    assert!(migration_backup_path(&path, 46).exists());
}
#[test]
fn schema47_team_previews_keep_stamp_and_default_off() {
    for version in [29, 30] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted;").unwrap();
        db.conn()
            .execute_batch(if version == 29 {
                include_str!("fixtures/team_v29.sql")
            } else {
                include_str!("fixtures/team_v30.sql")
            })
            .unwrap();
        db.conn()
            .pragma_update(None, "user_version", version)
            .unwrap();
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(
            db.conn()
                .pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
                .unwrap(),
            version
        );
        assert!(db
            .conn()
            .prepare("SELECT * FROM assistant_natural_follow_up_deliveries")
            .is_ok());
        assert!(migration_backup_path(&path, version).exists());
    }
}
