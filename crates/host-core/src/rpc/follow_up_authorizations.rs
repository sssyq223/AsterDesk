use super::{rpc_err, JsonRpcError};
use crate::{
    db::{follow_up_authorizations, Database},
    sessions::owner_inputs,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Get {
    session_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Set {
    session_id: String,
    expected_revision: i64,
    enabled: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    session_id: String,
    revision: i64,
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
fn session_id(value: &str) -> Result<(), JsonRpcError> {
    if value.trim().is_empty() {
        Err(invalid("sessionId required"))
    } else {
        Ok(())
    }
}

pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    match method {
        "session.getFollowUpAuthorization" => {
            let p: Get = serde_json::from_value(params).map_err(invalid)?;
            session_id(&p.session_id)?;
            Ok(json!(follow_up_authorizations::get(
                db.conn(),
                &p.session_id
            )
            .map_err(failure)?))
        }
        "session.setFollowUpAuthorization" => {
            let p: Set = serde_json::from_value(params).map_err(invalid)?;
            session_id(&p.session_id)?;
            if p.expected_revision < 0 {
                return Err(invalid("invalid expectedRevision"));
            }
            if p.enabled {
                return Err(super::natural_follow_ups::retired());
            }
            Ok(json!(follow_up_authorizations::set(
                db.conn(),
                &p.session_id,
                p.expected_revision,
                p.enabled
            )
            .map_err(failure)?))
        }
        "session.listFollowUpInputs" => {
            if ["afterSeq", "limit"]
                .iter()
                .any(|key| params.get(key).is_some_and(Value::is_null))
            {
                return Err(invalid("invalid pagination"));
            }
            let p: List = serde_json::from_value(params).map_err(invalid)?;
            session_id(&p.session_id)?;
            let after = p.after_seq.unwrap_or(0);
            let limit = p.limit.unwrap_or(100);
            if p.revision < 0 || after < 0 || !(1..=200).contains(&limit) {
                return Err(invalid("invalid revision or pagination"));
            }
            // One SQLite snapshot binds consent, watermark and durable provenance. The
            // outer AppState lock also excludes concurrent transcript rewrites in Host.
            let tx = db
                .conn()
                .unchecked_transaction()
                .map_err(|e| failure(e.into()))?;
            let authorization =
                follow_up_authorizations::get(&tx, &p.session_id).map_err(failure)?;
            if authorization.revision != p.revision {
                return Err(rpc_err(
                    1008,
                    "Follow-up authorization revision conflict",
                    "CONFLICT",
                ));
            }
            if !authorization.enabled {
                return Err(rpc_err(
                    1001,
                    "Follow-up authorization disabled",
                    "UNAUTHORIZED",
                ));
            }
            let result = owner_inputs::list(
                db,
                &p.session_id,
                after.max(authorization.enabled_after_seq),
                limit,
            )
            .map_err(failure)?;
            tx.commit().map_err(|e| failure(e.into()))?;
            Ok(result)
        }
        _ => Err(rpc_err(-32601, "method not found", "NOT_FOUND")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{sessions, state::AppState};

    #[test]
    fn follow_up_rpc_validates_private_contract_and_epoch_reads() {
        let dir = tempfile::tempdir().unwrap();
        let app = AppState::open(dir.path()).unwrap();
        let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let id = session.id;
        let get = "session.getFollowUpAuthorization";
        let set = "session.setFollowUpAuthorization";
        let list = "session.listFollowUpInputs";
        assert_eq!(
            handle(&app.db, get, json!({"sessionId": id})).unwrap(),
            json!({"enabled":false,"revision":0,"enabledAfterSeq":0})
        );
        assert!(handle(&app.db, list, json!({"sessionId":id,"revision":0}))
            .unwrap_err()
            .message
            .contains("disabled"));
        assert!(handle(
            &app.db,
            set,
            json!({"sessionId":id,"expectedRevision":0,"enabled":true})
        )
        .unwrap_err()
        .message
        .contains("retired"));
        // Historical infrastructure remains independently testable, but public enable is retired.
        follow_up_authorizations::set(app.db.conn(), &id, 0, true).unwrap();
        assert_eq!(
            handle(&app.db, list, json!({"sessionId":id,"revision":1})).unwrap(),
            json!({"inputs":[],"nextAfterSeq":0})
        );
        assert!(handle(&app.db, list, json!({"sessionId":id,"revision":0}))
            .unwrap_err()
            .message
            .contains("revision conflict"));
        for params in [
            json!({"sessionId":id,"expectedRevision":-1,"enabled":true}),
            json!({"sessionId":id,"expectedRevision":1,"enabled":true,"enabledAfterSeq":0}),
            json!({"sessionId":id,"enabled":true}),
            json!({"sessionId":id,"expectedRevision":1,"enabled":null}),
        ] {
            assert_eq!(handle(&app.db, set, params).unwrap_err().code, 1002);
        }
        for extra in [
            json!({"limit":0}),
            json!({"limit":201}),
            json!({"afterSeq":-1}),
            json!({"afterSeq":null}),
            json!({"limit":null}),
            json!({"unknown":true}),
        ] {
            let mut params = json!({"sessionId":id,"revision":1});
            params
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert_eq!(handle(&app.db, list, params).unwrap_err().code, 1002);
        }
        assert_eq!(
            handle(&app.db, get, json!({"sessionId":" "}))
                .unwrap_err()
                .code,
            1002
        );
        assert!(handle(&app.db, get, json!({"sessionId":"missing"})).is_err());
    }
}
