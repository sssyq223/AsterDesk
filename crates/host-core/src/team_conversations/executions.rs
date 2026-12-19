//! Versioned task milestones. Full transcripts remain owned by sessions.
use super::*;
use serde_json::{json, Value};

pub(super) const NS: &str = "team.executions.v1";
pub(crate) const HANDOFF_NS: &str = "team.execution.handoffs.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    pub id: String,
    pub task_id: String,
    pub assignee_id: String,
    pub session_id: String,
    pub depends_on: Vec<String>,
    pub status: String,
    pub artifact_directory: Option<String>,
    pub artifacts: Vec<String>,
    pub turn_id: Option<String>,
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub start_seq: Option<i64>,
    pub end_seq: Option<i64>,
    pub steps: i64,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    pub id: String,
    pub source_execution_id: String,
    pub target_execution_id: String,
    pub message_id: Option<String>,
    pub text: String,
    pub created_at: String,
    pub status: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub team_id: String,
    pub plugin_id: String,
    pub plan_version: u64,
    pub created_at: String,
    pub executions: Vec<Execution>,
    pub handoffs: Vec<Handoff>,
}

pub(super) fn load(db: &Database, team: &str) -> Result<Vec<Run>> {
    let value: Option<String> = db
        .conn()
        .query_row(
            "SELECT value_json FROM kv WHERE ns=?1 AND key=?2",
            params![NS, team],
            |r| r.get(0),
        )
        .optional()?;
    value
        .map(|v| serde_json::from_str(&v).map_err(Into::into))
        .unwrap_or_else(|| Ok(Vec::new()))
}
pub(super) fn save(db: &Database, team: &str, runs: &[Run]) -> Result<()> {
    db.conn().execute("INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,?4) ON CONFLICT(ns,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",params![NS,team,serde_json::to_string(runs)?,crate::db::now_ms()])?;
    Ok(())
}
pub(super) fn create(
    db: &Database,
    plugin: &str,
    revision: &mut plan::Revision,
    team: &str,
) -> Result<()> {
    let members = read_members(db, team)?;
    let mut executions = Vec::new();
    for task in &revision.plan.tasks {
        let member = members
            .iter()
            .find(|m| m.id == task.assignee_id)
            .ok_or_else(|| anyhow!("NOT_FOUND: task assignee"))?;
        let session = member
            .session_id
            .as_deref()
            .ok_or_else(|| anyhow!("NOT_FOUND: task member session"))?;
        if membership::member_for_session(db, session)?.id != member.id {
            return Err(anyhow!(
                "PERMISSION_DENIED: execution requires a team-scoped member"
            ));
        }
        let id = Uuid::new_v4().to_string();
        let directory = revision
            .artifacts
            .get(&task.id)
            .map(|path| format!("{path}/v{}/{id}", revision.version));
        executions.push(Execution {
            id,
            task_id: task.id.clone(),
            assignee_id: member.id.clone(),
            session_id: session.into(),
            depends_on: Vec::new(),
            status: "pending".into(),
            artifact_directory: directory,
            artifacts: Vec::new(),
            turn_id: None,
            started_at: None,
            ended_at: None,
            start_seq: None,
            end_seq: None,
            steps: 0,
        });
    }
    for (index, task) in revision.plan.tasks.iter().enumerate() {
        executions[index].depends_on = task
            .depends_on
            .iter()
            .map(|dep| {
                executions
                    .iter()
                    .find(|e| e.task_id == *dep)
                    .map(|e| e.id.clone())
                    .ok_or_else(|| anyhow!("NOT_FOUND: task dependency"))
            })
            .collect::<Result<Vec<_>>>()?;
        if let Some(path) = &executions[index].artifact_directory {
            revision.artifacts.insert(task.id.clone(), path.clone());
        }
    }
    let run = Run {
        id: Uuid::new_v4().to_string(),
        team_id: team.into(),
        plugin_id: plugin.into(),
        plan_version: revision.version,
        created_at: crate::db::ms_to_ts(crate::db::now_ms()),
        executions,
        handoffs: Vec::new(),
    };
    revision.execution_run_id = Some(run.id.clone());
    let mut runs = retire(db, team)?;
    runs.push(run);
    save(db, team, &runs)
}
pub(super) fn retire(db: &Database, team: &str) -> Result<Vec<Run>> {
    let mut runs = load(db, team)?;
    if runs
        .iter()
        .any(|old| old.executions.iter().any(|e| e.status == "running"))
    {
        return Err(anyhow!(
            "CONFLICT: finish or stop running executions before replacing their plan"
        ));
    }
    for old in &mut runs {
        for e in &mut old.executions {
            if e.status == "pending" {
                e.status = "cancelled".into();
                e.ended_at = Some(crate::db::ms_to_ts(crate::db::now_ms()));
            }
        }
        for handoff in &mut old.handoffs {
            if handoff.message_id.is_none() && handoff.status == "queued" {
                handoff.status = "cancelled".into();
            }
            db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued' AND turn_id IS NULL",params![handoff.message_id,crate::db::now_ms()])?;
        }
    }
    for revision in plan::history(db, team)? {
        if revision.execution_run_id.is_some() {
            for id in revision.dispatch_ids {
                db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued' AND turn_id IS NULL",params![id,crate::db::now_ms()])?;
            }
        }
    }
    Ok(runs)
}
pub(super) fn context(db: &Database, team: &str, run_id: &str) -> Result<Value> {
    Ok(load(db,team)?.into_iter().find(|r|r.id==run_id).map(|r|json!({"id":r.id,"planVersion":r.plan_version,"executions":r.executions.iter().map(|e|json!({"id":e.id,"taskId":e.task_id,"assigneeId":e.assignee_id,"dependsOn":e.depends_on,"status":e.status,"artifactDirectory":e.artifact_directory,"artifacts":e.artifacts})).collect::<Vec<_>>()})).unwrap_or(Value::Null))
}
pub(super) fn ready(run: &Run, id: &str) -> bool {
    run.executions.iter().find(|e| e.id == id).is_some_and(|e| {
        e.status == "pending"
            && e.depends_on.iter().all(|dep| {
                run.executions
                    .iter()
                    .any(|up| up.id == *dep && up.status == "completed")
                    && run
                        .handoffs
                        .iter()
                        .any(|h| h.source_execution_id == *dep && h.target_execution_id == e.id)
            })
    })
}

