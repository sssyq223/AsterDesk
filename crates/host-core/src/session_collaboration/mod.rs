//! Durable provenance, idempotent delivery and turn-bound outcomes. Execution
//! remains owned by Agent Host; this module never starts a runtime.
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    db::{ms_to_ts, now_ms, Database},
    sessions,
};
mod continuation;
mod permissions;
mod projections;
mod provenance;
mod repository;
pub(crate) use repository::pending_callbacks;
mod settlement;
mod task_grants;
mod task_outcome;
pub const TASK_GRANTS_SCHEMA: &str = task_grants::SCHEMA;
pub use provenance::{prepare_append, validate_replacement};
pub use repository::{Message, TeamMemberRuntimeContext, TeamRuntimeMember, TeamTaskContext};
pub use settlement::{begin_turn, recover, settle_turn};
pub const SCHEMA: &str = include_str!("schema.sql");

pub fn get(db: &Database, id: &str) -> Result<Option<Message>> {
    let Some(mut message) = repository::get(db, id)? else {
        return Ok(None);
    };
    message.team_context = crate::team_conversations::dispatch_context(db, &message)?;
    Ok(Some(message))
}

pub(super) fn string<'a>(input: &'a Value, key: &str, limit: usize) -> Result<&'a str> {
    let value = input
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: {key} required"))?;
    if value.chars().count() > limit {
        return Err(anyhow!("LIMIT_EXCEEDED: {key} too long"));
    }
    Ok(value)
}

// Only explicit delegation choices alter a worker's existing authorization.
fn memory_choice(input: &Value) -> Result<Option<bool>> {
    input
        .get("memoryEnabled")
        .map(|v| {
            v.as_bool()
                .ok_or_else(|| anyhow!("INVALID_ARGUMENT: memoryEnabled must be boolean"))
        })
        .transpose()
}
fn memory_receipt_key(id: &str) -> String {
    format!("collaborationMemory:{id}")
}
fn check_memory_retry(db: &Database, input: &Value, message: &Message) -> Result<()> {
    let requested = memory_choice(input)?;
    let previous = db
        .get_setting(&memory_receipt_key(&message.id))?
        .and_then(|v| v.as_bool());
    if previous != requested {
        return Err(anyhow!(
            "IDEMPOTENCY_CONFLICT: idempotency key reused with different memory choice"
        ));
    }
    Ok(())
}
fn apply_memory_choice(db: &Database, input: &Value, message: &Message) -> Result<()> {
    let Some(enabled) = memory_choice(input)? else {
        return Ok(());
    };
    if crate::assistant_identity::is_assistant(db, &message.target_session_id)? {
        return Err(anyhow!(
            "PERMISSION_DENIED: cannot alter assistant memory through delegation"
        ));
    }
    // The caller owns the delivery transaction. Replays return before this
    // check, so a running delivery can be reconciled without reauthorizing it.
    let busy: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status='running')
         OR EXISTS(SELECT 1 FROM session_collaboration_messages WHERE target_session_id=?1 AND status IN ('queued','running'))",
        params![message.target_session_id], |row| row.get(0),
    )?;
    if busy {
        return Err(anyhow!(
            "AGENT_BUSY: wait for target work to settle before changing memory authorization"
        ));
    }
    let mut settings = db
        .get_setting("activeMemory")?
        .unwrap_or(json!({"enabled":false,"sessionIds":[]}));
    if enabled && settings.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err(anyhow!(
            "PERMISSION_DENIED: enable memory in desktop settings first"
        ));
    }
    let mut ids = settings
        .get("sessionIds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    ids.retain(|v| v.as_str() != Some(message.target_session_id.as_str()));
    if enabled {
        ids.push(json!(message.target_session_id));
    }
    if ids.len() > 100 {
        return Err(anyhow!("INVALID_ARGUMENT: at most 100 memory sessions"));
    }
    settings["sessionIds"] = json!(ids);
    db.set_setting("activeMemory", &settings)?;
    db.set_setting(&memory_receipt_key(&message.id), &json!(enabled))?;
    Ok(())
}

pub(crate) fn send_record(
    db: &Database,
    input: &Value,
    target: &str,
    kind: &str,
) -> Result<Message> {
    send_record_with_hops(db, input, target, kind, None)
}

