use super::*;
use crate::{
    db::{follow_up_authorizations as auth, follow_up_cursors as cursors},
    sessions,
    state::AppState,
    transcripts,
};
use serde_json::json;

fn setup(dir: &tempfile::TempDir) -> (AppState, String, String) {
    let app = AppState::open(dir.path()).unwrap();
    let id = sessions::create_session(&app.db, None, None, None, None, None)
        .unwrap()
        .id;
    let turn = sessions::begin_turn(&app.db, &id, None, None).unwrap();
    (app, id, turn)
}
fn append(app: &AppState, id: &str, turn: &str, name: &str, content: &str) {
    owner_inputs::append(&app.db, id, turn, &serde_json::from_value(json!({"id":name,"role":"user","content":content,"status":"complete","createdAt":"2000-01-01T00:00:00Z"})).unwrap(), owner_inputs::OwnerOrigin::Desktop).unwrap();
}
fn cursor(app: &AppState, id: &str) -> cursors::Cursor {
    cursors::get(app.db.conn(), id, 1).unwrap()
}
fn make_due(app: &AppState, id: &str) {
    app.db
        .conn()
        .execute(
            "UPDATE owner_inputs SET created_at=1 WHERE session_id=?1",
            [id],
        )
        .unwrap();
    cursors::register_input(app.db.conn(), id).unwrap();
}
fn request(app: &AppState, id: &str, commit: &str, candidates: Value) -> Value {
    json!({"sessionId":id,"authorizationRevision":1,"cursorRevision":cursor(app,id).revision,"commitId":commit,"candidates":candidates})
}
fn commit(app: &AppState, p: Value) -> Result<Value, JsonRpcError> {
    handle(&app.db, "session.commitFollowUpBatch", p)
}
fn list(app: &AppState, id: &str, revision: i64) -> Result<Value, JsonRpcError> {
    handle(
        &app.db,
        "session.listFollowUpCandidates",
        json!({"sessionId":id,"authorizationRevision":revision}),
    )
}
fn count(app: &AppState, table: &str) -> i64 {
    app.db
        .conn()
        .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
        .unwrap()
}
#[test]
fn trusted_input_enable_frozen_page_commit_retry_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    append(&app, &id, &turn, "history", "old input");
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(
        &app,
        &id,
        &turn,
        "new",
        "Please follow up on the proposal tomorrow",
    );
    let pending = cursor(&app, &id);
    let future = request(&app, &id, "one", json!([]));
    assert_eq!(commit(&app, future).unwrap_err().code, 1008);
    make_due(&app, &id);
    let frozen=super::super::follow_up_cursors::handle(&app.db,"session.readFollowUpBatch",json!({"sessionId":id,"authorizationRevision":1,"cursorRevision":cursor(&app,&id).revision})).unwrap();
    assert_eq!(frozen["page"]["inputs"].as_array().unwrap().len(), 1);
    let source = frozen["page"]["inputs"][0]["seq"].as_i64().unwrap();
    let p = request(
        &app,
        &id,
        "one",
        json!([{"sourceSeq":source,"quote":"follow up on the proposal","summary":"Untrusted proposed follow-up"}]),
    );
    let receipt = commit(&app, p.clone()).unwrap();
    assert_eq!(receipt.as_object().unwrap().len(), 4);
    assert_eq!(receipt["commitId"], "one");
    assert_eq!(receipt["throughSeq"], source);
    assert_eq!(
        receipt["cursorRevision"],
        frozen["cursor"]["revision"].as_i64().unwrap() + 1
    );
    assert_eq!(receipt["candidateIds"].as_array().unwrap().len(), 1);
    assert_eq!(commit(&app, p.clone()).unwrap(), receipt);
    let after = cursor(&app, &id);
    assert_eq!(after.last_processed_seq, source);
    assert_eq!(after.pending_until_seq, source);
    assert_eq!(after.next_run_at, None);
    assert!(after.last_processed_seq > pending.last_processed_seq);
    let items = list(&app, &id, 1).unwrap();
    assert_eq!(items["items"][0]["id"], receipt["candidateIds"][0]);
    assert_eq!(items["items"][0]["status"], "candidate");
    assert_eq!(items["items"][0]["quote"], "follow up on the proposal");
    assert_eq!(items["items"][0].as_object().unwrap().len(), 5);
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    assert_eq!(cursor(&app, &id), after);
    assert_eq!(commit(&app, p.clone()).unwrap(), receipt);
    assert_eq!(list(&app, &id, 1).unwrap(), items);
    let mut changed = p.clone();
    changed["candidates"][0]["summary"] = json!("different");
    assert_eq!(commit(&app, changed).unwrap_err().code, 1008);
    // A new input must not invalidate the original successful receipt.
    let next_turn = sessions::begin_turn(&app.db, &id, None, None).unwrap();
    append(&app, &id, &next_turn, "later", "later input");
    assert_eq!(commit(&app, p.clone()).unwrap(), receipt);
    auth::set(app.db.conn(), &id, 1, false).unwrap();
    assert!(commit(&app, p.clone()).is_err());
    assert!(list(&app, &id, 1).is_err());
    auth::set(app.db.conn(), &id, 2, true).unwrap();
    assert!(commit(&app, p).is_err());
    assert!(list(&app, &id, 3).unwrap()["items"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[test]
fn empty_result_consumes_only_host_first_page_and_preserves_deadline() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    for i in 0..201 {
        append(&app, &id, &turn, &format!("m{i}"), "owner input");
    }
    make_due(&app, &id);
    let before = cursor(&app, &id);
    let page = owner_inputs::list_through(
        &app.db,
        &id,
        before.last_processed_seq,
        before.pending_until_seq,
        200,
    )
    .unwrap();
    let boundary = page["nextAfterSeq"].as_i64().unwrap();
    let wrong = request(
        &app,
        &id,
        "outside",
        json!([{"sourceSeq":before.pending_until_seq,"quote":"owner","summary":"proposal"}]),
    );
    assert_eq!(commit(&app, wrong).unwrap_err().code, 1002);
    let first = commit(&app, request(&app, &id, "first", json!([]))).unwrap();
    assert_eq!(first["throughSeq"], boundary);
    assert_eq!(first["candidateIds"], json!([]));
    let partial = cursor(&app, &id);
    assert_eq!(partial.last_processed_seq, boundary);
    assert_eq!(partial.pending_until_seq, before.pending_until_seq);
    assert_eq!(partial.next_run_at, before.next_run_at);
    assert_eq!(partial.last_user_message_at, before.last_user_message_at);
    drop(app);
    let app = AppState::open(dir.path()).unwrap();
    assert_eq!(cursor(&app, &id), partial);
    let last = commit(&app, request(&app, &id, "last", json!([]))).unwrap();
    assert_eq!(last["throughSeq"], before.pending_until_seq);
    assert_eq!(
        cursor(&app, &id).last_processed_seq,
        before.pending_until_seq
    );
    assert_eq!(cursor(&app, &id).next_run_at, None);
    assert_eq!(
        commit(&app, request(&app, &id, "empty", json!([])))
            .unwrap_err()
            .code,
        1008
    );
}
#[test]
fn stale_revision_fabricated_evidence_duplicates_and_strict_bounds() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "a", "real owner words");
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    let valid = request(
        &app,
        &id,
        "commit",
        json!([{"sourceSeq":seq,"quote":"owner words","summary":"proposal"}]),
    );
    for (key, value) in [
        ("afterSeq", json!(0)),
        ("throughSeq", json!(i64::MAX)),
        ("now", json!(i64::MAX)),
        ("limit", json!(200)),
        ("commitId", json!(" ")),
        ("commitId", json!("x".repeat(129))),
        ("cursorRevision", json!(-1)),
        ("authorizationRevision", json!(-1)),
    ] {
        let mut p = valid.clone();
        p[key] = value;
        assert_eq!(commit(&app, p).unwrap_err().code, 1002, "{key}");
    }
    for proposal in [
        json!({"sourceSeq":seq+1,"quote":"owner","summary":"proposal"}),
        json!({"sourceSeq":seq,"quote":"invented","summary":"proposal"}),
        json!({"sourceSeq":seq,"quote":" owner ","summary":"proposal"}),
        json!({"sourceSeq":seq,"quote":"owner","summary":""}),
        json!({"sourceSeq":seq,"quote":"a".repeat(2001),"summary":"proposal"}),
        json!({"sourceSeq":seq,"quote":"owner","summary":"é".repeat(501)}),
        json!({"sourceSeq":seq,"quote":"owner","summary":"proposal","status":"approved"}),
    ] {
        let mut p = valid.clone();
        p["candidates"] = json!([proposal]);
        assert_eq!(commit(&app, p).unwrap_err().code, 1002);
    }
    let mut repeated = valid.clone();
    repeated["candidates"] = json!([valid["candidates"][0], valid["candidates"][0]]);
    assert_eq!(commit(&app, repeated).unwrap_err().code, 1002);
    let mut oversized = valid.clone();
    oversized["candidates"] = Value::Array(vec![valid["candidates"][0].clone(); 33]);
    assert_eq!(commit(&app, oversized).unwrap_err().code, 1002);
    append(&app, &id, &turn, "b", "new input");
    assert_eq!(commit(&app, valid).unwrap_err().code, 1008);
    assert_eq!(count(&app, "assistant_follow_up_commits"), 0);
    for limit in [json!(0), json!(201), Value::Null] {
        assert_eq!(
            handle(
                &app.db,
                "session.listFollowUpCandidates",
                json!({"sessionId":id,"authorizationRevision":1,"limit":limit})
            )
            .unwrap_err()
            .code,
            1002
        );
    }
}
#[test]
fn insert_receipt_and_checkpoint_failures_roll_back_everything() {
    for (table, event) in [
        ("assistant_follow_up_candidates", "INSERT"),
        ("assistant_follow_up_commits", "INSERT"),
        ("assistant_follow_up_cursors", "UPDATE"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (app, id, turn) = setup(&dir);
        auth::set(app.db.conn(), &id, 0, true).unwrap();
        append(&app, &id, &turn, "a", "first second");
        make_due(&app, &id);
        let before = cursor(&app, &id);
        let seq = before.pending_until_seq;
        let p = request(
            &app,
            &id,
            "retry",
            json!([{"sourceSeq":seq,"quote":"first","summary":"one"},{"sourceSeq":seq,"quote":"second","summary":"two"}]),
        );
        // Fail the second candidate insert, after one row has already been written.
        let when = if table == "assistant_follow_up_candidates" {
            "WHEN NEW.quote='second'"
        } else {
            ""
        };
        app.db.conn().execute_batch(&format!("CREATE TEMP TRIGGER fail_commit BEFORE {event} ON {table} {when} BEGIN SELECT RAISE(ABORT,'fixture failure'); END;")).unwrap();
        assert!(commit(&app, p.clone())
            .unwrap_err()
            .message
            .contains("fixture failure"));
        assert_eq!(count(&app, "assistant_follow_up_candidates"), 0);
        assert_eq!(count(&app, "assistant_follow_up_commits"), 0);
        assert_eq!(cursor(&app, &id), before);
        app.db
            .conn()
            .execute_batch("DROP TRIGGER fail_commit")
            .unwrap();
        assert_eq!(
            commit(&app, p).unwrap()["candidateIds"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }
}
#[test]
fn retired_sources_commit_retirement_but_never_consume_even_if_cursor_aggregate_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "bad", "bad");
    append(&app, &id, &turn, "good", "good");
    make_due(&app, &id);
    let before = cursor(&app, &id);
    // Only the first digest is corrupted; max sequence and max receipt time stay unchanged.
    app.db
        .conn()
        .execute(
            "UPDATE owner_inputs SET content_digest='corrupt' WHERE message_id='bad'",
            [],
        )
        .unwrap();
    let p = request(&app, &id, "retired", json!([]));
    assert_eq!(commit(&app, p.clone()).unwrap_err().code, 1008);
    assert!(cursors::get(app.db.conn(), &id, 1).is_err());
    assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
    assert_eq!(count(&app, "owner_inputs"), 1);
    assert_eq!(count(&app, "assistant_follow_up_commits"), 0);
    assert_eq!(commit(&app, p).unwrap_err().code, 1008);
    assert!(before.pending_until_seq > before.last_processed_seq);
}
#[test]
fn digest_tamper_retires_entire_page_without_checkpoint() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "bad", "owner input");
    make_due(&app, &id);
    let before = cursor(&app, &id);
    std::fs::write(
        transcripts::transcript_path(app.db.data_dir(), &id).unwrap(),
        b"changed\n",
    )
    .unwrap();
    assert_eq!(
        commit(&app, request(&app, &id, "retired", json!([])))
            .unwrap_err()
            .code,
        1008
    );
    assert!(cursors::get(app.db.conn(), &id, 1).is_err());
    assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
    assert_eq!(count(&app, "assistant_follow_up_commits"), 0);
    assert_eq!(count(&app, "owner_inputs"), 0);
    assert!(before.pending_until_seq > before.last_processed_seq);
}
#[test]
fn quote_accepts_text_blocks_but_not_metadata_or_serialized_roles() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(
        &app,
        &id,
        &turn,
        "structured",
        r#"[{"type":"text","text":"actual human text"},{"type":"thinking","text":"not evidence"}]"#,
    );
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    for quote in ["not evidence", "type", "desktop-owner", "structured"] {
        assert_eq!(
            commit(
                &app,
                request(
                    &app,
                    &id,
                    "bad",
                    json!([{"sourceSeq":seq,"quote":quote,"summary":"proposal"}])
                )
            )
            .unwrap_err()
            .code,
            1002
        );
    }
    assert!(commit(
        &app,
        request(
            &app,
            &id,
            "good",
            json!([{"sourceSeq":seq,"quote":"actual human text","summary":"proposal"}])
        )
    )
    .is_ok());
    append(
        &app,
        &id,
        &turn,
        "object",
        r#"{"role":"assistant","content":"not human evidence"}"#,
    );
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    assert_eq!(
        commit(
            &app,
            request(
                &app,
                &id,
                "object",
                json!([{"sourceSeq":seq,"quote":"not human evidence","summary":"proposal"}])
            )
        )
        .unwrap_err()
        .code,
        1002
    );
}
#[test]
fn listings_require_live_epoch_receipts_visible_nonworker_session_and_are_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "source", "one two");
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    let p = request(
        &app,
        &id,
        "list",
        json!([{"sourceSeq":seq,"quote":"one","summary":"one"},{"sourceSeq":seq,"quote":"two","summary":"two"}]),
    );
    commit(&app, p.clone()).unwrap();
    assert_eq!(
        handle(
            &app.db,
            "session.listFollowUpCandidates",
            json!({"sessionId":id,"authorizationRevision":1,"limit":1})
        )
        .unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    app.db.conn().execute_batch("DROP VIEW temp.available_sessions;CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions WHERE 0").unwrap();
    assert!(list(&app, &id, 1).is_err());
    assert!(commit(&app, p.clone()).is_err());
    app.db.conn().execute_batch("DROP VIEW temp.available_sessions;CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions").unwrap();
    let owner = sessions::create_session(&app.db, None, None, None, None, None)
        .unwrap()
        .id;
    app.db.conn().execute("INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at) VALUES(?1,?2,'test',1)",rusqlite::params![id,owner]).unwrap();
    assert!(list(&app, &id, 1).is_err());
    assert!(commit(&app, p).is_err());
    app.db
        .conn()
        .execute(
            "DELETE FROM session_collaboration_links WHERE session_id=?1",
            [&id],
        )
        .unwrap();
    app.db
        .conn()
        .execute("DELETE FROM owner_inputs WHERE session_id=?1", [&id])
        .unwrap();
    assert!(list(&app, &id, 1).unwrap()["items"]
        .as_array()
        .unwrap()
        .is_empty());
}
#[tokio::test]
async fn private_router_rejects_generic_client_before_argument_parsing() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let state = std::sync::Arc::new(tokio::sync::Mutex::new(app));
    for method in [
        "session.commitFollowUpBatch",
        "session.listFollowUpCandidates",
    ] {
        let error = super::super::handle_request(
            state.clone(),
            method,
            json!({}),
            tokio::sync::mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, 1001);
    }
}

