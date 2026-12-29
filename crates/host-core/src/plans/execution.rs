use super::*;

const GOAL_MAX_CONTINUATIONS: i64 = 8;
const GOAL_MAX_CONSECUTIVE_NO_PROGRESS: i64 = 3;
const GOAL_MAX_CONSECUTIVE_FAILURES: i64 = 3;

pub(crate) fn execution_from_proposal(proposal: &PlanProposal) -> Result<Option<PlanExecution>> {
    let (Some(id), Some(state), Some(artifact), Some(target_permission_mode)) = (
        proposal.execution_id.clone(),
        proposal.execution_state.clone(),
        proposal.artifact.clone(),
        proposal.target_permission_mode.clone(),
    ) else {
        return Ok(None);
    };
    Ok(Some(PlanExecution {
        id,
        proposal_id: proposal.id.clone(),
        session_id: proposal.session_id.clone(),
        kind: proposal.kind.clone(),
        plan: proposal.plan.clone(),
        title: proposal.title.clone(),
        question: proposal.question.clone(),
        artifact,
        target_permission_mode,
        state,
    }))
}

pub(crate) fn resolution_from_proposal(proposal: PlanProposal) -> Result<PlanResolution> {
    let execution = execution_from_proposal(&proposal)?;
    Ok(PlanResolution {
        status: proposal.status.clone(),
        action: proposal.action.clone(),
        target_permission_mode: proposal.target_permission_mode.clone(),
        execution,
        proposal,
    })
}

/// Prevent renderer configuration calls from bypassing durable Plan work.
/// Every persisted configuration change is blocked while its session has an
/// active or pending Plan operation.
impl PlanManager {
    /// Read the durable per-execution Goal progress ledger. The ledger is kept
    /// in audit_log so it survives a sidecar restart without adding another
    /// process-owned copy of Goal state.
    pub fn goal_progress(&self, db: &Database, execution_id: &str) -> Result<Value> {
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        if current.kind != KIND_GOAL {
            return Err(plan_error("PLAN_KIND_MISMATCH"));
        }
        self.goal_progress_state(db, execution_id)
    }

    /// Record one idempotent Goal turn outcome and return the host-owned
    /// continuation decision. `attempt` is the runtime's monotonic turn
    /// number for this approved execution; retrying the same RPC does not
    /// increment the ledger twice.
    pub fn record_goal_progress(
        &self,
        db: &Database,
        execution_id: &str,
        turn_id: &str,
        attempt: i64,
        outcome: &str,
        checkpoint: Value,
    ) -> Result<Value> {
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        if current.kind != KIND_GOAL {
            return Err(plan_error("PLAN_KIND_MISMATCH"));
        }
        if !matches!(
            current.execution_state.as_deref(),
            Some(EXECUTION_QUEUED) | Some(EXECUTION_RUNNING)
        ) {
            return Err(plan_error("PLAN_EXECUTION_STALE"));
        }
        if attempt < 1 || turn_id.trim().is_empty() {
            return Err(plan_error("GOAL_PROGRESS_INVALID"));
        }
        if !matches!(
            outcome,
            "progress" | "no_progress" | "failure" | "verified_wait"
        ) {
            return Err(plan_error("GOAL_PROGRESS_INVALID"));
        }

        let mut progress_rows = db
            .conn()
            .prepare_cached("SELECT payload_json FROM audit_log WHERE kind = 'goal_progress'")?;
        let already_recorded = progress_rows
            .query_map([], |row| row.get::<_, String>(0))?
            .filter_map(|row| row.ok())
            .filter_map(|payload| serde_json::from_str::<Value>(&payload).ok())
            .any(|value| {
                value.get("executionId").and_then(Value::as_str) == Some(execution_id)
                    && value.get("attempt").and_then(Value::as_i64) == Some(attempt)
            });
        if !already_recorded {
            let previous = self.goal_progress_state(db, execution_id)?;
            let previous_continuations = previous
                .get("continuationCount")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let previous_no_progress = previous
                .get("consecutiveNoProgress")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let previous_failures = previous
                .get("consecutiveFailures")
                .and_then(Value::as_i64)
                .unwrap_or(0);
            let continuation_count = previous_continuations.max(attempt);
            let consecutive_no_progress = if outcome == "no_progress" {
                previous_no_progress + 1
            } else {
                0
            };
            let consecutive_failures = if outcome == "failure" {
                previous_failures + 1
            } else {
                0
            };
            let tx = db.conn().unchecked_transaction()?;
            audit::append_tx(
                &tx,
                "goal_progress",
                Some(&current.session_id),
                json!({
                    "executionId": execution_id,
                    "proposalId": current.id,
                    "sessionId": current.session_id,
                    "turnId": turn_id,
                    "attempt": attempt,
                    "outcome": outcome,
                    "continuationCount": continuation_count,
                    "consecutiveNoProgress": consecutive_no_progress,
                    "consecutiveFailures": consecutive_failures,
                    "checkpoint": checkpoint,
                }),
            )?;
            tx.commit()?;
        }
        self.goal_progress_state(db, execution_id)
    }

