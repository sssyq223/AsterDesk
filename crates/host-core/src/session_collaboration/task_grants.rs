//! Host-only durable authority. Never accept source identity from an Agent payload:
//! the desktop adapter authenticates the live tool invocation before grant creation.
use super::{permissions, repository, string, Message};
use crate::{
    db::{canonical_project_path, now_ms, Database},
    sessions,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

#[path = "task_grants/worktree.rs"]
mod worktree;

pub(super) fn same_registered_repository(
    requested: &std::path::Path,
    registered: &std::path::Path,
) -> bool {
    worktree::same_registered_repository(requested, registered)
}

/// Canonicalize and authorize a model- or adapter-supplied workspace path against
/// Host-registered projects and their verified Git worktrees.
pub(super) fn validate_registered_project_path(db: &Database, path: &str) -> Result<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err(anyhow!(
            "INVALID_ARGUMENT: projectPath must be 1..=4096 bytes"
        ));
    }
    if !std::path::Path::new(trimmed).is_absolute() {
        return Err(anyhow!(
            "INVALID_ARGUMENT: projectPath must be an absolute path"
        ));
    }
    let resolved = std::fs::canonicalize(trimmed).map_err(|_| {
        anyhow!("PERMISSION_DENIED: task workspace is not a registered project or verified Git worktree")
    })?;
    let canonical = canonical_project_path(&resolved.to_string_lossy())
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: invalid project"))?;
    if !resolved.is_dir()
        || !db.list_projects()?.iter().any(|p| {
            canonical_project_path(&p.path).as_ref() == Some(&canonical)
                || worktree::same_registered_repository(&resolved, std::path::Path::new(&p.path))
        })
    {
        return Err(anyhow!(
            "PERMISSION_DENIED: task workspace is not a registered project or verified Git worktree"
        ));
    }
    Ok(canonical)
}

