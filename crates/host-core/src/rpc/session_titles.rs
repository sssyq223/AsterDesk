//! Electron owns plugin authorization and supplies the trusted nullable binding.
use super::{plugin_session_rpc_err, rpc_err, JsonRpcError};
use crate::db::Database;
use crate::plugin_sessions;
use crate::sessions::{normalize_session_title, titles};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};

pub(super) fn default_title(input: &Value) -> Result<bool, JsonRpcError> {
    let default = match input.get("defaultTitle") {
        None => input.get("title").is_none(),
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(rpc_err(
                1002,
                "defaultTitle must be boolean",
                "INVALID_PARAMS",
            ))
        }
    };
    Ok(default
        && input.get("source").is_none_or(|value| value == "desktop")
        && input["sideAskParent"].is_null()
        && input
            .get("title")
            .is_none_or(|value| value.as_str().is_some_and(titles::placeholder)))
}

fn required<'a>(input: &'a Value, key: &str) -> Result<&'a str> {
    input[key]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| anyhow!("INVALID_PARAMS: {key} required"))
}

fn update(db: &Database, id: &str, input: &Value, write: titles::Write<'_>) -> Result<bool> {
    let expected = required(input, "expectedTitle")?;
    let title = required(input, "title")?;
    if title.chars().any(char::is_control) || title.contains(['\u{2028}', '\u{2029}']) {
        return Err(anyhow!("INVALID_PARAMS: title must be a single line"));
    }
    let title = normalize_session_title(title).map_err(|e| anyhow!("INVALID_PARAMS: {e}"))?;
    titles::apply(db, id, expected, &title, write)
}

pub(super) fn apply(db: &Database, method: &str, input: &Value) -> Result<Value, JsonRpcError> {
    let write = if method == "session.deriveTitle" {
        titles::Write::Fallback
    } else {
        titles::Write::Summary
    };
    let id = required(input, "id").map_err(plugin_session_rpc_err)?;
    let ok = update(db, id, input, write).map_err(plugin_session_rpc_err)?;
    Ok(json!({ "ok": ok }))
}

pub(super) fn plugin(db: &Database, method: &str, input: &Value) -> Result<Value> {
    plugin_sessions::validate_payload(input)?;
    let id = required(input, "sessionId")?;
    let project = match input.get("projectPath") {
        Some(Value::Null) => None,
        Some(Value::String(path)) if !path.trim().is_empty() => Some(path.as_str()),
        _ => {
            return Err(anyhow!(
                "INVALID_PARAMS: projectPath must be a string or null"
            ))
        }
    };
    if method == "plugin.session.autoTitleContext" {
        return Ok(serde_json::to_value(titles::context(db, id, project)?)?);
    }
    let updated = update(db, id, input, titles::Write::Plugin(project))?;
    Ok(json!({ "updated": updated }))
}
