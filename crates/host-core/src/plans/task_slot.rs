use super::*;
use rusqlite::Connection;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanTaskSlot {
    pub id: String,
    pub session_id: String,
    pub kind: String,
    pub phase: String,
    pub version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_id: Option<String>,
}

impl PlanTaskSlot {
    pub(crate) fn check_mode(&self, current: &str, requested: &str) -> Result<()> {
        // A restart preserves draft mode. Chat may leave it without releasing
        // the interrupted task; only Resume may re-enter its planning mode.
        let allowed = if self.phase == "interrupted" {
            requested == "agent"
        } else {
            requested == current && (requested == "agent" || requested == self.kind)
        };
        if !allowed {
            return Err(plan_error("TASK_SLOT_OCCUPIED"));
        }
        Ok(())
    }
}

pub(crate) fn read(conn: &Connection, session_id: &str) -> Result<Option<PlanTaskSlot>> {
    Ok(conn
        .query_row(
            "SELECT id,session_id,kind,phase,version,proposal_id,execution_id
         FROM plan_task_slots WHERE session_id=?1 AND released_at IS NULL",
            params![session_id],
            |r| {
                Ok(PlanTaskSlot {
                    id: r.get(0)?,
                    session_id: r.get(1)?,
                    kind: r.get(2)?,
                    phase: r.get(3)?,
                    version: r.get(4)?,
                    proposal_id: r.get(5)?,
                    execution_id: r.get(6)?,
                })
            },
        )
        .optional()?)
}

pub(crate) fn acquire(conn: &Connection, session_id: &str, kind: &str) -> Result<()> {
    if read(conn, session_id)?.is_some() {
        return Err(plan_error("TASK_SLOT_OCCUPIED"));
    }
    if normalize_kind(kind).is_none() {
        return Err(plan_error("PLAN_INVALID_ARGUMENT"));
    }
    conn.execute(
        "INSERT INTO plan_task_slots(id,session_id,kind,phase,created_at,updated_at)
        VALUES (?1,?2,?3,'planning',?4,?4)",
        params![Uuid::new_v4().to_string(), session_id, kind, now_ms()],
    )?;
    Ok(())
}

pub(crate) fn require_planning(
    conn: &Connection,
    session_id: &str,
    kind: &str,
) -> Result<PlanTaskSlot> {
    let slot = read(conn, session_id)?.ok_or_else(|| plan_error("TASK_SLOT_NOT_FOUND"))?;
    if slot.kind != kind || slot.phase != "planning" {
        return Err(plan_error("TASK_SLOT_OCCUPIED"));
    }
    Ok(slot)
}

pub(crate) fn bind_proposal(
    conn: &Connection,
    slot: &PlanTaskSlot,
    proposal_id: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO plan_task_proposals(proposal_id,task_id) VALUES (?1,?2)",
        params![proposal_id, slot.id],
    )?;
    update(conn, slot, "awaiting_approval", Some(proposal_id), None)
}

pub(crate) fn update(
    conn: &Connection,
    slot: &PlanTaskSlot,
    phase: &str,
    proposal: Option<&str>,
    execution: Option<&str>,
) -> Result<()> {
    let n = conn.execute("UPDATE plan_task_slots SET phase=?1,proposal_id=?2,execution_id=?3,
        version=version+1,updated_at=?4 WHERE id=?5 AND session_id=?6 AND version=?7 AND released_at IS NULL",
        params![phase,proposal,execution,now_ms(),slot.id,slot.session_id,slot.version])?;
    if n != 1 {
        return Err(plan_error("TASK_SLOT_STALE"));
    }
    Ok(())
}

pub(crate) fn owner(conn: &Connection, proposal: &PlanProposal) -> Result<PlanTaskSlot> {
    let slot =
        read(conn, &proposal.session_id)?.ok_or_else(|| plan_error("TASK_SLOT_NOT_FOUND"))?;
    if slot.proposal_id.as_deref() != Some(&proposal.id)
        || slot.execution_id != proposal.execution_id
    {
        return Err(plan_error("TASK_SLOT_STALE"));
    }
    Ok(slot)
}

pub(crate) fn release(conn: &Connection, slot: &PlanTaskSlot, reason: &str) -> Result<()> {
    let n = conn.execute("UPDATE plan_task_slots SET released_at=?1,release_reason=?2,
        updated_at=?1,version=version+1 WHERE id=?3 AND session_id=?4 AND version=?5 AND released_at IS NULL",
        params![now_ms(),reason,slot.id,slot.session_id,slot.version])?;
    if n != 1 {
        return Err(plan_error("TASK_SLOT_STALE"));
    }
    Ok(())
}