/// Identity already validated by the team domain's active-turn boundary.
pub(crate) struct TeamMessageAuthor<'a> {
    pub plugin_id: &'a str,
    pub source_session_id: &'a str,
    pub source_turn_id: &'a str,
}

/// Persist inside the caller's transaction; team membership owns callback policy.
pub(crate) fn send_team_record(
    db: &Database,
    author: TeamMessageAuthor<'_>,
    target_session_id: &str,
    text: &str,
    idempotency_key: &str,
    notify_on_completion: bool,
) -> Result<Message> {
    let TeamMessageAuthor {
        plugin_id,
        source_session_id,
        source_turn_id,
    } = author;
    let input = json!({
        "pluginId": plugin_id,
        "sourceSessionId": source_session_id,
        "sourceTurnId": source_turn_id,
        "content": text,
        "idempotencyKey": idempotency_key,
        "notifyOnCompletion": notify_on_completion
    });
    send_record(db, &input, target_session_id, "message")
}

// Only the validated durable-grant path may supply a saved hop budget.
fn send_record_with_hops(
    db: &Database,
    input: &Value,
    target: &str,
    kind: &str,
    saved_hops: Option<i64>,
) -> Result<Message> {
    let source = string(input, "sourceSessionId", 256)?;
    let plugin = string(input, "pluginId", 256)?;
    let content = string(input, "content", 65_536)?;
    let key = string(input, "idempotencyKey", 256)?;
    let notify = input
        .get("notifyOnCompletion")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if let Some(existing) = repository::existing(db, plugin, source, key)? {
        if existing.target_session_id != target
            || existing.content != content
            || existing.kind != kind
            || existing.notify_on_completion != notify
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: key was already used for another message"
            ));
        }
        check_memory_retry(db, input, &existing)?;
        return Ok(existing);
    }
    if source == target {
        return Err(anyhow!(
            "INVALID_ARGUMENT: cannot send a session message to itself"
        ));
    }
    let source_mode = sessions::session_mode(db, source)?;
    if source_mode.as_deref() != Some("agent") {
        return Err(anyhow!(
            "PERMISSION_DENIED: session communication requires Agent mode (source session is in {} mode)",
            source_mode.as_deref().unwrap_or("unknown")
        ));
    }
    let target_mode = sessions::session_mode(db, target)?;
    if target_mode.as_deref() != Some("agent") {
        return Err(anyhow!(
            "PERMISSION_DENIED: session communication requires Agent mode (target session is in {} mode; spawn a new Agent session instead)",
            target_mode.as_deref().unwrap_or("unknown")
        ));
    }
    let permission_ceiling = permissions::effective_mode(db, source)?;
    permissions::check_target(db, target, &permission_ceiling)?;
    let pending: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM session_collaboration_messages
        WHERE target_session_id=?1 AND status='queued'",
        params![target],
        |row| row.get(0),
    )?;
    if pending >= 8 {
        return Err(anyhow!("AGENT_BUSY: target session inbox is full"));
    }
    let at = ms_to_ts(now_ms());
    let message = Message {
        id: Uuid::new_v4().to_string(),
        plugin_id: plugin.into(),
        source_session_id: source.into(),
        source_title: repository::title(db, source)?,
        target_session_id: target.into(),
        target_title: repository::title(db, target)?,
        task_outcome: None,
        kind: kind.into(),
        content: content.into(),
        status: "queued".into(),
        notify_on_completion: notify,
        turn_id: None,
        // Bind replies only to a Host-verified delivery in this execution turn.
        reply_to_message_id: if kind == "message" {
            if let Some(turn) = input.get("sourceTurnId").and_then(Value::as_str) {
                db.conn().query_row(
                    "SELECT id FROM session_collaboration_messages WHERE turn_id=?1 AND target_session_id=?2 AND source_session_id=?3 AND plugin_id=?4 AND status='running' LIMIT 1",
                    params![turn, source, target, plugin], |row| row.get::<_, String>(0),
                ).optional()?
            } else {
                None
            }
        } else {
            None
        },
        result: None,
        error: None,
        created_at: at.clone(),
        updated_at: at,
        remaining_hops: match saved_hops {
            Some(hops) if (1..=8).contains(&hops) => hops,
            Some(_) => return Err(anyhow!("LIMIT_EXCEEDED: invalid task communication budget")),
            None => repository::remaining_hops(
                db,
                source,
                input.get("sourceTurnId").and_then(Value::as_str),
            )?,
        },
        permission_ceiling,
        team_context: None,
    };
    apply_memory_choice(db, input, &message)?;
    repository::insert(db, &message, key)?;
    Ok(message)
}

