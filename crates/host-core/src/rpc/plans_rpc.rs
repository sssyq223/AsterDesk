use super::*;
#[path = "plan_tasks_rpc.rs"]
mod tasks;
pub(super) use tasks::publish_changes;
use tasks::{emit_changed, task_action};

pub(super) async fn handle(
    state: &RequestState<AppState>,
    tx: &mpsc::UnboundedSender<String>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "plans.pending" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let (pending, checkpoint, planning_state, kind) = {
                let crate::state::AppState { db, plans, .. } = &*st;
                let pending = plans
                    .pending_for_session(db, session_id)
                    .map_err(plan_rpc_err)?;
                let checkpoint = session_id
                    .map(|id| plans.checkpoint_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                let planning_state = session_id
                    .map(|id| plans.state_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?;
                // The session's own mode names the contract being authored even
                // when no proposal exists yet (Plan/Goal `planning`).
                let kind = session_id
                    .map(|id| plans.active_kind(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                (pending, checkpoint, planning_state, kind)
            };
            let task_slot = session_id
                .map(|id| st.plans.task_slot(&st.db, id))
                .transpose()
                .map_err(plan_rpc_err)?
                .flatten();
            Ok(json!({
                "taskSlot": task_slot,
                "plans": pending,
                "checkpoint": checkpoint,
                "state": planning_state,
                "kind": kind
            }))
        }
        "plans.enter" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            // Older sidecars only knew Plan; absent means Plan (D198).
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let guard = state.lock().await;
            let st = &*guard;
            let planning_state = {
                let crate::state::AppState { db, plans, .. } = st;
                plans
                    .enter(db, session_id, turn_id, tool_call_id, kind)
                    .map_err(plan_rpc_err)?;
                plans
                    .state_for_session(db, session_id)
                    .map_err(plan_rpc_err)?
            };
            emit_changed(
                st,
                tx,
                json!({
                    "sessionId": session_id,
                    "state": planning_state,
                    "kind": kind,
                }),
            )?;
            Ok(json!({ "ok": true, "state": planning_state, "kind": kind }))
        }
        "plans.submit" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let markdown = params
                .get("markdown")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "markdown required", "INVALID_PARAMS"))?;
            let question = params
                .get("question")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "question required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let guard = state.lock().await;
            let st = &*guard;
            let (proposal, automatic_resolution) = {
                let workspace = resolve_plan_workspace(st, session_id)?;
                let proposal = st
                    .plans
                    .submit(
                        &st.db,
                        crate::plans::PlanSubmitParams {
                            workspace_root: &workspace,
                            session_id,
                            turn_id,
                            tool_call_id,
                            kind,
                            title,
                            markdown,
                            question,
                        },
                    )
                    .map_err(plan_rpc_err)?;
                let session_permission_mode = sessions::session_permission_mode(&st.db, session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .filter(|mode| mode != "inherit");
                let effective_permission_mode = session_permission_mode
                    .or_else(|| {
                        st.db
                            .get_setting("app")
                            .ok()
                            .flatten()
                            .and_then(|settings| {
                                settings
                                    .get("defaultPermissionMode")
                                    .and_then(|value| value.as_str())
                                    .filter(|mode| {
                                        sessions::is_valid_permission_mode(mode)
                                            && *mode != "inherit"
                                    })
                                    .map(str::to_string)
                            })
                    })
                    .unwrap_or_else(|| "ask".into());
                let automatic_resolution =
                    if kind == plans::KIND_GOAL && effective_permission_mode == "auto" {
                        Some(
                            st.plans
                                .resolve(
                                    &st.db,
                                    crate::plans::PlanResolveParams {
                                        workspace_root: Some(&workspace),
                                        proposal_id: &proposal.id,
                                        session_id,
                                        turn_id,
                                        tool_call_id,
                                        version: Some(proposal.version),
                                        action: "approve",
                                        target_permission_mode: Some("auto"),
                                    },
                                )
                                .map_err(plan_rpc_err)?,
                        )
                    } else {
                        None
                    };
                (proposal, automatic_resolution)
            };
            if let Some(resolution) = automatic_resolution {
                emit_changed(
                    st,
                    tx,
                    json!({
                        "sessionId": resolution.proposal.session_id,
                        "state": "inactive",
                        "kind": resolution.proposal.kind,
                        "proposalId": resolution.proposal.id,
                        "proposal": resolution.proposal,
                        "action": resolution.action,
                        "targetPermissionMode": resolution.target_permission_mode,
                        "execution": resolution.execution,
                        "automatic": true
                    }),
                )?;
                return Ok(json!({
                    "status": "approved",
                    "proposal": resolution.proposal,
                    "execution": resolution.execution
                }));
            }
            emit_changed(
                st,
                tx,
                json!({
                    "sessionId": session_id,
                    "state": "awaiting_approval",
                    "kind": proposal.kind,
                    "proposalId": proposal.id,
                    "proposal": proposal
                }),
            )?;
            Ok(json!({ "status": "pending", "proposal": proposal }))
        }
        "plans.resolve" => {
            let proposal_id = params
                .get("proposalId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let action = params.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let version = params.get("version").and_then(|v| v.as_i64());
            let target = params.get("targetPermissionMode").and_then(|v| v.as_str());
            let guard = state.lock().await;
            let st = &*guard;
            let resolution = {
                let workspace = if action == "approve" {
                    resolve_plan_workspace_if_available(st, session_id)?
                } else {
                    None
                };
                st.plans
                    .resolve(
                        &st.db,
                        crate::plans::PlanResolveParams {
                            workspace_root: workspace.as_deref(),
                            proposal_id,
                            session_id,
                            turn_id,
                            tool_call_id,
                            version,
                            action,
                            target_permission_mode: target,
                        },
                    )
                    .map_err(plan_rpc_err)?
            };
            let state_name = if resolution.status == plans::STATUS_APPROVED {
                "inactive"
            } else {
                "planning"
            };
            emit_changed(
                st,
                tx,
                json!({
                    "sessionId": resolution.proposal.session_id,
                    "state": state_name,
                    "kind": resolution.proposal.kind,
                    "proposalId": resolution.proposal.id,
                    "proposal": resolution.proposal,
                    "action": resolution.action,
                    "targetPermissionMode": resolution.target_permission_mode,
                    "execution": resolution.execution
                }),
            )?;
            Ok(json!({
                "ok": true,
                "proposal": resolution.proposal,
                "state": state_name,
                "action": resolution.action,
                "targetPermissionMode": resolution.target_permission_mode,
                "execution": resolution.execution
            }))
        }
        "plans.queuedExecutions" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let executions = st
                .plans
                .queued_executions(&st.db, session_id)
                .map_err(plan_rpc_err)?;
            Ok(json!({ "executions": executions }))
        }
        "plans.claimExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let guard = state.lock().await;
            let st = &*guard;
            let execution = {
                st.plans
                    .claim_execution(&st.db, execution_id)
                    .map_err(plan_rpc_err)?
            };
            emit_changed(
                st,
                tx,
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                }),
            )?;
            Ok(json!({ "execution": execution }))
        }
        "plans.goalProgress" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let progress = {
                let st = state.lock().await;
                if let Some(attempt) = params.get("attempt").and_then(|v| v.as_i64()) {
                    st.plans
                        .record_goal_progress(
                            &st.db,
                            execution_id,
                            params.get("turnId").and_then(|v| v.as_str()).unwrap_or(""),
                            attempt,
                            params.get("outcome").and_then(|v| v.as_str()).unwrap_or(""),
                            params.get("checkpoint").cloned().unwrap_or(Value::Null),
                        )
                        .map_err(plan_rpc_err)?
                } else {
                    st.plans
                        .goal_progress(&st.db, execution_id)
                        .map_err(plan_rpc_err)?
                }
            };
            Ok(progress)
        }
        "plans.claimGoalContinuation" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let attempt = params
                .get("attempt")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| rpc_err(1002, "attempt required", "INVALID_PARAMS"))?;
            let claim = {
                let st = state.lock().await;
                st.plans
                    .claim_goal_continuation(&st.db, execution_id, turn_id, attempt)
                    .map_err(plan_rpc_err)?
            };
            Ok(claim)
        }
        "plans.recordGoalCompletion" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let criteria = params.get("criteria").cloned().unwrap_or(Value::Null);
            let summary = params.get("summary").and_then(|v| v.as_str()).unwrap_or("");
            let execution = {
                let st = state.lock().await;
                st.plans
                    .record_goal_completion(&st.db, execution_id, criteria, summary)
                    .map_err(plan_rpc_err)?
            };
            Ok(json!({ "execution": execution }))
        }
        "plans.finishExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "status required", "INVALID_PARAMS"))?;
            let mut guard = state.lock().await;
            let st = &mut *guard;
            let execution = {
                st.plans
                    .finish_execution(
                        &st.db,
                        execution_id,
                        status,
                        params.get("errorCode").and_then(|v| v.as_str()),
                    )
                    .map_err(plan_rpc_err)?
            };
            st.model_execution_turns.remove(execution_id);
            emit_changed(
                st,
                tx,
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                }),
            )?;
            Ok(json!({ "execution": execution }))
        }
        "plans.abort" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let guard = state.lock().await;
            let st = &*guard;
            let (changed, kind) = {
                let changed = st
                    .plans
                    .abort_session(&st.db, session_id)
                    .map_err(plan_rpc_err)?;
                // Only a session that still exists can name the contract it
                // returns to, and only such a session can have changed here.
                let kind = if changed {
                    st.plans
                        .active_kind(&st.db, session_id)
                        .map_err(plan_rpc_err)?
                } else {
                    None
                };
                (changed, kind)
            };
            if changed {
                let state = if kind.is_some() {
                    "planning"
                } else {
                    "inactive"
                };
                emit_changed(
                    st,
                    tx,
                    json!({ "sessionId": session_id, "state": state, "kind": kind }),
                )?;
            }
            Ok(json!({ "ok": true, "changed": changed }))
        }

        "plans.resumeTask" | "plans.cancelTask" => task_action(state, tx, method, params).await,
        _ => Err(rpc_err(1002, "unknown plans method", "INVALID_PARAMS")),
    }
}