    /// Claim the right to issue one autonomous continuation. Host-core is the
    /// serialization point, so two sidecars racing for the same execution and
    /// attempt cannot both start a provider request. A retry from the same
    /// turn identity is idempotent and receives the original admission.
    pub fn claim_goal_continuation(
        &self,
        db: &Database,
        execution_id: &str,
        turn_id: &str,
        attempt: i64,
    ) -> Result<Value> {
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        if current.kind != KIND_GOAL {
            return Err(plan_error("PLAN_KIND_MISMATCH"));
        }
        if !matches!(
            current.execution_state.as_deref(),
            Some(EXECUTION_QUEUED) | Some(EXECUTION_RUNNING)
        ) || attempt < 1
            || turn_id.trim().is_empty()
        {
            return Err(plan_error("GOAL_PROGRESS_INVALID"));
        }

        let mut claims = db.conn().prepare_cached(
            "SELECT payload_json FROM audit_log WHERE kind = 'goal_continuation_claim'",
        )?;
        for row in claims.query_map([], |row| row.get::<_, String>(0))? {
            let payload = row?;
            let Ok(value) = serde_json::from_str::<Value>(&payload) else {
                continue;
            };
            if value.get("executionId").and_then(Value::as_str) != Some(execution_id)
                || value.get("attempt").and_then(Value::as_i64) != Some(attempt)
            {
                continue;
            }
            let mut state = self.goal_progress_state(db, execution_id)?;
            let owner = value.get("turnId").and_then(Value::as_str);
            let admitted = owner == Some(turn_id);
            state["admitted"] = json!(admitted);
            if !admitted {
                state["stopReason"] = json!("continuation_claim_conflict");
            }
            return Ok(state);
        }

        let mut state = self.goal_progress_state(db, execution_id)?;
        if state.get("allowContinuation").and_then(Value::as_bool) != Some(true) {
            state["admitted"] = json!(false);
            return Ok(state);
        }
        let tx = db.conn().unchecked_transaction()?;
        audit::append_tx(
            &tx,
            "goal_continuation_claim",
            Some(&current.session_id),
            json!({
                "executionId": execution_id,
                "proposalId": current.id,
                "sessionId": current.session_id,
                "turnId": turn_id,
                "attempt": attempt,
            }),
        )?;
        tx.commit()?;
        state["admitted"] = json!(true);
        Ok(state)
    }