fn spawn(db: &Database, input: &Value) -> Result<Value> {
    let requested_project = match input.get("projectPath") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(task_grants::validate_registered_project_path(db, trimmed)?)
            }
        }
        Some(_) => return Err(anyhow!("INVALID_ARGUMENT: projectPath must be a string")),
    };
    let tx = db.conn().unchecked_transaction()?;
    if let Some(canonical) = requested_project.as_deref() {
        let source = string(input, "sourceSessionId", 256)?;
        if !crate::assistant_identity::is_assistant(db, source)? {
            let parent = sessions::get_session_with_options(
                db,
                source,
                sessions::SessionReadOptions {
                    message_limit: Some(1),
                    content_limit: Some(1),
                    ..Default::default()
                },
            )?
            .ok_or_else(|| anyhow!("NOT_FOUND: parent session"))?;
            let same_repo = parent.summary.project_path.as_deref().is_some_and(|p| {
                crate::db::canonical_project_path(p).as_deref() == Some(canonical)
                    || task_grants::same_registered_repository(
                        std::path::Path::new(canonical),
                        std::path::Path::new(p),
                    )
            });
            if !same_repo {
                return Err(anyhow!(
                    "PERMISSION_DENIED: cross-project spawn requires personal assistant authorization"
                ));
            }
        }
    }
    let result = spawn_record(db, input, None, requested_project.as_deref())?;
    tx.commit()?;
    Ok(result)
}

