use super::*;

const LINKS: &str = "session.collaboration.links";

#[test]
fn historical_links_are_not_limited_by_discovery_or_creator_membership() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let creator = session(&db, "Creator");
    let spawned = handle(
        &db,
        "session.collaboration.spawn",
        &json!({"sourceSessionId":creator,"pluginId":"pi.session-orchestrator",
            "content":"Private task","idempotencyKey":"spawn"}),
    )
    .unwrap();
    let child = &spawned["sessionId"];
    db.conn()
        .execute_batch(
            "UPDATE sessions SET updated_at=1;
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500)
         INSERT INTO sessions(id,created_at,updated_at) SELECT 'worker-'||i,2,2 FROM n;",
        )
        .unwrap();
    db.conn().execute(
        "INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at)
         SELECT id,?1,'test',2 FROM sessions WHERE id LIKE 'worker-%'",
        [&creator],
    ).unwrap();
    let listed = handle(&db, "session.collaboration.list", &json!({})).unwrap();
    let recent = listed["sessions"].as_array().unwrap();
    assert_eq!(recent.len(), 100);
    assert!(recent.iter().all(|row| &row["sessionId"] != child));

    let input = json!({"sessionIds":[child,child,"missing"]});
    assert_eq!(
        handle(&db, LINKS, &input).unwrap(),
        json!({"links":[{"sessionId":child,"creatorSessionId":creator}]})
    );
    let ids: Vec<_> = (1..=500).map(|i| format!("worker-{i}")).collect();
    let batch = handle(&db, LINKS, &json!({"sessionIds":ids})).unwrap();
    assert_eq!(batch["links"].as_array().unwrap().len(), 500);
}

#[test]
fn links_require_visible_local_live_sessions_on_both_ends() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    db.conn().execute_batch(
        "INSERT INTO sessions(id,source,created_at,updated_at) VALUES
         ('parent','desktop',1,1),('child','',1,1),('other',NULL,1,1);
         INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at)
         VALUES ('child','parent','test',1),('other','missing','test',1);",
    ).unwrap();
    let input = json!({"sessionIds":["child","parent","other"]});
    assert_eq!(
        handle(&db, LINKS, &input).unwrap(),
        json!({"links":[{"sessionId":"child","creatorSessionId":"parent"}]})
    );
    for id in ["child", "parent"] {
        for field in ["source='remote'", "deleted_at=2"] {
            let tx = db.conn().unchecked_transaction().unwrap();
            tx.execute(&format!("UPDATE sessions SET {field} WHERE id=?1"), [id])
                .unwrap();
            assert_eq!(handle(&db, LINKS, &input).unwrap(), json!({"links":[]}));
            tx.rollback().unwrap();
        }
    }
    // Simulate the connection-local visibility view on team preview databases.
    db.conn()
        .execute_batch(
            "DROP VIEW temp.available_sessions;
         CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions WHERE id!='parent';",
        )
        .unwrap();
    assert_eq!(handle(&db, LINKS, &input).unwrap(), json!({"links":[]}));
}

#[test]
fn links_validate_the_entire_batch_before_deduplication() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    assert_eq!(
        handle(&db, LINKS, &json!({"sessionIds":[]})).unwrap(),
        json!({"links":[]})
    );
    for input in [
        json!({}),
        json!({"sessionIds":"x"}),
        json!({"sessionIds":[],"extra":true}),
        json!({"sessionIds":["x",42]}),
        json!({"sessionIds":[" "]}),
        json!({"sessionIds":["a\0b"]}),
    ] {
        let error = handle(&db, LINKS, &input).unwrap_err();
        assert!(error.to_string().starts_with("INVALID_ARGUMENT"));
    }
    for input in [
        json!({"sessionIds":["x".repeat(257)]}),
        json!({"sessionIds":vec!["x";501]}),
    ] {
        let error = handle(&db, LINKS, &input).unwrap_err();
        assert!(error.to_string().starts_with("LIMIT_EXCEEDED"));
    }
}
