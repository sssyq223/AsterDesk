//! Narrow model preferences: never mutate the active turn or its execution policy.
use super::{plan_rpc_err, rpc_err, thinking_level_param, JsonRpcError};
use crate::{plans, sessions, state::AppState};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn internal(error: impl ToString) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}
fn blocked() -> JsonRpcError {
    plan_rpc_err("PLAN_CONFIGURATION_BLOCKED")
}

/// Executions must have been claimed by the existing approval flow before admission.
pub(super) fn validate_execution(
    st: &AppState,
    session: &str,
    execution: &str,
) -> Result<(), JsonRpcError> {
    let valid: bool = st.db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id = ?1 AND execution_id = ?2 AND execution_state = 'running')",
        params![session, execution], |row| row.get(0),
    ).map_err(internal)?;
    if !valid {
        return Err(blocked());
    }
    Ok(())
}

/// Cleanup follows durable deletion; build the live set before mutating process state.
pub(super) fn prune_admissions(st: &mut AppState) -> Result<(), JsonRpcError> {
    let live: std::collections::HashSet<String> = {
        let mut statement = st
            .db
            .conn()
            .prepare_cached("SELECT id FROM turns WHERE status = 'running'")
            .map_err(internal)?;
        let rows = statement
            .query_map([], |row| row.get(0))
            .map_err(internal)?;
        rows.collect::<rusqlite::Result<_>>().map_err(internal)?
    };
    st.model_execution_turns
        .retain(|_, turn| live.contains(turn));
    Ok(())
}

pub(super) fn configure(st: &AppState, input: &Value) -> Result<Value, JsonRpcError> {
    let object = input
        .as_object()
        .ok_or_else(|| rpc_err(1002, "model-only configuration required", "INVALID_PARAMS"))?;
    if object.keys().any(|key| {
        !matches!(
            key.as_str(),
            "id" | "providerId" | "modelId" | "thinkingLevel" | "turnId" | "executionId"
        )
    }) {
        return Err(rpc_err(
            1002,
            "model-only configuration required",
            "INVALID_PARAMS",
        ));
    }
    let required = |key: &str| {
        input
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .ok_or_else(|| rpc_err(1002, format!("{key} required"), "INVALID_PARAMS"))
    };
    let id = required("id")?;
    let provider = required("providerId")?;
    let model = required("modelId")?;
    let thinking = thinking_level_param(input)?;
    if sessions::get_session_summary(&st.db, id)
        .map_err(internal)?
        .is_none()
    {
        return Err(rpc_err(1007, "session not found", "NOT_FOUND"));
    }
    let running: Option<String> = st
        .db
        .conn()
        .query_row(
            "SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(internal)?;
    let turn = input.get("turnId").and_then(Value::as_str);
    if running.as_deref() != turn {
        return Err(rpc_err(
            1008,
            "MODEL_SELECTION_TURN_STALE",
            "MODEL_SELECTION_TURN_STALE",
        ));
    }
    plans::expire_pending_approvals(&st.db).map_err(internal)?;
    let approval_blocked: bool = st.db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM plan_approvals WHERE session_id = ?1 AND (status = 'pending' OR execution_state = 'queued'))",
        [id], |row| row.get(0),
    ).map_err(internal)?;
    if approval_blocked {
        return Err(blocked());
    }
    let executions: Vec<String> = {
        let mut statement = st.db.conn().prepare_cached(
            "SELECT execution_id FROM plan_approvals WHERE session_id = ?1 AND execution_state = 'running'",
        ).map_err(internal)?;
        let rows = statement
            .query_map([id], |row| row.get(0))
            .map_err(internal)?;
        rows.collect::<rusqlite::Result<_>>().map_err(internal)?
    };
    if !executions.is_empty() {
        let execution = input
            .get("executionId")
            .and_then(Value::as_str)
            .ok_or_else(blocked)?;
        let owned = turn.is_some_and(|turn| {
            st.model_execution_turns
                .get(execution)
                .is_some_and(|owned| owned == turn)
        });
        if !owned || executions.iter().any(|id| id != execution) {
            return Err(blocked());
        }
    }
    // Existing columns and semantics; policy, mode snapshots and turn rows stay pinned.
    st.db.conn().execute(
        "UPDATE sessions SET provider_id = ?2, model_id = ?3, thinking_level = COALESCE(?4, thinking_level), updated_at = ?5 WHERE id = ?1",
        params![id, provider, model, thinking, chrono::Utc::now().timestamp()],
    ).map_err(internal)?;
    let session = sessions::get_session_summary(&st.db, id).map_err(internal)?;
    Ok(json!({ "session": session }))
}

#[cfg(test)]
mod model_configuration_tests;