/// Called in the same transaction that settles a failed/stopped turn or abort.
/// Approval/execution history is retained; no old queue survives interruption.
pub(crate) fn interrupt(conn: &Connection, session_id: &str) -> Result<bool> {
    let Some(slot) = read(conn, session_id)? else {
        return Ok(false);
    };
    if slot.phase == "interrupted" {
        return Ok(false);
    }
    conn.execute("UPDATE plan_approvals SET status=CASE WHEN status='pending' THEN 'interrupted' ELSE status END,
        execution_state=CASE WHEN execution_state IN ('queued','running') THEN 'interrupted' ELSE execution_state END,
        resolved_at=CASE WHEN status='pending' THEN ?1 ELSE resolved_at END,
        error_code=CASE WHEN status='pending' THEN 'PLAN_APPROVAL_INTERRUPTED' ELSE 'PLAN_EXECUTION_INTERRUPTED' END,
        updated_at=?1,version=version+1 WHERE request_id=?2 AND (status='pending' OR execution_state IN ('queued','running'))",
        params![now_ms(),slot.proposal_id])?;
    conn.execute(
        "UPDATE sessions SET mode='agent',updated_at=?1 WHERE id=?2 AND mode IN ('plan','goal')",
        params![now_ms(), session_id],
    )?;
    update(
        conn,
        &slot,
        "interrupted",
        slot.proposal_id.as_deref(),
        slot.execution_id.as_deref(),
    )?;
    Ok(true)
}

fn idle(conn: &Connection, session_id: &str) -> Result<()> {
    let busy: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running')
        OR EXISTS(SELECT 1 FROM plan_approvals WHERE session_id=?1 AND execution_state IN ('queued','running'))",
        params![session_id],|r|r.get(0))?;
    if busy {
        return Err(plan_error("TASK_SLOT_BUSY"));
    }
    Ok(())
}

fn checked(
    conn: &Connection,
    session_id: &str,
    task_id: &str,
    version: i64,
) -> Result<PlanTaskSlot> {
    let available: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM available_sessions WHERE id=?1)",
        params![session_id],
        |r| r.get(0),
    )?;
    if !available {
        return Err(plan_error("PLAN_SESSION_NOT_FOUND"));
    }
    let slot = read(conn, session_id)?.ok_or_else(|| plan_error("TASK_SLOT_NOT_FOUND"))?;
    if slot.id != task_id || slot.version != version {
        return Err(plan_error("TASK_SLOT_STALE"));
    }
    idle(conn, session_id)?;
    Ok(slot)
}

impl PlanManager {
    pub fn task_slot(&self, db: &Database, session_id: &str) -> Result<Option<PlanTaskSlot>> {
        expire_pending_approvals(db)?;
        read(db.conn(), session_id)
    }