    fn goal_progress_state(&self, db: &Database, execution_id: &str) -> Result<Value> {
        let execution_ids: std::collections::HashSet<String> = db
            .conn()
            .prepare_cached(
                "SELECT p.execution_id FROM plan_approvals p
             JOIN plan_task_proposals history ON history.proposal_id=p.request_id
             JOIN plan_task_proposals current ON current.task_id=history.task_id
             JOIN plan_approvals c ON c.request_id=current.proposal_id
             WHERE c.execution_id=?1 AND p.execution_id IS NOT NULL
             UNION SELECT ?1",
            )?
            .query_map(params![execution_id], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut stmt = db.conn().prepare_cached(
            "SELECT payload_json FROM audit_log
             WHERE kind = 'goal_progress'
             ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut continuation_count = 0i64;
        let mut consecutive_no_progress = 0i64;
        let mut consecutive_failures = 0i64;
        let mut last_turn_id = None;
        let mut last_checkpoint = Value::Null;
        for row in rows {
            let payload = row?;
            let Ok(value) = serde_json::from_str::<Value>(&payload) else {
                continue;
            };
            if !value
                .get("executionId")
                .and_then(Value::as_str)
                .is_some_and(|id| execution_ids.contains(id))
            {
                continue;
            }
            continuation_count = continuation_count.max(
                value
                    .get("continuationCount")
                    .and_then(Value::as_i64)
                    .unwrap_or(0),
            );
            consecutive_no_progress = value
                .get("consecutiveNoProgress")
                .and_then(Value::as_i64)
                .unwrap_or(consecutive_no_progress);
            consecutive_failures = value
                .get("consecutiveFailures")
                .and_then(Value::as_i64)
                .unwrap_or(consecutive_failures);
            last_turn_id = value
                .get("turnId")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or(last_turn_id);
            if let Some(checkpoint) = value.get("checkpoint") {
                last_checkpoint = checkpoint.clone();
            }
        }
        // The eighth continuation is still admitted. The next boundary is the
        // one that reports the exhausted budget, matching the runtime's
        // existing `count < MAX` admission check.
        let stop_reason = if continuation_count > GOAL_MAX_CONTINUATIONS {
            Some("continuation_budget_exhausted")
        } else if consecutive_no_progress >= GOAL_MAX_CONSECUTIVE_NO_PROGRESS {
            Some("no_progress_threshold_reached")
        } else if consecutive_failures >= GOAL_MAX_CONSECUTIVE_FAILURES {
            Some("execution_failure_threshold_reached")
        } else {
            None
        };
        Ok(json!({
            "executionId": execution_id,
            "continuationCount": continuation_count,
            "consecutiveNoProgress": consecutive_no_progress,
            "consecutiveFailures": consecutive_failures,
            "allowContinuation": stop_reason.is_none(),
            "stopReason": stop_reason,
            "lastTurnId": last_turn_id,
            "checkpoint": last_checkpoint,
        }))
    }

    /// Persist the accepted completion audit before a Goal can be finalized.
    /// The audit log is durable and idempotent by execution id, so a renderer,
    /// sidecar, or Main-process retry cannot create duplicate completion state.
    pub fn record_goal_completion(
        &self,
        db: &Database,
        execution_id: &str,
        criteria: Value,
        summary: &str,
    ) -> Result<PlanExecution> {
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        if current.kind != KIND_GOAL {
            return Err(plan_error("PLAN_KIND_MISMATCH"));
        }
        let Some(criteria_items) = criteria.as_array() else {
            return Err(plan_error("GOAL_COMPLETION_AUDIT_INVALID"));
        };
        if criteria_items.is_empty() || summary.trim().is_empty() {
            return Err(plan_error("GOAL_COMPLETION_AUDIT_INVALID"));
        }
        let mut criterion_ids = std::collections::HashSet::new();
        if criteria_items.iter().any(|item| {
            let Some(record) = item.as_object() else {
                return true;
            };
            let id = record
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let status = record.get("status").and_then(Value::as_str).unwrap_or("");
            let evidence = record
                .get("evidence")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            id.is_empty()
                || status != "met"
                || evidence.is_empty()
                || !criterion_ids.insert(id.to_ascii_lowercase())
        }) {
            return Err(plan_error("GOAL_COMPLETION_AUDIT_INVALID"));
        }
        let recorded = self.goal_completion_recorded(db, execution_id)?;
        if !recorded {
            if !matches!(
                current.execution_state.as_deref(),
                Some(EXECUTION_QUEUED) | Some(EXECUTION_RUNNING)
            ) {
                return Err(plan_error("PLAN_EXECUTION_STALE"));
            }
            audit::append(
                db,
                "goal_completion_audit",
                Some(&current.session_id),
                json!({
                    "proposalId": current.id,
                    "sessionId": current.session_id,
                    "executionId": execution_id,
                    "criteria": criteria,
                    "summary": summary.trim(),
                }),
            )?;
        }
        let proposal =
            get_proposal(db, &current.id)?.ok_or_else(|| plan_error("PLAN_NOT_FOUND"))?;
        execution_from_proposal(&proposal)?.ok_or_else(|| plan_error("PLAN_EXECUTION_NOT_FOUND"))
    }

    fn goal_completion_recorded(&self, db: &Database, execution_id: &str) -> Result<bool> {
        let mut stmt = db.conn().prepare_cached(
            "SELECT payload_json FROM audit_log WHERE kind = 'goal_completion_audit'",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for row in rows {
            let payload = row?;
            let Ok(value) = serde_json::from_str::<Value>(&payload) else {
                continue;
            };
            if value.get("executionId").and_then(Value::as_str) == Some(execution_id) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn queued_executions(
        &self,
        db: &Database,
        session_id: Option<&str>,
    ) -> Result<Vec<PlanExecution>> {
        let sql = format!(
            "SELECT {PROPOSAL_COLUMNS}
         FROM plan_approvals
         WHERE execution_state = 'queued'
           AND (?1 IS NULL OR session_id = ?1)
         ORDER BY created_at ASC"
        );
        let mut stmt = db.conn().prepare_cached(&sql)?;
        let rows = stmt.query_map(params![session_id], proposal_from_row)?;
        let mut executions = Vec::new();
        for row in rows {
            let proposal = row?;
            if let Some(execution) = execution_from_proposal(&proposal)? {
                executions.push(execution);
            }
        }
        Ok(executions)
    }

    pub fn claim_execution(&self, db: &Database, execution_id: &str) -> Result<PlanExecution> {
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        crate::assistant_identity::require_executor(db, &current.session_id)?;
        if current.execution_state.as_deref() != Some(EXECUTION_QUEUED) {
            return Err(plan_error("PLAN_EXECUTION_STALE"));
        }
        let now = now_ms();
        let tx = db.conn().unchecked_transaction()?;
        let slot = task_slot::owner(&tx, &current)?;
        if slot.phase != "queued" {
            return Err(plan_error("TASK_SLOT_STALE"));
        }
        let changed = tx
            .prepare_cached(
                "UPDATE plan_approvals
             SET execution_state = 'running', updated_at = ?1, version = version + 1
             WHERE execution_id = ?2 AND execution_state = 'queued' AND version = ?3",
            )?
            .execute(params![now, execution_id, current.version])?;
        if changed != 1 {
            return Err(plan_error("PLAN_EXECUTION_STALE"));
        }
        task_slot::update(&tx, &slot, "running", Some(&current.id), Some(execution_id))?;
        audit::append_tx(
            &tx,
            "plan_execution_claimed",
            Some(&current.session_id),
            json!({
                "proposalId": current.id,
                "sessionId": current.session_id,
                "executionId": execution_id,
                "state": EXECUTION_RUNNING,
            }),
        )?;
        tx.commit()?;
        let proposal =
            get_proposal(db, &current.id)?.ok_or_else(|| plan_error("PLAN_NOT_FOUND"))?;
        execution_from_proposal(&proposal)?.ok_or_else(|| plan_error("PLAN_EXECUTION_NOT_FOUND"))
    }

    pub fn finish_execution(
        &self,
        db: &Database,
        execution_id: &str,
        status: &str,
        error_code: Option<&str>,
    ) -> Result<PlanExecution> {
        if !matches!(status, EXECUTION_COMPLETED | EXECUTION_INTERRUPTED) {
            return Err(plan_error("PLAN_EXECUTION_STATUS_INVALID"));
        }
        let Some(current) = self.proposal_for_execution(db, execution_id)? else {
            return Err(plan_error("PLAN_EXECUTION_NOT_FOUND"));
        };
        if matches!(
            current.execution_state.as_deref(),
            Some(EXECUTION_COMPLETED) | Some(EXECUTION_INTERRUPTED)
        ) {
            if current.execution_state.as_deref() == Some(status) {
                return execution_from_proposal(&current)?
                    .ok_or_else(|| plan_error("PLAN_EXECUTION_NOT_FOUND"));
            }
            return Err(plan_error("PLAN_EXECUTION_CONFLICT"));
        }
        if !matches!(
            current.execution_state.as_deref(),
            Some(EXECUTION_QUEUED) | Some(EXECUTION_RUNNING)
        ) {
            return Err(plan_error("PLAN_EXECUTION_STALE"));
        }
        if current.kind == KIND_GOAL
            && status == EXECUTION_COMPLETED
            && !self.goal_completion_recorded(db, execution_id)?
        {
            return Err(plan_error("GOAL_COMPLETION_REQUIRED"));
        }
        let now = now_ms();
        let stored_error = (status == EXECUTION_INTERRUPTED)
            .then(|| error_code.unwrap_or("PLAN_EXECUTION_INTERRUPTED"));
        let tx = db.conn().unchecked_transaction()?;
        let slot = task_slot::owner(&tx, &current)?;
        if !matches!(slot.phase.as_str(), "queued" | "running") {
            return Err(plan_error("TASK_SLOT_STALE"));
        }
        let changed = tx
            .prepare_cached(
                "UPDATE plan_approvals
             SET execution_state = ?1, updated_at = ?2, version = version + 1,
                 error_code = ?3
             WHERE execution_id = ?4
               AND execution_state IN ('queued', 'running') AND version = ?5",
            )?
            .execute(params![
                status,
                now,
                stored_error,
                execution_id,
                current.version
            ])?;
        if changed != 1 {
            return Err(plan_error("PLAN_EXECUTION_STALE"));
        }
        if status == EXECUTION_COMPLETED {
            task_slot::release(&tx, &slot, "completed")?;
        } else {
            task_slot::update(
                &tx,
                &slot,
                "interrupted",
                Some(&current.id),
                Some(execution_id),
            )?;
        }
        audit::append_tx(
            &tx,
            "plan_execution_finished",
            Some(&current.session_id),
            json!({
                "proposalId": current.id,
                "sessionId": current.session_id,
                "executionId": execution_id,
                "state": status,
                "errorCode": stored_error,
            }),
        )?;
        tx.commit()?;
        let proposal =
            get_proposal(db, &current.id)?.ok_or_else(|| plan_error("PLAN_NOT_FOUND"))?;
        execution_from_proposal(&proposal)?.ok_or_else(|| plan_error("PLAN_EXECUTION_NOT_FOUND"))
    }

    fn proposal_for_execution(
        &self,
        db: &Database,
        execution_id: &str,
    ) -> Result<Option<PlanProposal>> {
        let sql = format!("SELECT {PROPOSAL_COLUMNS} FROM plan_approvals WHERE execution_id = ?1");
        Ok(db
            .conn()
            .prepare_cached(&sql)?
            .query_row(params![execution_id], proposal_from_row)
            .optional()?)
    }
}
