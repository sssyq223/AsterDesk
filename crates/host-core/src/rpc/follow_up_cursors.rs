//! Private read-only idle work discovery; no processing acknowledgement or delivery.
use super::{rpc_err, JsonRpcError};
use crate::{
    db::{follow_up_cursors, Database},
    sessions::owner_inputs,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Get {
    session_id: String,
    authorization_revision: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Due {
    limit: Option<i64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    session_id: String,
    authorization_revision: i64,
    cursor_revision: i64,
    after_seq: Option<i64>,
    limit: Option<i64>,
}
fn invalid(message: impl ToString) -> JsonRpcError {
    rpc_err(1002, message.to_string(), "INVALID_PARAMS")
}
fn failure(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    if message.contains("revision conflict") {
        rpc_err(1008, message, "CONFLICT")
    } else {
        rpc_err(1000, message, "INTERNAL")
    }
}
fn limit(value: Option<i64>) -> Result<i64, JsonRpcError> {
    let value = value.unwrap_or(100);
    if !(1..=200).contains(&value) {
        return Err(invalid("limit must be 1..200"));
    }
    Ok(value)
}
pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    for key in ["limit", "afterSeq"] {
        if params.get(key).is_some_and(Value::is_null) {
            return Err(invalid(format!("{key} must not be null")));
        }
    }
    match method {
        "session.getFollowUpCursor" => {
            let p: Get = serde_json::from_value(params).map_err(invalid)?;
            if p.session_id.trim().is_empty() || p.authorization_revision < 0 {
                return Err(invalid("Invalid cursor parameters"));
            }
            serde_json::to_value(
                follow_up_cursors::get(db.conn(), &p.session_id, p.authorization_revision)
                    .map_err(failure)?,
            )
            .map_err(invalid)
        }
        "session.listDueFollowUps" => {
            let p: Due = serde_json::from_value(params).map_err(invalid)?;
            let items = follow_up_cursors::due(
                db.conn(),
                chrono::Utc::now().timestamp_millis(),
                limit(p.limit)?,
            )
            .map_err(failure)?;
            Ok(json!({"items":items}))
        }
        "session.readFollowUpBatch" => {
            let p: Batch = serde_json::from_value(params).map_err(invalid)?;
            if p.session_id.trim().is_empty()
                || p.authorization_revision < 0
                || p.cursor_revision < 0
                || p.after_seq.is_some_and(|x| x < 0)
            {
                return Err(invalid("Invalid batch parameters"));
            }
            let page_limit = limit(p.limit)?;
            let snapshot = db
                .conn()
                .unchecked_transaction()
                .map_err(|e| failure(e.into()))?;
            let cursor = follow_up_cursors::get(&snapshot, &p.session_id, p.authorization_revision)
                .map_err(failure)?;
            if cursor.revision != p.cursor_revision {
                return Err(rpc_err(
                    1008,
                    "Follow-up cursor revision conflict",
                    "CONFLICT",
                ));
            }
            let after = p
                .after_seq
                .unwrap_or(cursor.last_processed_seq)
                .max(cursor.last_processed_seq);
            if after > cursor.pending_until_seq {
                return Err(invalid("afterSeq exceeds captured input range"));
            }
            let page = owner_inputs::list_through(
                db,
                &p.session_id,
                after,
                cursor.pending_until_seq,
                page_limit,
            )
            .map_err(failure)?;
            let current =
                follow_up_cursors::get(&snapshot, &p.session_id, p.authorization_revision);
            snapshot.commit().map_err(|e| failure(e.into()))?;
            let current = current.map_err(failure)?;
            // Keep invalid-receipt retirement committed, but invalidate this frozen read.
            if current.revision != cursor.revision {
                return Err(rpc_err(
                    1008,
                    "Follow-up cursor revision conflict after source retirement",
                    "CONFLICT",
                ));
            }
            Ok(json!({"cursor":cursor,"page":page}))
        }
        _ => Err(invalid("Unknown follow-up cursor method")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::follow_up_authorizations, sessions, state::AppState, transcripts};

    fn setup(dir: &tempfile::TempDir) -> (AppState, String, String) {
        let app = AppState::open(dir.path()).unwrap();
        let id = sessions::create_session(&app.db, None, None, None, None, None)
            .unwrap()
            .id;
        let turn = sessions::begin_turn(&app.db, &id, None, None).unwrap();
        follow_up_authorizations::set(app.db.conn(), &id, 0, true).unwrap();
        (app, id, turn)
    }
    fn append(
        app: &AppState,
        id: &str,
        turn: &str,
        message_id: &str,
    ) -> anyhow::Result<Option<String>> {
        owner_inputs::append(&app.db, id, turn, &serde_json::from_value(json!({"id":message_id,"role":"user","content":"owner input","status":"complete","createdAt":"2000-01-01T00:00:00Z"})).unwrap(), owner_inputs::OwnerOrigin::Desktop)
    }
    fn cursor(app: &AppState, id: &str) -> follow_up_cursors::Cursor {
        follow_up_cursors::get(app.db.conn(), id, 1).unwrap()
    }
    fn batch(app: &AppState, id: &str, revision: i64, extra: Value) -> Result<Value, JsonRpcError> {
        let mut params =
            json!({"sessionId":id,"authorizationRevision":1,"cursorRevision":revision});
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        handle(&app.db, "session.readFollowUpBatch", params)
    }
    #[test]
    fn follow_up_cursor_registration_failure_rolls_back_file_index_receipt_and_retry() {
        let dir = tempfile::tempdir().unwrap();
        let (app, id, turn) = setup(&dir);
        let before = serde_json::to_value(cursor(&app, &id)).unwrap();
        let path = transcripts::transcript_path(app.db.data_dir(), &id).unwrap();
        let bytes = std::fs::read(&path).ok();
        app.db.conn().execute_batch("CREATE TEMP TRIGGER reject_cursor BEFORE UPDATE ON assistant_follow_up_cursors BEGIN SELECT RAISE(ABORT,'cursor write failed'); END;").unwrap();
        assert!(append(&app, &id, &turn, "rollback-input")
            .unwrap_err()
            .to_string()
            .contains("cursor write failed"));
        assert_eq!(std::fs::read(&path).ok(), bytes);
        assert_eq!(serde_json::to_value(cursor(&app, &id)).unwrap(), before);
        for table in ["messages", "owner_inputs"] {
            let count: i64 = app
                .db
                .conn()
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE session_id=?1"),
                    [&id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
        assert_eq!(
            app.db
                .conn()
                .query_row(
                    "SELECT count(*) FROM owner_input_seen_ids WHERE message_id='rollback-input'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        app.db
            .conn()
            .execute_batch("DROP TRIGGER reject_cursor")
            .unwrap();
        assert_eq!(
            append(&app, &id, &turn, "rollback-input").unwrap(),
            Some("rollback-input".into())
        );
        assert!(cursor(&app, &id).pending_until_seq > 0);
    }
    #[test]
    fn follow_up_cursor_recovers_lost_registration_without_resetting_receipt_time() {
        let dir = tempfile::tempdir().unwrap();
        let (app, id, turn) = setup(&dir);
        append(&app, &id, &turn, "recover-input").unwrap();
        let expected = cursor(&app, &id);
        app.db.conn().execute("UPDATE assistant_follow_up_cursors SET pending_until_seq=last_processed_seq,last_user_message_at=NULL,next_run_at=NULL,revision=revision+1 WHERE session_id=?1", [&id]).unwrap();
        drop(app);
        let app = AppState::open(dir.path()).unwrap();
        let recovered = cursor(&app, &id);
        assert_eq!(recovered.pending_until_seq, expected.pending_until_seq);
        assert_eq!(recovered.last_processed_seq, expected.last_processed_seq);
        assert_eq!(
            recovered.last_user_message_at,
            expected.last_user_message_at
        );
        assert_eq!(recovered.next_run_at, expected.next_run_at);
        let deadline = recovered.next_run_at.unwrap();
        assert!(follow_up_cursors::due(app.db.conn(), deadline - 1, 1)
            .unwrap()
            .is_empty());
        assert_eq!(
            follow_up_cursors::due(app.db.conn(), deadline, 1)
                .unwrap()
                .len(),
            1
        );
        let original = serde_json::to_value(&recovered).unwrap();
        let p = batch(&app, &id, recovered.revision, json!({"limit":1})).unwrap();
        assert_eq!(p["page"]["inputs"][0]["messageId"], "recover-input");
        assert_eq!(serde_json::to_value(cursor(&app, &id)).unwrap(), original);
    }
    #[test]
    fn follow_up_cursor_digest_retirement_revokes_epoch_without_acknowledging() {
        let dir = tempfile::tempdir().unwrap();
        let (app, id, turn) = setup(&dir);
        append(&app, &id, &turn, "corrupt-input").unwrap();
        let before = cursor(&app, &id);
        std::fs::write(
            transcripts::transcript_path(app.db.data_dir(), &id).unwrap(),
            b"corrupt\n",
        )
        .unwrap();
        assert!(batch(&app, &id, before.revision, json!({}))
            .unwrap_err()
            .message
            .contains("revision conflict"));
        assert!(follow_up_cursors::get(app.db.conn(), &id, 1).is_err());
        assert!(
            !follow_up_authorizations::get(app.db.conn(), &id)
                .unwrap()
                .enabled
        );
        assert!(follow_up_cursors::due(app.db.conn(), i64::MAX, 200)
            .unwrap()
            .is_empty());
        assert_eq!(
            batch(&app, &id, before.revision, json!({}))
                .unwrap_err()
                .code,
            1008
        );
        assert_eq!(
            app.db
                .conn()
                .query_row("SELECT count(*) FROM owner_inputs", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    #[test]
    fn follow_up_cursor_rpc_rejects_unbounded_or_client_owned_state() {
        let dir = tempfile::tempdir().unwrap();
        let (app, id, _) = setup(&dir);
        let current = cursor(&app, &id);
        for extra in [
            json!({"limit":0}),
            json!({"limit":201}),
            json!({"limit":null}),
            json!({"afterSeq":null}),
            json!({"afterSeq":-1}),
            json!({"afterSeq":1}),
            json!({"lastProcessedSeq":0}),
            json!({"throughSeq":999}),
        ] {
            assert_eq!(
                batch(&app, &id, current.revision, extra).unwrap_err().code,
                1002
            );
        }
        for params in [
            json!({"now":i64::MAX}),
            json!({"limit":null}),
            json!({"limit":-1}),
            json!({"limit":201}),
        ] {
            assert_eq!(
                handle(&app.db, "session.listDueFollowUps", params)
                    .unwrap_err()
                    .code,
                1002
            );
        }
        assert!(handle(
            &app.db,
            "session.getFollowUpCursor",
            json!({"sessionId":id,"authorizationRevision":0})
        )
        .unwrap_err()
        .message
        .contains("revision conflict"));
    }
}