fn spawn_record(
    db: &Database,
    input: &Value,
    saved_hops: Option<i64>,
    task_project: Option<&str>,
) -> Result<Value> {
    let source = string(input, "sourceSessionId", 256)?;
    if crate::team_conversations::is_team_leader_session(db, source)? {
        return Err(anyhow!(
            "PERMISSION_DENIED: team Leaders must use createTeamMember"
        ));
    }
    let plugin = string(input, "pluginId", 256)?;
    let key = string(input, "idempotencyKey", 256)?;
    let content = string(input, "content", 65_536)?;
    if let Some(existing) = repository::existing(db, plugin, source, key)? {
        if existing.content != content || existing.kind != "task" {
            return Err(anyhow!("IDEMPOTENCY_CONFLICT"));
        }
        if let Some(expected_project) = task_project {
            let existing_project = sessions::get_session_with_options(
                db,
                &existing.target_session_id,
                sessions::SessionReadOptions {
                    message_limit: Some(1),
                    content_limit: Some(1),
                    ..Default::default()
                },
            )?
            .and_then(|s| s.summary.project_path)
            .and_then(|p| crate::db::canonical_project_path(&p));
            if existing_project.as_deref() != Some(expected_project) {
                return Err(anyhow!("IDEMPOTENCY_CONFLICT"));
            }
        }
        check_memory_retry(db, input, &existing)?;
        return Ok(json!({"message":existing,"sessionId":existing.target_session_id}));
    }
    // Worker limits are read inside the transaction so the counts cannot go
    // stale between the check and the session/link inserts below.
    let is_worker: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM session_collaboration_links WHERE session_id=?1)",
        params![source],
        |row| row.get(0),
    )?;
    if is_worker {
        return Err(anyhow!("PERMISSION_DENIED: workers may message existing sessions but cannot create further workers"));
    }
    let (parent_active,plugin_active): (i64,i64) = db.conn().query_row(
        "SELECT COALESCE(SUM(l.created_by_session_id=?1),0),COUNT(*) FROM session_collaboration_links l
        WHERE l.plugin_id=?2 AND (EXISTS(SELECT 1 FROM turns t WHERE t.session_id=l.session_id AND t.status='running')
        OR EXISTS(SELECT 1 FROM session_collaboration_messages m WHERE m.target_session_id=l.session_id AND m.status IN ('queued','running')))",
        params![source,plugin],|row|Ok((row.get(0)?,row.get(1)?)))?;
    if parent_active >= 4 || plugin_active >= 16 {
        return Err(anyhow!("LIMIT_EXCEEDED: active worker limit reached"));
    }
    let parent = sessions::get_session_with_options(
        db,
        source,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: parent session"))?;
    let created = sessions::create_session_with_options(
        db,
        sessions::SessionCreateOptions {
            fast_mode: false,
            title: Some(
                input
                    .get("title")
                    .and_then(Value::as_str)
                    .map(|value| repository::bounded(value, 80))
                    .unwrap_or_else(|| repository::bounded(content, 80)),
            ),
            mode: Some("agent".into()),
            provider_id: input
                .get("providerId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            model_id: input
                .get("modelId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            project_path: task_project
                .map(str::to_owned)
                .or(parent.summary.project_path),
            thinking_level: Some(parent.summary.thinking_level),
            permission_mode: Some(parent.summary.permission_mode),
        },
    )?;
    db.conn().execute("INSERT INTO session_collaboration_links(session_id,created_by_session_id,plugin_id,created_at) VALUES(?1,?2,?3,?4)",params![created.id,source,plugin,now_ms()])?;
    let message = send_record_with_hops(db, input, &created.id, "task", saved_hops)?;
    Ok(json!({"sessionId":created.id,"message":message}))
}

pub fn handle(db: &Database, method: &str, input: &Value) -> Result<Value> {
    match method {
        method if method.starts_with("session.collaboration.taskGrant.") => {
            task_grants::handle(db, method, input)
        }
        "session.collaboration.continuation.candidates" => continuation::handle(db, input, false),
        "session.collaboration.continuation.confirm" => continuation::handle(db, input, true),
        "session.collaboration.spawn" => spawn(db, input),
        "session.collaboration.send" => {
            let target = string(input, "sessionId", 256)?;
            let kind = input
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("message");
            if !matches!(kind, "task" | "message") {
                return Err(anyhow!("INVALID_ARGUMENT: invalid message kind"));
            }
            let tx = db.conn().unchecked_transaction()?;
            let source = string(input, "sourceSessionId", 256)?;
            super::team_conversations::check_collaboration_target(db, source, target)?;
            let message = send_record(db, input, target, kind)?;
            super::team_conversations::register_collaboration_target(db, source, source, target)?;
            let message = get(db, &message.id)?
                .ok_or_else(|| anyhow!("NOT_FOUND: queued collaboration message"))?;
            tx.commit()?;
            Ok(json!({"message":message}))
        }
        "session.collaboration.recordPause" => task_outcome::record_pause(db, input),
        "session.collaboration.prepareSteer" => {
            let message = provenance::validate_steering(
                db,
                string(input, "sessionId", 256)?,
                string(input, "messageId", 256)?,
                string(input, "turnId", 256)?,
            )?;
            Ok(json!({"message": message}))
        }
        "session.collaboration.message" => {
            Ok(json!({"message":get(db,string(input,"messageId",256)?)?}))
        }
        "session.collaboration.status" => {
            projections::summary(db, string(input, "sessionId", 256)?)
        }
        "session.collaboration.list" => projections::list(db),
        "session.collaboration.result" => projections::result(db, input),
        "session.collaboration.pending" => Ok(
            json!({"messages":repository::pending_callbacks(db,input.get("sessionId").and_then(Value::as_str))?}),
        ),
        "session.collaboration.fail" => {
            let id = string(input, "messageId", 256)?;
            let tx = db.conn().unchecked_transaction()?;
            repository::fail_queued(db, id, string(input, "error", 2000)?)?;
            if let Some(message) = get(db, id)?.filter(|message| message.status == "failed") {
                settlement::callback(db, &message)?;
            }
            tx.commit()?;
            Ok(json!({"ok":true}))
        }
        "session.collaboration.settle" => {
            Ok(json!({"callback":settle_turn(db,string(input,"turnId",256)?)?}))
        }
        "session.collaboration.cancel" => settlement::cancel(db, input),
        _ => Err(anyhow!(
            "NOT_FOUND: unknown session collaboration operation"
        )),
    }
}

#[cfg(test)]
mod tests;
