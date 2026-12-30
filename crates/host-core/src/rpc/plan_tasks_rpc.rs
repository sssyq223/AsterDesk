use super::*;
use rusqlite::{params, OptionalExtension};

/// Drain committed snapshots under the host lock. Rich action payloads are
/// already attached to an exact revision before that lock can be released.
pub(in crate::rpc) fn publish_changes(
    st: &AppState,
    tx: &mpsc::UnboundedSender<String>,
) -> Result<(), JsonRpcError> {
    let changes = st.db.conn().prepare_cached(
        "SELECT seq,task_id,session_id,kind,phase,version,proposal_id,execution_id,released,payload_json
         FROM plan_task_slot_changes ORDER BY seq",
    ).and_then(|mut query| {
        query.query_map([], |r| Ok((r.get::<_, i64>(0)?, plans::PlanTaskSlot {
            id:r.get(1)?,session_id:r.get(2)?,kind:r.get(3)?,phase:r.get(4)?,
            version:r.get(5)?,proposal_id:r.get(6)?,execution_id:r.get(7)?,
        },r.get::<_, bool>(8)?,r.get::<_, Option<String>>(9)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()
    }).map_err(plan_rpc_err)?;
    for (seq, slot, released, detail) in changes {
        let mut payload = if let Some(detail) = detail {
            serde_json::from_str::<Value>(&detail).map_err(plan_rpc_err)?
        } else {
            let state = if released {
                "inactive"
            } else {
                match slot.phase.as_str() {
                    "planning" => "planning",
                    "awaiting_approval" => "awaiting_approval",
                    _ => "inactive",
                }
            };
            json!({"sessionId":slot.session_id,"kind":slot.kind,"state":state,"proposalId":slot.proposal_id})
        };
        payload["taskSlot"] = if released { Value::Null } else { json!(slot) };
        let message = json!({"jsonrpc":"2.0","method":"plans.changed","params":payload});
        if tx.send(format!("{}\n", message)).is_err() {
            // Keep the complete payload for the next connected RPC boundary.
            return Ok(());
        }
        st.db
            .conn()
            .execute(
                "DELETE FROM plan_task_slot_changes WHERE seq=?1",
                params![seq],
            )
            .map_err(plan_rpc_err)?;
    }
    Ok(())
}

/// Must run in the same lock scope as the mutation. Do not await between the
/// mutation, revision capture and attachment of its complete legacy payload.
pub(super) fn emit_changed(
    st: &AppState,
    tx: &mpsc::UnboundedSender<String>,
    payload: Value,
) -> Result<(), JsonRpcError> {
    let session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1000, "missing plan notification session", "PLAN_INTERNAL"))?;
    let proposal_id = payload.get("proposalId").and_then(Value::as_str);
    let execution_id = payload
        .get("execution")
        .and_then(|v| v.get("id"))
        .and_then(Value::as_str);
    let task_id = payload.get("taskId").and_then(Value::as_str);
    let current = plans::task_slot::read(st.db.conn(), session_id).map_err(plan_rpc_err)?;
    let key: Option<(i64, String, i64)> = if let Some(slot) = current {
        // A terminal report for an older attempt must never decorate a newer
        // task's event, even when the report itself is an idempotent success.
        if proposal_id.is_some_and(|id| slot.proposal_id.as_deref() != Some(id))
            || execution_id.is_some_and(|id| slot.execution_id.as_deref() != Some(id))
            || task_id.is_some_and(|id| slot.id != id)
        {
            return publish_changes(st, tx);
        }
        st.db
            .conn()
            .query_row(
                "SELECT seq,task_id,version FROM plan_task_slot_changes
             WHERE task_id=?1 AND version=?2 AND released=0",
                params![slot.id, slot.version],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(plan_rpc_err)?
    } else if execution_id.is_some() || task_id.is_some() {
        st.db
            .conn()
            .query_row(
                "SELECT seq,task_id,version FROM plan_task_slot_changes
             WHERE session_id=?1 AND released=1
               AND (?2 IS NULL OR execution_id=?2) AND (?3 IS NULL OR task_id=?3)
             ORDER BY seq DESC LIMIT 1",
                params![session_id, execution_id, task_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(plan_rpc_err)?
    } else {
        None
    };
    if let Some((seq, task_id, version)) = key {
        st.db.conn().execute(
            "UPDATE plan_task_slot_changes SET payload_json=?1 WHERE seq=?2 AND task_id=?3 AND version=?4",
            params![payload.to_string(),seq,task_id,version],
        ).map_err(plan_rpc_err)?;
    }
    publish_changes(st, tx)
}

pub(super) async fn task_action(
    state: &RequestState<AppState>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let required = |key: &str| {
        params
            .get(key)
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| rpc_err(1002, format!("{key} required"), "INVALID_PARAMS"))
    };
    let session_id = required("sessionId")?;
    let task_id = required("taskId")?;
    let version = params
        .get("version")
        .and_then(Value::as_i64)
        .filter(|v| *v > 0)
        .ok_or_else(|| rpc_err(1002, "positive version required", "INVALID_PARAMS"))?;
    let st = state.lock().await;
    let execution = if method == "plans.resumeTask" {
        let root = resolve_plan_workspace_if_available(&st, session_id)?;
        st.plans
            .resume_task(&st.db, root.as_deref(), session_id, task_id, version)
            .map_err(plan_rpc_err)?
    } else {
        st.plans
            .cancel_task(&st.db, session_id, task_id, version)
            .map_err(plan_rpc_err)?;
        None
    };
    let slot = st
        .plans
        .task_slot(&st.db, session_id)
        .map_err(plan_rpc_err)?;
    let planning_state = st
        .plans
        .state_for_session(&st.db, session_id)
        .map_err(plan_rpc_err)?;
    let kind = st
        .plans
        .active_kind(&st.db, session_id)
        .map_err(plan_rpc_err)?;
    emit_changed(
        &st,
        tx,
        json!({"sessionId":session_id,"taskId":task_id,"taskSlot":slot,
        "state":planning_state,"kind":kind,"execution":execution}),
    )?;
    let mut response = json!({"ok":true,"taskSlot":slot});
    if let Some(execution) = execution {
        response["execution"] = json!(execution);
    }
    Ok(response)
}

#[cfg(test)]
#[path = "plan_tasks_rpc_tests.rs"]
mod tests;
