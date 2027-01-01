use super::*;
use crate::{
    db::{
        follow_up_authorizations as auth, follow_up_candidates as candidates,
        follow_up_cursors as cursors, natural_follow_ups as store,
    },
    state::AppState,
};
fn fixture(dir: &tempfile::TempDir) -> (AppState, String, Item) {
    let app = AppState::open(dir.path()).unwrap();
    let db = &app.db;
    let id = create_session(db, None, None, None, None, None).unwrap().id;
    let turn = begin_turn(db, &id, None, None).unwrap();
    auth::set(db.conn(), &id, 0, true).unwrap();
    let quote = "I plan to tidy my desk.";
    let message=serde_json::from_value(json!({"id":"source","role":"user","content":quote,"status":"complete","createdAt":"2000-01-01T00:00:00Z"})).unwrap();
    owner_inputs::append(db, &id, &turn, &message, owner_inputs::OwnerOrigin::Desktop).unwrap();
    db.conn()
        .execute("UPDATE turns SET status='completed' WHERE id=?1", [turn])
        .unwrap();
    let created = now_ms() - 1_900_000;
    db.conn()
        .execute("UPDATE owner_inputs SET created_at=?1", [created])
        .unwrap();
    cursors::register_input(db.conn(), &id).unwrap();
    let a = auth::get(db.conn(), &id).unwrap();
    let c = cursors::get(db.conn(), &id, 1).unwrap();
    let source: i64 = db
        .conn()
        .query_row("SELECT seq FROM owner_inputs", [], |r| r.get(0))
        .unwrap();
    let req = candidates::CommitArgs {
        session_id: id.clone(),
        authorization_revision: 1,
        cursor_revision: c.revision,
        commit_id: "fixture".into(),
        candidates: vec![candidates::Proposal {
            source_seq: source,
            quote: quote.into(),
            summary: "tidy my desk".into(),
        }],
    };
    let tx = db.conn().unchecked_transaction().unwrap();
    let result = candidates::persist(
        &tx,
        &req,
        &c,
        &a,
        source,
        false,
        &serde_json::to_string(&req).unwrap(),
    )
    .unwrap();
    let item_id = result["candidateIds"][0].as_str().unwrap();
    tx.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id) VALUES(?1,?2,1,?3,?4,'tidy my desk','waiting',?5,?6,?7,?8)",params![item_id,id,source,quote,created,created+1_800_000,created+7_200_000,format!("assistant-natural-followup:{item_id}")]).unwrap();
    tx.commit().unwrap();
    let item = store::items(db.conn(), &id, 1).unwrap().remove(0);
    (app, id, item)
}

#[test]
fn natural_follow_up_historical_evidence_stays_valid_after_retirement() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    crate::db::natural_follow_ups::retire(app.db.conn(), Some(&id)).unwrap();
    assert!(valid_evidence(&app.db, &id, &item).unwrap());
    assert_eq!(
        store::evidence(app.db.conn(), &item).unwrap(),
        vec![(item.source_seq, item.quote.clone(), item.created_at, None)]
    );
    assert_eq!(
        store::items(app.db.conn(), &id, 1).unwrap()[0].status,
        "cancelled"
    );
}
#[test]
fn natural_follow_up_historical_evidence_digest_edits_still_revoke() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, item) = fixture(&dir);
    let path = transcripts::transcript_path(dir.path(), &id).unwrap();
    let original = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, original.replace("tidy my desk", "tidy my room")).unwrap();
    assert!(!valid_evidence(&app.db, &id, &item).unwrap());
    assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
    assert_eq!(
        app.db
            .conn()
            .query_row(
                "SELECT status FROM assistant_natural_follow_ups WHERE id=?1",
                [&item.id],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "cancelled"
    );
}