#[test]
fn listing_revalidates_digest_after_out_of_band_transcript_mutation() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "listing-source", "owner evidence");
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    commit(
        &app,
        request(
            &app,
            &id,
            "listed",
            json!([{"sourceSeq":seq,"quote":"owner evidence","summary":"proposal"}]),
        ),
    )
    .unwrap();
    assert_eq!(
        list(&app, &id, 1).unwrap()["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    std::fs::write(
        transcripts::transcript_path(app.db.data_dir(), &id).unwrap(),
        b"changed\n",
    )
    .unwrap();
    let error = list(&app, &id, 1).unwrap_err();
    assert_eq!(error.code, 1008);
    assert!(error.message.contains("source retirement"));
    assert_eq!(list(&app, &id, 1).unwrap_err().code, 1008);
    assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
    auth::set(app.db.conn(), &id, 2, true).unwrap();
    assert!(list(&app, &id, 3).unwrap()["items"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(count(&app, "owner_inputs"), 0);
}

#[test]
fn listing_retirement_revokes_epoch_and_does_not_backscan_surviving_candidate() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "source-a", "owner alpha");
    let first = cursor(&app, &id).pending_until_seq;
    append(&app, &id, &turn, "source-b", "owner bravo");
    make_due(&app, &id);
    let second = cursor(&app, &id).pending_until_seq;
    commit(
        &app,
        request(
            &app,
            &id,
            "mixed",
            json!([
                {"sourceSeq":first,"quote":"owner alpha","summary":"proposal A"},
                {"sourceSeq":second,"quote":"owner bravo","summary":"proposal B"}
            ]),
        ),
    )
    .unwrap();
    let params = json!({"sessionId":id,"authorizationRevision":1,"limit":1});
    assert_eq!(
        handle(&app.db, "session.listFollowUpCandidates", params.clone()).unwrap()["items"][0]
            ["sourceSeq"],
        first
    );
    let path = transcripts::transcript_path(app.db.data_dir(), &id).unwrap();
    let before = std::fs::read_to_string(&path).unwrap();
    let changed = before.replace("owner alpha", "owner gamma");
    assert_ne!(before, changed);
    assert_eq!(before.len(), changed.len());
    std::fs::write(path, changed).unwrap();
    let error = handle(&app.db, "session.listFollowUpCandidates", params.clone()).unwrap_err();
    assert_eq!(error.code, 1008);
    assert!(error.message.contains("source retirement"));
    assert_eq!(count(&app, "owner_inputs"), 1);
    assert_eq!(
        handle(&app.db, "session.listFollowUpCandidates", params)
            .unwrap_err()
            .code,
        1008
    );
    assert!(!auth::get(app.db.conn(), &id).unwrap().enabled);
    auth::set(app.db.conn(), &id, 2, true).unwrap();
    assert!(list(&app, &id, 3).unwrap()["items"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn listing_evidence_budget_error_rolls_back_tentative_source_retirement() {
    fn receipts(app: &AppState) -> Vec<(i64, String, i64)> {
        app.db
            .conn()
            .prepare("SELECT seq,content_digest,byte_length FROM owner_inputs ORDER BY seq")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    }
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "budget-a", "owner alpha");
    let first = cursor(&app, &id).pending_until_seq;
    append(&app, &id, &turn, "budget-b", "owner bravo");
    make_due(&app, &id);
    let second = cursor(&app, &id).pending_until_seq;
    commit(
        &app,
        request(
            &app,
            &id,
            "budget",
            json!([
                {"sourceSeq":first,"quote":"owner alpha","summary":"proposal A"},
                {"sourceSeq":second,"quote":"owner bravo","summary":"proposal B"}
            ]),
        ),
    )
    .unwrap();
    app.db
        .conn()
        .execute("UPDATE owner_inputs SET byte_length=33*1024*1024", [])
        .unwrap();
    let before_receipts = receipts(&app);
    let before_cursor = cursor(&app, &id);
    let authorization = auth::get(app.db.conn(), &id).unwrap();
    let before_candidates = store::list(
        app.db.conn(),
        &id,
        authorization.revision,
        authorization.enabled_after_seq,
        200,
    )
    .unwrap();
    let error = list(&app, &id, 1).unwrap_err();
    assert_eq!(error.code, 1000);
    assert!(error.message.contains("64 MiB byte budget"));
    assert_eq!(receipts(&app), before_receipts);
    assert_eq!(cursor(&app, &id), before_cursor);
    assert_eq!(
        store::list(
            app.db.conn(),
            &id,
            authorization.revision,
            authorization.enabled_after_seq,
            200
        )
        .unwrap(),
        before_candidates
    );
    assert_eq!(count(&app, "assistant_follow_up_commits"), 1);
}

#[test]
fn strict_list_rejects_unknown_fields_and_null_or_fractional_limits() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, _turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    for extra in [
        json!({"limit":null}),
        json!({"extra":true}),
        json!({"limit":201}),
        json!({"limit":1.5}),
    ] {
        let mut p = json!({"sessionId":id,"authorizationRevision":1});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert_eq!(
            handle(&app.db, "session.listFollowUpCandidates", p)
                .unwrap_err()
                .code,
            1002
        );
    }
}

#[test]
fn text_extraction_accepts_json_strings_and_ignores_nontext_values() {
    let dir = tempfile::tempdir().unwrap();
    let (app, id, turn) = setup(&dir);
    auth::set(app.db.conn(), &id, 0, true).unwrap();
    append(&app, &id, &turn, "json-string", r#""human text""#);
    make_due(&app, &id);
    let seq = cursor(&app, &id).pending_until_seq;
    assert!(commit(
        &app,
        request(
            &app,
            &id,
            "string",
            json!([{"sourceSeq":seq,"quote":"human text","summary":"proposal"}])
        )
    )
    .is_ok());
    for (name, text) in [("number", "123"), ("boolean", "true"), ("null", "null")] {
        append(&app, &id, &turn, name, text);
        make_due(&app, &id);
        let seq = cursor(&app, &id).pending_until_seq;
        assert_eq!(
            commit(
                &app,
                request(
                    &app,
                    &id,
                    name,
                    json!([{"sourceSeq":seq,"quote":text,"summary":"proposal"}])
                )
            )
            .unwrap_err()
            .code,
            1002
        );
    }
}
