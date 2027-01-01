//! Authenticated Main-only adapter; no model/plugin/remote owner impersonation.
use super::{rpc_err, JsonRpcError};
use crate::{
    db::Database,
    sessions::{self, UiMessage},
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Context {
    session_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Append {
    session_id: String,
    expected_owner_seq: i64,
    expected_receipt_seq: i64,
    expected_history_revision: String,
    message: UiMessage,
}

pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    let invalid = |e: serde_json::Error| rpc_err(1002, e.to_string(), "INVALID_PARAMS");
    let internal = |e: anyhow::Error| rpc_err(1000, e.to_string(), "INTERNAL");
    if method == "session.wakeContext" {
        let p: Context = serde_json::from_value(params).map_err(invalid)?;
        return sessions::assistant_wake::context(db, &p.session_id).map_err(internal);
    }
    let p: Append = serde_json::from_value(params).map_err(invalid)?;
    if p.expected_owner_seq < 0
        || p.expected_receipt_seq < 0
        || p.expected_history_revision.is_empty()
    {
        return Err(rpc_err(1002, "Invalid wake fence", "INVALID_PARAMS"));
    }
    let delivered = sessions::assistant_wake::append(
        db,
        &p.session_id,
        p.expected_owner_seq,
        p.expected_receipt_seq,
        &p.expected_history_revision,
        &p.message,
    )
    .map_err(internal)?;
    Ok(if delivered {
        json!({"delivered":true,"message":p.message})
    } else {
        json!({"delivered":false})
    })
}
