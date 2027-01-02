use super::*;
use crate::db::{migration_backup_path, Database, SCHEMA_VERSION};
#[test]
fn natural_follow_up_schema48_fresh_v46_upgrade_backup_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    assert_eq!(
        db.conn()
            .pragma_query_value::<i64, _>(None, "user_version", |r| r.get(0))
            .unwrap(),
        SCHEMA_VERSION
    );
    db.conn()
        .execute_batch(
            "INSERT INTO sessions(id,title,created_at,updated_at) VALUES('keep','Keep',1,1);",
        )
        .unwrap();
    crate::db::follow_up_authorizations::set(db.conn(), "keep", 0, true).unwrap();
    db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER IF EXISTS natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; ALTER TABLE owner_inputs DROP COLUMN received_time_zone; PRAGMA user_version=46;").unwrap();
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
        !crate::db::follow_up_authorizations::get(db.conn(), "keep")
            .unwrap()
            .enabled
    );
    let items: i64 = db
        .conn()
        .query_row(
            "SELECT count(*) FROM assistant_natural_follow_ups",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(items, 0);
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
fn natural_follow_up_schema48_failed_upgrade_preserves_version_and_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER IF EXISTS natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; CREATE TABLE assistant_natural_follow_ups(id TEXT); ALTER TABLE owner_inputs DROP COLUMN received_time_zone; PRAGMA user_version=46;").unwrap();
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
fn natural_follow_up_schema48_team_previews_keep_stamp_and_default_off() {
    for version in [29, 30] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn().execute_batch("DROP TABLE assistant_natural_follow_up_deliveries; DROP TABLE assistant_natural_follow_ups; DROP TRIGGER IF EXISTS natural_follow_up_new_input; DROP TRIGGER natural_follow_up_revoke; DROP TRIGGER natural_follow_up_source_deleted; ALTER TABLE owner_inputs DROP COLUMN received_time_zone;").unwrap();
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

#[test]
fn natural_follow_up_historical_budget_rollback_daily_gap_and_new_day() {
    use chrono::{Local, TimeZone};
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
    let at = |day, h, m| {
        Local
            .with_ymd_and_hms(2026, 12, day, h, m, 0)
            .single()
            .unwrap()
            .timestamp_millis()
    };
    // Seed historical deliveries directly: the retired sender no longer reserves budget.
    let insert = |conn: &Connection, time| {
        conn.execute(
            "INSERT INTO assistant_natural_follow_up_budget(delivered_at,local_date,time_zone) VALUES(?1,?2,?3)",
            params![time, schedule::local_date(time).unwrap(), schedule::local_zone().unwrap()],
        )
        .unwrap();
    };
    let first = at(30, 23, 40);
    let midnight = at(31, 0, 0);
    let rate = rate_limit(db.conn(), first).unwrap();
    assert_eq!(
        (rate.daily_limit, rate.min_gap_minutes, rate.delivered_today),
        (1, 60, 0)
    );
    assert_eq!(rate.next_allowed_at, None);
    {
        let tx = db.conn().unchecked_transaction().unwrap();
        insert(&tx, first);
    }
    let rate = rate_limit(db.conn(), first).unwrap();
    assert_eq!(rate.delivered_today, 0);
    assert_eq!(rate.next_allowed_at, None);
    {
        let tx = db.conn().unchecked_transaction().unwrap();
        insert(&tx, first);
        tx.commit().unwrap();
    }
    let rate = rate_limit(db.conn(), first).unwrap();
    assert_eq!(rate.delivered_today, 1);
    assert_eq!(rate.next_allowed_at, Some(first + 3_600_000));
    let rate = rate_limit(db.conn(), midnight).unwrap();
    assert_eq!(rate.delivered_today, 0);
    assert_eq!(rate.next_allowed_at, Some(first + 3_600_000));
    let rate = rate_limit(db.conn(), first + 3_600_000).unwrap();
    assert_eq!(rate.delivered_today, 0);
    assert_eq!(rate.next_allowed_at, None);
    insert(db.conn(), first + 3_600_000);
    let rate = rate_limit(db.conn(), at(31, 18, 0)).unwrap();
    assert_eq!(rate.delivered_today, 1);
    assert_eq!(
        rate.next_allowed_at,
        schedule::next_day_start(at(31, 18, 0))
    );
    assert!(rate.next_allowed_at.unwrap() > at(31, 21, 0));
    let next = rate_limit(db.conn(), schedule::next_day_start(at(31, 18, 0)).unwrap()).unwrap();
    assert_eq!(next.delivered_today, 0);
    assert_eq!(next.next_allowed_at, None);
}
