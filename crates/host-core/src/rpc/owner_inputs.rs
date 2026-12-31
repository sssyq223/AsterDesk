//! Only the authenticated Main-side transport may reach this adapter.
use super::{rpc_err, JsonRpcError};
use crate::{
    db::Database,
    sessions::{owner_inputs, UiMessage},
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Append {
    session_id: String,
    turn_id: String,
    message: UiMessage,
    owner_origin: owner_inputs::OwnerOrigin,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    session_id: String,
    #[serde(default)]
    after_seq: Option<i64>,
    #[serde(default)]
    limit: Option<i64>,
}
fn invalid(message: impl ToString) -> JsonRpcError {
    rpc_err(1002, message.to_string(), "INVALID_PARAMS")
}

pub(super) fn handle(db: &Database, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    if method == "session.listOwnerInputs" {
        // Explicit null is malformed, not an omitted cursor/limit.
        if ["afterSeq", "limit"]
            .iter()
            .any(|key| params.get(key).is_some_and(Value::is_null))
        {
            return Err(invalid("invalid pagination"));
        }
        let p: List = serde_json::from_value(params).map_err(invalid)?;
        let after = p.after_seq.unwrap_or(0);
        let limit = p.limit.unwrap_or(100);
        if p.session_id.trim().is_empty() || after < 0 || !(1..=200).contains(&limit) {
            return Err(invalid("invalid pagination"));
        }
        return owner_inputs::list(db, &p.session_id, after, limit)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
    }
    // These claims identify replay/automation, never a fresh owner action.
    if let Some(message) = params.get("message").and_then(Value::as_object) {
        if [
            "sessionMessage",
            "replay",
            "isReplay",
            "automation",
            "source",
            "origin",
            "parentToolCallId",
            "agentName",
            "revisionRootId",
            "revisionCount",
            "activeRevision",
            "providerReplay",
        ]
        .iter()
        .any(|key| {
            message
                .get(*key)
                .is_some_and(|v| !v.is_null() && v != false)
        }) {
            return Err(invalid(
                "owner input cannot be replay, automation or collaboration",
            ));
        }
    }
    let p: Append = serde_json::from_value(params).map_err(invalid)?;
    let inserted = owner_inputs::append(db, &p.session_id, &p.turn_id, &p.message, p.owner_origin)
        .map_err(|e| {
            let message = e.to_string();
            if message.starts_with("INVALID_PARAMS:") {
                invalid(message)
            } else {
                rpc_err(1000, message, "INTERNAL")
            }
        })?;
    Ok(match inserted {
        Some(id) => json!({"ok":true,"insertedUserMessageId":id}),
        None => json!({"ok":true}),
    })
}