pub const SCHEMA: &str = include_str!("task_grants.sql");
pub(crate) const GRANT_THINKING_NS: &str = "task_grant_thinking";
const DESKTOP_MAX_GRANT_LIFETIME_MS: i64 = 8 * 24 * 60 * 60 * 1000;
const PLUGIN_MAX_GRANT_LIFETIME_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub task_id: String,
    pub source_session_id: String,
    pub source_turn_id: String,
    pub plugin_id: String,
    pub project_path: String,
    pub permission_ceiling: String,
    pub provider_id: String,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking_level: Option<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub max_deliveries: i64,
    pub revoked_at: Option<i64>,
    pub remaining_hops: i64,
}
fn get(db: &Database, id: &str) -> Result<Grant> {
    let mut grant = db.conn().query_row("SELECT id,task_id,source_session_id,source_turn_id,plugin_id,project_path,permission_ceiling,provider_id,model_id,created_at,expires_at,max_deliveries,revoked_at,remaining_hops FROM assistant_task_grants WHERE id=?1",params![id],|r|Ok(Grant {
        id:r.get(0)?, task_id:r.get(1)?, source_session_id:r.get(2)?, source_turn_id:r.get(3)?, plugin_id:r.get(4)?, project_path:r.get(5)?, permission_ceiling:r.get(6)?, provider_id:r.get(7)?, model_id:r.get(8)?, thinking_level:None, created_at:r.get(9)?, expires_at:r.get(10)?, max_deliveries:r.get(11)?, revoked_at:r.get(12)?, remaining_hops:r.get(13)?,
    })).optional()?.ok_or_else(||anyhow!("NOT_FOUND: task grant"))?;
    grant.thinking_level = db
        .kv_get(GRANT_THINKING_NS, &grant.id)?
        .and_then(|v| v.as_str().map(str::to_owned));
    Ok(grant)
}
fn session_scope(db: &Database, id: &str) -> Result<(String, Option<String>, Option<String>)> {
    let row = sessions::get_session_with_options(
        db,
        id,
        sessions::SessionReadOptions {
            message_limit: Some(1),
            content_limit: Some(1),
            ..Default::default()
        },
    )?
    .ok_or_else(|| anyhow!("NOT_FOUND: task session"))?;
    let path = row
        .summary
        .project_path
        .as_deref()
        .and_then(canonical_project_path)
        .ok_or_else(|| anyhow!("PERMISSION_DENIED: task requires a project workspace"))?;
    Ok((path, row.summary.provider_id, row.summary.model_id))
}
fn active(db: &Database, grant: &Grant) -> Result<()> {
    if grant.revoked_at.is_some() || grant.expires_at <= now_ms() {
        return Err(anyhow!("PERMISSION_DENIED: task grant revoked or expired"));
    }
    if !sessions::session_exists(db, &grant.source_session_id)? {
        return Err(anyhow!("NOT_FOUND: task grant source"));
    }
    permissions::check_target(db, &grant.source_session_id, &grant.permission_ceiling)?;
    if !(grant.plugin_id == DESKTOP_ASSISTANT
        && crate::assistant_identity::is_assistant(db, &grant.source_session_id)?)
        && session_scope(db, &grant.source_session_id)?.0 != grant.project_path
    {
        return Err(anyhow!("PERMISSION_DENIED: source workspace changed"));
    }
    Ok(())
}
fn target(db: &Database, grant: &Grant, id: &str) -> Result<(String, String)> {
    if id == grant.source_session_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: assistant cannot execute its own work task"
        ));
    }
    permissions::check_target(db, id, &grant.permission_ceiling)?;
    permissions::check_target(
        db,
        id,
        &permissions::effective_mode(db, &grant.source_session_id)?,
    )?;
    if grant.project_path.is_empty() {
        let row = sessions::get_session_with_options(
            db,
            id,
            sessions::SessionReadOptions {
                message_limit: Some(1),
                content_limit: Some(1),
                ..Default::default()
            },
        )?
        .ok_or_else(|| anyhow!("NOT_FOUND: task session"))?;
        if row
            .summary
            .project_path
            .as_deref()
            .is_some_and(|p| !p.trim().is_empty())
        {
            return Err(anyhow!("PERMISSION_DENIED: target outside task workspace"));
        }
        return Ok((
            row.summary
                .provider_id
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("MODEL_NOT_CONFIGURED: worker provider missing"))?,
            row.summary
                .model_id
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("MODEL_NOT_CONFIGURED: worker model missing"))?,
        ));
    }
    let (path, provider, model) = session_scope(db, id)?;
    if path != grant.project_path {
        return Err(anyhow!("PERMISSION_DENIED: target outside task workspace"));
    }
    Ok((
        provider
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("MODEL_NOT_CONFIGURED: worker provider missing"))?,
        model
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("MODEL_NOT_CONFIGURED: worker model missing"))?,
    ))
}
const DESKTOP_ASSISTANT: &str = "asterdesk.desktop-assistant";
fn create(db: &Database, input: &Value) -> Result<Value> {
    create_authorized(db, input, false)
}
// Only the trusted desktop IPC adapter calls this Host RPC; never a plugin operation.
fn create_authorized(db: &Database, input: &Value, desktop: bool) -> Result<Value> {
    let source = string(input, "sourceSessionId", 256)?;
    let turn = if desktop {
        ""
    } else {
        string(input, "sourceTurnId", 256)?
    };
    let plugin = if desktop {
        DESKTOP_ASSISTANT
    } else {
        string(input, "pluginId", 256)?
    };
    if !desktop && plugin == DESKTOP_ASSISTANT {
        return Err(anyhow!("PERMISSION_DENIED: reserved desktop principal"));
    }
    let task = string(input, "taskId", 128)?;
    let provider = string(input, "providerId", 256)?;
    let model = string(input, "modelId", 512)?;
    let thinking_level = super::optional_thinking_level(input)?;
    let expires = input
        .get("expiresAt")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: expiresAt required"))?;
    let maximum = input
        .get("maxDeliveries")
        .and_then(Value::as_i64)
        .unwrap_or(8);
    let now = now_ms();
    let max_lifetime = if desktop {
        DESKTOP_MAX_GRANT_LIFETIME_MS
    } else {
        PLUGIN_MAX_GRANT_LIFETIME_MS
    };
    if expires <= now || expires > now + max_lifetime || !(1..=8).contains(&maximum) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: grant lifetime or delivery budget out of bounds"
        ));
    }
    let tx = db.conn().unchecked_transaction()?;
    let live: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![turn, source],
        |r| r.get(0),
    )?;
    let worker: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM session_collaboration_links WHERE session_id=?1)",
        params![source],
        |r| r.get(0),
    )?;
    if (!desktop && !live) || worker {
        return Err(anyhow!(
            "PERMISSION_DENIED: grant requires an active assistant source turn"
        ));
    }
    let hops = repository::remaining_hops(db, source, if desktop { None } else { Some(turn) })?;
    let ceiling = permissions::effective_mode(db, source)?;
    permissions::check_target(db, source, &ceiling)?;
    let allow_projectless = input
        .get("allowProjectless")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let path = if let Some(path) = input
        .get("projectPath")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        if !desktop
            || !crate::assistant_identity::is_assistant(db, source)?
            || !sessions::session_exists(db, source)?
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: task project override requires trusted assistant authorization"
            ));
        }
        validate_registered_project_path(db, path)?
    } else if allow_projectless {
        if !desktop
            || !crate::assistant_identity::is_assistant(db, source)?
            || !sessions::session_exists(db, source)?
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: projectless task grant requires trusted assistant authorization"
            ));
        }
        String::new()
    } else {
        // A pathless personal assistant must supply an authorized workspace unless explicitly projectless.
        session_scope(db, source)?.0
    };
    let existing:Option<String>=db.conn().query_row("SELECT id FROM assistant_task_grants WHERE plugin_id=?1 AND source_session_id=?2 AND task_id=?3",params![plugin,source,task],|r|r.get(0)).optional()?;
    if let Some(id) = existing {
        let grant = get(db, &id)?;
        if (!desktop && (grant.provider_id != provider || grant.model_id != model))
            || grant.thinking_level != thinking_level
            || grant.expires_at != expires
            || grant.max_deliveries != maximum
            || grant.project_path != path
            || grant.permission_ceiling != ceiling
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: task authorization already registered"
            ));
        }
        active(db, &grant)?;
        tx.commit()?;
        return Ok(json!({"grant":grant}));
    }
    let id = Uuid::new_v4().to_string();
    db.conn().execute("INSERT INTO assistant_task_grants(id,task_id,source_session_id,source_turn_id,plugin_id,project_path,permission_ceiling,provider_id,model_id,created_at,expires_at,max_deliveries,remaining_hops) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",params![id,task,source,turn,plugin,path,ceiling,provider,model,now,expires,maximum,hops])?;
    if let Some(level) = thinking_level.as_deref() {
        db.kv_set(GRANT_THINKING_NS, &id, &json!(level))?;
    }
    let grant = get(db, &id)?;
    tx.commit()?;
    Ok(json!({"grant":grant}))
}
fn dispatch(db: &Database, input: &Value) -> Result<Value> {
    let id = string(input, "grantId", 256)?;
    let key = string(input, "idempotencyKey", 80)?;
    let content = string(input, "content", 65_536)?;
    let session = input
        .get("sessionId")
        .map(|_| string(input, "sessionId", 256))
        .transpose()?;
    let title = input
        .get("title")
        .map(|_| string(input, "title", 80))
        .transpose()?;
    let notify = input
        .get("notifyOnCompletion")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let requested_allow_busy = input
        .get("allowBusy")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut request_obj = json!({"content":content,"sessionId":session,"title":title});
    if notify {
        request_obj["notifyOnCompletion"] = json!(true);
    }
    if requested_allow_busy {
        request_obj["allowBusy"] = json!(true);
    }
    let request = request_obj.to_string();
    let tx = db.conn().unchecked_transaction()?;
    let grant = get(db, id)?;
    let allow_busy = requested_allow_busy && grant.plugin_id == DESKTOP_ASSISTANT;
    let prior:Option<(String,String)>=db.conn().query_row("SELECT message_id,request_json FROM assistant_task_deliveries WHERE grant_id=?1 AND delivery_key=?2",params![id,key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if let Some((message_id, saved)) = prior {
        if saved != request {
            return Err(anyhow!("IDEMPOTENCY_CONFLICT: delivery payload changed"));
        }
        // Read-only reconciliation remains possible after revocation. begin_turn
        // still denies executing a queued receipt whose grant is no longer valid.
        let message =
            repository::get(db, &message_id)?.ok_or_else(|| anyhow!("NOT_FOUND: task delivery"))?;
        tx.commit()?;
        return Ok(json!({"message":message}));
    }
    active(db, &grant)?;
    let used: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM assistant_task_deliveries WHERE grant_id=?1",
        params![id],
        |r| r.get(0),
    )?;
    if used >= grant.max_deliveries {
        return Err(anyhow!("LIMIT_EXCEEDED: task delivery budget exhausted"));
    }
    let mut args = json!({"sourceSessionId":grant.source_session_id,"sourceTurnId":grant.source_turn_id,"pluginId":grant.plugin_id,"content":content,"idempotencyKey":format!("task:{}:{}",id,key),"notifyOnCompletion":notify,"title":title,"providerId":grant.provider_id,"modelId":grant.model_id});
    if let Some(level) = grant.thinking_level.as_deref() {
        args["thinkingLevel"] = json!(level);
    }
    let message = if let Some(target_id) = session {
        target(db, &grant, target_id)?;
        // Idempotent replay has already returned above. Only a new delivery
        // needs an idle target unless the desktop assistant explicitly queued
        // a scheduled direct message into the user's chosen session.
        let status = super::projections::status(db, target_id)?;
        if !allow_busy
            && !matches!(
                status.as_str(),
                "idle" | "completed" | "failed" | "cancelled"
            )
        {
            return Err(anyhow!(
                "SESSION_BUSY: selected work session is busy; confirm another session"
            ));
        }
        super::send_record_with_hops(db, &args, target_id, "task", Some(grant.remaining_hops))?
    } else {
        let result = super::spawn_record(
            db,
            &args,
            Some(grant.remaining_hops),
            Some(&grant.project_path),
        )?;
        repository::get(db, string(&result["message"], "id", 256)?)?
            .ok_or_else(|| anyhow!("NOT_FOUND: spawned task delivery"))?
    };
    let (provider, model) = target(db, &grant, &message.target_session_id)?;
    db.conn().execute("INSERT INTO assistant_task_deliveries(grant_id,delivery_key,message_id,request_json,provider_id,model_id) VALUES(?1,?2,?3,?4,?5,?6)",params![id,key,message.id,request,provider,model])?;
    let persisted = repository::get(db, &message.id)?
        .ok_or_else(|| anyhow!("NOT_FOUND: persisted task delivery"))?;
    tx.commit()?;
    Ok(json!({"message":persisted}))
}
/// This is called in the actual turn-admission transaction, not just at enqueue.
pub(super) fn check_begin(
    db: &Database,
    message: &Message,
    provider: Option<&str>,
    model: Option<&str>,
) -> Result<()> {
    let link:Option<(String,String,String)>=db.conn().query_row("SELECT grant_id,provider_id,model_id FROM assistant_task_deliveries WHERE message_id=?1",params![message.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    if let Some((id, saved_provider, saved_model)) = link {
        let grant = get(db, &id)?;
        active(db, &grant)?;
        let (current_provider, current_model) = target(db, &grant, &message.target_session_id)?;
        if current_provider != saved_provider
            || current_model != saved_model
            || provider != Some(saved_provider.as_str())
            || model != Some(saved_model.as_str())
        {
            return Err(anyhow!(
                "PERMISSION_DENIED: worker model changed after task admission"
            ));
        }
    }
    Ok(())
}

fn owned_grant(db: &Database, input: &Value) -> Result<Grant> {
    let grant = get(db, string(input, "grantId", 256)?)?;
    if grant.plugin_id != string(input, "pluginId", 256)?
        || grant.source_session_id != string(input, "sourceSessionId", 256)?
    {
        return Err(anyhow!("PERMISSION_DENIED: task grant owner mismatch"));
    }
    Ok(grant)
}

/// Reconcile a lost desktop response after revocation without admitting work.
/// A missing message for a recorded dispatch is not evidence of non-delivery.
fn lookup_delivery(db: &Database, input: &Value) -> Result<Value> {
    let grant = owned_grant(db, input)?;
    if grant.plugin_id != DESKTOP_ASSISTANT {
        return Err(anyhow!("PERMISSION_DENIED: desktop task grant required"));
    }
    let key = string(input, "idempotencyKey", 80)?;
    let delivery = db
        .conn()
        .query_row(
            "SELECT d.message_id, m.target_session_id
             FROM assistant_task_deliveries d
             LEFT JOIN session_collaboration_messages m
               ON m.id=d.message_id AND m.kind='task' AND m.plugin_id=?3
              AND m.source_session_id=?4 AND m.id NOT IN reserved_team_messages
             WHERE d.grant_id=?1 AND d.delivery_key=?2",
            params![grant.id, key, grant.plugin_id, grant.source_session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?;
    match delivery {
        Some((message, Some(session))) => {
            Ok(json!({"receipt":{"sessionId":session,"messageId":message}}))
        }
        Some((_, None)) => Err(anyhow!("NOT_FOUND: task delivery unavailable")),
        None => Ok(json!({"receipt":null})),
    }
}

pub(super) fn handle(db: &Database, method: &str, input: &Value) -> Result<Value> {
    match method {
        "session.collaboration.taskGrant.create" => create(db, input),
        "session.collaboration.taskGrant.createDesktop" => create_authorized(db, input, true),
        "session.collaboration.taskGrant.get" => {
            Ok(json!({"grant":get(db,string(input,"grantId",256)?)?}))
        }
        "session.collaboration.taskGrant.ownsReceipt" => {
            let grant = get(db, string(input, "grantId", 256)?)?;
            let key = input
                .get("idempotencyKey")
                .map(|_| string(input, "idempotencyKey", 80))
                .transpose()?;
            let owned: bool = db.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM assistant_task_deliveries
                 WHERE grant_id=?1 AND message_id=?2 AND (?3 IS NULL OR delivery_key=?3))",
                params![grant.id, string(input, "messageId", 256)?, key],
                |row| row.get(0),
            )?;
            Ok(json!({"owned":owned}))
        }
        "session.collaboration.taskGrant.lookupDelivery" => lookup_delivery(db, input),
        "session.collaboration.taskGrant.dispatch" => dispatch(db, input),
        "session.collaboration.taskGrant.revoke" => {
            let grant = owned_grant(db, input)?;
            db.conn().execute(
                "UPDATE assistant_task_grants SET revoked_at=COALESCE(revoked_at,?2) WHERE id=?1",
                params![grant.id, now_ms()],
            )?;
            Ok(json!({"grant":get(db,&grant.id)?}))
        }
        _ => Err(anyhow!("NOT_FOUND: unknown task grant operation")),
    }
}
#[cfg(test)]
mod tests;