pub(super) fn watermark(db: &Database, session: &str) -> Result<i64> {
    Ok(db.conn().query_row(
        "SELECT COALESCE(MAX(seq),-1) FROM messages WHERE session_id=?1",
        [session],
        |r| r.get(0),
    )?)
}
pub(super) fn steps(db: &Database, e: &Execution) -> Result<i64> {
    let Some(turn) = &e.turn_id else { return Ok(0) };
    Ok(db.conn().query_row("SELECT COUNT(*) FROM messages WHERE session_id=?1 AND turn_id=?2 AND role='tool' AND seq>?3 AND (?4 IS NULL OR seq<=?4)",params![e.session_id,turn,e.start_seq,e.end_seq],|r|r.get(0))?)
}
pub(super) fn read(db: &Database, team: &str) -> Result<Vec<Run>> {
    let mut runs = load(db, team)?;
    for run in &mut runs {
        for e in &mut run.executions {
            e.steps = steps(db, e)?;
        }
        for h in &mut run.handoffs {
            if let Some(message) = h
                .message_id
                .as_deref()
                .map(|id| crate::session_collaboration::get(db, id))
                .transpose()?
                .flatten()
            {
                let merged:bool=db.conn().query_row("SELECT EXISTS(SELECT 1 FROM kv WHERE ns=?1 AND key=?2 AND json_extract(value_json,'$.coalescedInto') IS NOT NULL)",params![HANDOFF_NS,message.id],|r|r.get(0))?;
                h.status = if merged && message.status == "cancelled" {
                    "coalesced".into()
                } else {
                    message.status
                };
            }
        }
    }
    Ok(runs)
}
pub(super) fn clear(db: &Database, team: &str) -> Result<()> {
    db.conn().execute(
        "DELETE FROM kv WHERE ns=?1 AND json_extract(value_json,'$.teamId')=?2",
        params![HANDOFF_NS, team],
    )?;
    db.conn()
        .execute("DELETE FROM kv WHERE ns=?1 AND key=?2", params![NS, team])?;
    Ok(())
}

mod delivery;
mod transitions;
pub(crate) use delivery::{claim_handoff, claimed, delivery_ready, pending, task_context};
pub(crate) use transitions::{handle, recover, settle};

#[cfg(test)]
mod tests;