    pub fn cancel_task(
        &self,
        db: &Database,
        session_id: &str,
        task_id: &str,
        version: i64,
    ) -> Result<()> {
        let tx = db.conn().unchecked_transaction()?;
        let slot = checked(&tx, session_id, task_id, version)?;
        tx.execute(
            "UPDATE plan_approvals SET status='interrupted',resolved_at=?1,updated_at=?1,
            error_code='TASK_CANCELLED',version=version+1 WHERE request_id=?2 AND status='pending'",
            params![now_ms(), slot.proposal_id],
        )?;
        // Terminal checkpoint remains visibly cancelled, including approved attempts.
        tx.execute(
            "UPDATE plan_approvals SET error_code='TASK_CANCELLED',updated_at=?1,version=version+1
            WHERE request_id=?2 AND status!='pending'",
            params![now_ms(), slot.proposal_id],
        )?;
        tx.execute(
            "UPDATE sessions SET mode='agent',updated_at=?1 WHERE id=?2",
            params![now_ms(), session_id],
        )?;
        release(&tx, &slot, "cancelled")?;
        audit::append_tx(
            &tx,
            "plan_task_cancelled",
            Some(session_id),
            json!({"taskId":task_id,"kind":slot.kind,"proposalId":slot.proposal_id,"executionId":slot.execution_id}),
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn resume_task(
        &self,
        db: &Database,
        workspace_root: Option<&Path>,
        session_id: &str,
        task_id: &str,
        version: i64,
    ) -> Result<Option<PlanExecution>> {
        crate::assistant_identity::require_executor(db, session_id)?;
        let tx = db.conn().unchecked_transaction()?;
        let slot = checked(&tx, session_id, task_id, version)?;
        if slot.phase != "interrupted" {
            return Err(plan_error("TASK_SLOT_NOT_INTERRUPTED"));
        }
        let proposal = slot
            .proposal_id
            .as_deref()
            .map(|id| get_proposal(db, id))
            .transpose()?
            .flatten();
        let mut execution = None;
        if let Some(current) = proposal.filter(|p| {
            p.status == STATUS_APPROVED
                && p.execution_state.as_deref() == Some(EXECUTION_INTERRUPTED)
        }) {
            if current.error_code.as_deref() == Some("TASK_CANCELLED") {
                return Err(plan_error("TASK_SLOT_STALE"));
            }
            let root = workspace_root.ok_or_else(|| plan_error("PLAN_WORKSPACE_REQUIRED"))?;
            let artifact = current
                .artifact
                .as_ref()
                .ok_or_else(|| plan_error("PLAN_ARTIFACT_NOT_READY"))?;
            let kind =
                normalize_kind(&slot.kind).ok_or_else(|| plan_error("PLAN_KIND_MISMATCH"))?;
            verify_artifact(root, kind, artifact)?;
            let mut permission = sessions::session_permission_mode(db, session_id)?
                .ok_or_else(|| plan_error("PLAN_SESSION_NOT_FOUND"))?;
            if permission == "inherit" {
                permission = db
                    .get_setting("app")?
                    .and_then(|s| {
                        s.get("defaultPermissionMode")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                    })
                    .filter(|p| matches!(p.as_str(), "ask" | "accept-edits" | "auto"))
                    .unwrap_or_else(|| "ask".into());
            }
            let approved = current
                .target_permission_mode
                .as_deref()
                .ok_or_else(|| plan_error("PLAN_PERMISSION_MODE_REQUIRED"))?;
            // A new attempt must never restore a previous, more powerful grant.
            if permission != approved {
                return Err(plan_error("TASK_SLOT_PERMISSION_CHANGED"));
            }
            let proposal_id = Uuid::new_v4().to_string();
            let execution_id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO plan_approvals(request_id,session_id,turn_id,tool_call_id,kind,plan_json,title,question,status,action,
                target_permission_mode,feedback,created_at,updated_at,expires_at,resolved_at,artifact_relative_path,artifact_sha256,artifact_size_bytes,
                version,execution_id,execution_state)
                SELECT ?1,session_id,turn_id,?2,kind,plan_json,title,question,status,action,target_permission_mode,feedback,?3,?3,
                expires_at,resolved_at,artifact_relative_path,artifact_sha256,artifact_size_bytes,1,?4,'queued'
                FROM plan_approvals WHERE request_id=?5",params![proposal_id,format!("task-resume-{execution_id}"),now_ms(),execution_id,current.id])?;
            tx.execute(
                "INSERT INTO plan_task_proposals(proposal_id,task_id) VALUES (?1,?2)",
                params![proposal_id, task_id],
            )?;
            update(
                &tx,
                &slot,
                "queued",
                Some(&proposal_id),
                Some(&execution_id),
            )?;
            tx.execute(
                "UPDATE sessions SET mode='agent',updated_at=?1 WHERE id=?2",
                params![now_ms(), session_id],
            )?;
            let resumed =
                get_proposal(db, &proposal_id)?.ok_or_else(|| plan_error("PLAN_NOT_FOUND"))?;
            execution = execution_from_proposal(&resumed)?;
        } else {
            // Draft/rejected/expired/unapproved work returns only to its original
            // planning kind. No stale approval or execution is revived.
            update(&tx, &slot, "planning", slot.proposal_id.as_deref(), None)?;
            tx.execute(
                "UPDATE sessions SET mode=?1,updated_at=?2 WHERE id=?3",
                params![slot.kind, now_ms(), session_id],
            )?;
        }
        audit::append_tx(
            &tx,
            "plan_task_resumed",
            Some(session_id),
            json!({"taskId":task_id,"previousExecutionId":slot.execution_id,"execution":execution}),
        )?;
        tx.commit()?;
        Ok(execution)
    }
}
