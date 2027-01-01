//! Project removal: read-only preflight, one durable commit, then file cleanup.
use super::{drop_session_side_data, rpc_err, JsonRpcError};
use crate::{assistant_identity, db, sessions, state::AppState};
use serde_json::{json, Value};

fn internal(error: impl ToString) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

/// The caller holds the host state lock throughout preflight, transaction and
/// cleanup, preventing another RPC from starting a turn or reusing a session.
pub(super) fn remove(st: &mut AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .and_then(db::canonical_project_path)
        .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
    let session_ids = st.db.project_session_ids(&path).map_err(internal)?;
    for id in &session_ids {
        if assistant_identity::is_assistant(&st.db, id).map_err(internal)? {
            return Err(rpc_err(1008, "This project contains a personal assistant; ordinary project removal cannot delete it", "CONFLICT"));
        }
    }
    let group = st
        .db
        .stored_project_group_for_path(&path)
        .map_err(internal)?;
    if group.as_ref().is_some_and(|group| group.roots.len() > 1) {
        return Err(rpc_err(
            1002,
            "project belongs to a multi-folder project group; remove the folder from the group first",
            "INVALID_PARAMS",
        ));
    }
    for id in &session_ids {
        if sessions::session_has_running_turn(&st.db, id).map_err(internal)? {
            return Err(rpc_err(1008, "project has running sessions", "CONFLICT"));
        }
    }

    // Repository methods use this same connection. The RAII transaction covers
    // their writes (including cascades and kv) and rolls back on any error,
    // including a failed COMMIT. None of these methods start a nested transaction.
    let transaction = st.db.conn().unchecked_transaction().map_err(internal)?;
    if let Some(group) = group {
        st.db
            .delete_project_group_record(&group.id)
            .map_err(internal)?;
    }
    let mut deleted_sessions = Vec::new();
    for id in &session_ids {
        if sessions::delete_session_records(&st.db, id).map_err(internal)? {
            deleted_sessions.push(id);
        }
    }
    let removed = st.db.delete_project(&path).map_err(internal)?;
    st.db.delete_project_memory(&path).map_err(internal)?;
    transaction.commit().map_err(internal)?;

    // Filesystem deletion cannot participate in SQLite rollback. Only committed
    // deletions reach the existing transcript and UP-09 scratch cleanup owners.
    for id in &deleted_sessions {
        sessions::cleanup_deleted_session_files(&st.db, id);
        drop_session_side_data(st, id);
    }
    Ok(json!({ "removed": removed, "sessionsRemoved": deleted_sessions.len() }))
}
