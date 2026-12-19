use super::*;

fn actor(db: &Database, plugin: &str, session: &str, turn: &str) -> Result<TeamMember> {
    validate_text(plugin, 256, "pluginId")?;
    let member = membership::member_for_session(db, session)?;
    if sessions::session_mode(db, session)?.as_deref() != Some("agent") {
        return Err(anyhow!(
            "PERMISSION_DENIED: task milestones require Agent mode"
        ));
    }
    let active: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![turn, session],
        |r| r.get(0),
    )?;
    if !active {
        return Err(anyhow!(
            "PERMISSION_DENIED: task milestone requires an active source turn"
        ));
    }
    Ok(member)
}
fn field<'a>(data: &'a Value, key: &str) -> Result<&'a str> {
    data.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: {key} required"))
}

pub(crate) fn handle(db: &Database, method: &str, input: &Value) -> Result<Value> {
    let session = field(input, "sourceSessionId")?;
    let turn = field(input, "sourceTurnId")?;
    let plugin = field(input, "pluginId")?;
    let member = actor(db, plugin, session, turn)?;
    let tx = db.conn().unchecked_transaction()?;
    let mut runs = load(db, &member.team_id)?;
    let id = field(
        input,
        if method == "team.execution.handoff" {
            "sourceExecutionId"
        } else {
            "executionId"
        },
    )?;
    let run_index = runs
        .iter()
        .position(|r| r.executions.iter().any(|e| e.id == id))
        .ok_or_else(|| anyhow!("NOT_FOUND: task execution"))?;
    let run = &mut runs[run_index];
    if run.plugin_id != plugin {
        return Err(anyhow!(
            "PERMISSION_DENIED: task execution belongs to another plugin"
        ));
    }
    let index = run
        .executions
        .iter()
        .position(|e| e.id == id)
        .ok_or_else(|| anyhow!("NOT_FOUND: task execution"))?;
    if run.executions[index].assignee_id != member.id || run.executions[index].session_id != session
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: task execution belongs to another member"
        ));
    }
    let current = sessions::get_session_with_options(
        db,
        session,
        sessions::SessionReadOptions {
            message_limit: Some(0),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: task session"))?;
    let leader = sessions::get_session_with_options(
        db,
        &run.team_id,
        sessions::SessionReadOptions {
            message_limit: Some(0),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: team"))?;
    if current.summary.project_path != leader.summary.project_path {
        return Err(anyhow!("CONFLICT: task member project changed"));
    }
    let result = match method {
        "team.execution.begin" => {
            if run.executions[index].status == "running"
                && run.executions[index].turn_id.as_deref() == Some(turn)
            {
                json!({"execution":run.executions[index],"replayed":true})
            } else {
                if !ready(run, id) {
                    return Err(anyhow!(
                        "CONFLICT: execution already started or dependencies are unfinished"
                    ));
                }
                if runs_running_in_session(db, session)? {
                    return Err(anyhow!(
                        "CONFLICT: another task execution is running in this session"
                    ));
                }
                let e = &mut run.executions[index];
                e.status = "running".into();
                e.turn_id = Some(turn.into());
                e.started_at = Some(crate::db::ms_to_ts(crate::db::now_ms()));
                e.start_seq = Some(watermark(db, session)?);
                json!({"execution":e,"replayed":false})
            }
        }
        "team.execution.finish" => {
            let status = input
                .get("outcome")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            if !["completed", "failed", "cancelled"].contains(&status) {
                return Err(anyhow!("INVALID_ARGUMENT: invalid execution outcome"));
            }
            let mut artifacts: Vec<String> =
                serde_json::from_value(input.get("artifacts").cloned().unwrap_or(json!([])))
                    .map_err(|_| anyhow!("INVALID_ARGUMENT: invalid artifact references"))?;
            if artifacts.len() > 16 {
                return Err(anyhow!("LIMIT_EXCEEDED: too many artifacts"));
            }
            let upstream_artifacts: std::collections::HashSet<_> = run
                .executions
                .iter()
                .filter(|up| {
                    run.executions[index].depends_on.contains(&up.id) && up.status == "completed"
                })
                .flat_map(|up| up.artifacts.iter().cloned())
                .collect();
            let e = &mut run.executions[index];
            for path in &mut artifacts {
                if !path.starts_with("playground/")
                    && !upstream_artifacts.contains(path)
                    && !path.contains('\\')
                    && !path.split('/').any(|part| {
                        part.is_empty() || part.contains(':') || part == ".." || part == "."
                    })
                {
                    if let Some(dir) = &e.artifact_directory {
                        *path = format!("{dir}/{path}");
                    }
                }
            }
            for path in &artifacts {
                if path.len() > 4096
                    || path.contains('\\')
                    || path.split('/').any(|part| {
                        part.is_empty() || part.contains(':') || part == ".." || part == "."
                    })
                    || (!e
                        .artifact_directory
                        .as_ref()
                        .is_some_and(|dir| path.starts_with(&format!("{dir}/")))
                        && !upstream_artifacts.contains(path))
                {
                    return Err(anyhow!(
                        "INVALID_ARGUMENT: artifact must belong to this execution or be a registered completed dependency artifact"
                    ));
                }
            }
            if e.status == status && e.artifacts == artifacts && e.turn_id.as_deref() == Some(turn)
            {
                json!({"execution":e,"replayed":true})
            } else {
                if e.status != "running" || e.turn_id.as_deref() != Some(turn) {
                    return Err(anyhow!("CONFLICT: execution is not running in this turn"));
                }
                e.status = status.into();
                e.artifacts = artifacts;
                e.end_seq = Some(watermark(db, session)?);
                e.ended_at = Some(crate::db::ms_to_ts(crate::db::now_ms()));
                e.steps = steps(db, e)?;
                let result = json!({"execution":e,"replayed":false});
                block_failed(db, run)?;
                result
            }
        }
        "team.execution.handoff" => super::delivery::send(
            db,
            plugin,
            session,
            turn,
            run,
            index,
            field(input, "targetExecutionId")?,
            input.get("text").and_then(Value::as_str).unwrap_or(""),
        )?,
        _ => return Err(anyhow!("INVALID_ARGUMENT: unknown task operation")),
    };
    save(db, &member.team_id, &runs)?;
    tx.commit()?;
    Ok(result)
}
fn runs_running_in_session(db: &Database, session: &str) -> Result<bool> {
    let mut q = db.conn().prepare("SELECT value_json FROM kv WHERE ns=?1")?;
    for row in q.query_map([NS], |r| r.get::<_, String>(0))? {
        let runs: Vec<Run> = serde_json::from_str(&row?)?;
        if runs.iter().any(|r| {
            r.executions
                .iter()
                .any(|e| e.session_id == session && e.status == "running")
        }) {
            return Ok(true);
        }
    }
    Ok(false)
}
pub(super) fn block_failed(db: &Database, run: &mut Run) -> Result<()> {
    for _ in 0..run.executions.len() {
        let failed: std::collections::HashSet<_> = run
            .executions
            .iter()
            .filter(|e| {
                ["failed", "cancelled", "interrupted", "blocked"].contains(&e.status.as_str())
            })
            .map(|e| e.id.clone())
            .collect();
        for e in &mut run.executions {
            if e.status == "pending" && e.depends_on.iter().any(|id| failed.contains(id)) {
                e.status = "blocked".into();
                e.ended_at = Some(crate::db::ms_to_ts(crate::db::now_ms()));
            }
        }
    }
    for h in &mut run.handoffs {
        if run
            .executions
            .iter()
            .any(|e| e.id == h.target_execution_id && e.status == "blocked")
        {
            if h.message_id.is_none() {
                h.status = "cancelled".into();
            }
            db.conn().execute("UPDATE session_collaboration_messages SET status='cancelled',updated_at=?2 WHERE id=?1 AND status='queued' AND turn_id IS NULL",params![h.message_id,crate::db::now_ms()])?;
        }
    }
    Ok(())
}
pub(crate) fn settle(db: &Database, turn: &str) -> Result<()> {
    terminal(db, Some(turn))
}
pub(crate) fn recover(db: &Database) -> Result<()> {
    terminal(db, None)
}
fn terminal(db: &Database, turn: Option<&str>) -> Result<()> {
    let mut q = db
        .conn()
        .prepare("SELECT key,value_json FROM kv WHERE ns=?1")?;
    let stored = q
        .query_map([NS], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (team, data) in stored {
        let mut runs: Vec<Run> = serde_json::from_str(&data)?;
        let mut changed = false;
        for run in &mut runs {
            for e in &mut run.executions {
                if e.status == "running" && (turn.is_none() || e.turn_id.as_deref() == turn) {
                    let status: String = db.conn().query_row(
                        "SELECT status FROM turns WHERE id=?1",
                        [e.turn_id.as_deref().unwrap_or("")],
                        |r| r.get(0),
                    )?;
                    if status == "running" && turn.is_some() {
                        continue;
                    }
                    e.status = match status.as_str() {
                        "error" => "failed",
                        "aborted" => "cancelled",
                        _ => "interrupted",
                    }
                    .into();
                    e.ended_at = Some(crate::db::ms_to_ts(crate::db::now_ms()));
                    e.end_seq = Some(watermark(db, &e.session_id)?);
                    e.steps = steps(db, e)?;
                    changed = true;
                }
            }
            block_failed(db, run)?;
        }
        if changed {
            save(db, &team, &runs)?;
        }
    }
    Ok(())
}
