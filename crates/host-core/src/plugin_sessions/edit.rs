//! Mutation admission and validation. The RPC state lock is held throughout:
//! never use renderer append's collision remapping, orphan recovery or turn
//! cancellation to authorize a plugin request.
use super::access::{require_visible, session_id, Scope};
use super::*;
use crate::state::AppState;
use anyhow::Context;

fn require_idle(st: &AppState, id: &str) -> Result<()> {
    if st.session_has_outstanding_work(id)?
        || transcripts::inflight_path(st.db.data_dir(), id)?.try_exists()?
        || st.db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM task_runs WHERE session_id=?1 AND status='running')",
            [id],
            |row| row.get::<_, bool>(0),
        )?
    {
        return Err(code_error("TURN_RUNNING", "session has outstanding work"));
    }
    Ok(())
}

pub fn rename(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let scope = Scope::parse(input)?;
    let id = session_id(input)?;
    let title = required_text(
        input["title"].as_str().unwrap_or_default(),
        "title",
        MAX_TITLE_CHARS,
    )?;
    let tx = st.db.conn().unchecked_transaction()?;
    require_visible(&st.db, plugin_id, scope, id, false)?;
    require_idle(st, id)?;
    tx.execute(
        "UPDATE sessions SET title=?1, title_source='manual' WHERE id=?2 AND deleted_at IS NULL",
        params![title, id],
    )?;
    tx.commit()?;
    Ok(json!({"updated":true}))
}

pub fn delete(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let scope = Scope::parse(input)?;
    let id = session_id(input)?;
    let purge = match input.get("mode") {
        None => false,
        Some(Value::String(mode)) if mode == "trash" => false,
        Some(Value::String(mode)) if mode == "purge" => true,
        _ => return Err(invalid("mode must be trash or purge")),
    };
    let tx = st.db.conn().unchecked_transaction()?;
    require_visible(&st.db, plugin_id, scope, id, purge)?;
    require_idle(st, id)?;
    if purge {
        sessions::delete_session_records(&st.db, id)?;
    } else {
        tx.execute(
            "UPDATE sessions SET deleted_at=?1 WHERE id=?2",
            params![now_ms(), id],
        )?;
    }
    tx.commit()?;
    if purge {
        sessions::cleanup_deleted_session_files(&st.db, id);
    }
    Ok(json!({"deleted":true}))
}

fn target<'a>(st: &AppState, plugin_id: &str, input: &'a Value, keys: &[&str]) -> Result<&'a str> {
    if Scope::parse(input)? != Scope::All {
        return Err(code_error(
            "PERMISSION_DENIED",
            "message edits require all scope",
        ));
    }
    let id = session_id(input)?;
    require_visible(&st.db, plugin_id, Scope::All, id, false)?;
    require_idle(st, id)?;
    if input.as_object().is_none_or(|obj| {
        obj.keys().any(|key| {
            !matches!(key.as_str(), "pluginId" | "scope" | "sessionId")
                && !keys.contains(&key.as_str())
        })
    }) {
        return Err(invalid("unexpected message edit parameter"));
    }
    Ok(id)
}

fn message_id(value: &Value) -> Result<&str> {
    let id = value.as_str().unwrap_or_default();
    if id.is_empty() || id.trim() != id || id.chars().any(char::is_control) {
        return Err(invalid("invalid message id"));
    }
    if chars(id) > 128 {
        return Err(limit("message id exceeds 128 characters"));
    }
    Ok(id)
}

// Tool rows in a live Desktop transcript become provider tool_call blocks,
// review actions and task state. Unlike import, edits admit text history only.
fn parse_text(value: &Value, previous: &mut Option<i64>) -> Result<UiMessage> {
    let fields = value
        .as_object()
        .ok_or_else(|| invalid("message must be an object"))?;
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "id" | "role" | "content" | "createdAt" | "modelId" | "providerId"
        )
    }) || !matches!(value["role"].as_str(), Some("user" | "assistant"))
    {
        return Err(invalid("only user and assistant text history is allowed"));
    }
    for field in ["modelId", "providerId"] {
        if let Some(v) = value.get(field) {
            if v.as_str().is_none_or(|s| {
                s.trim().is_empty() || s.trim() != s || s.chars().any(char::is_control)
            }) {
                return Err(invalid("invalid message model or provider"));
            }
        }
    }
    let input: PluginMessageInput =
        serde_json::from_value(value.clone()).map_err(|_| invalid("invalid message"))?;
    let mut message = parse_message(&input, previous, &mut HashMap::new())?;
    if let Some(id) = value.get("id") {
        message.id = message_id(id)?.to_owned();
    }
    Ok(message)
}

fn conflict() -> anyhow::Error {
    code_error("CONFLICT", "message id unavailable")
}

/// Match the entire durable record, not its lossy display projection. Never
/// attach a new message to another session, collaboration receipt or revision.
fn existing(
    db: &Database,
    session: &str,
    layout: &transcripts::TranscriptLayout,
    msg: &UiMessage,
) -> Result<bool> {
    let owner: Option<String> = db
        .conn()
        .prepare_cached("SELECT session_id FROM messages WHERE id=?1")?
        .query_row([&msg.id], |row| row.get(0))
        .optional()?;
    let position = if layout.message_count() == 0 {
        None
    } else {
        transcripts::find_message_position(db.data_dir(), session, layout, &msg.id)?
    };
    match (owner.as_deref(), position) {
        (Some(id), Some(pos)) if id == session => {
            let mut reader = transcripts::MessageLineReader::open(db.data_dir(), session)?
                .ok_or_else(conflict)?;
            let record = reader.message_at(layout, pos)?.ok_or_else(conflict)?;
            if serde_json::to_value(record)? != serde_json::to_value(sessions::ui_to_record(msg).0)?
            {
                return Err(conflict());
            }
            Ok(true)
        }
        (None, None) => {
            let reserved: bool = db
                .conn()
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM session_collaboration_messages WHERE id=?1)
                OR EXISTS(SELECT 1 FROM message_revisions WHERE session_id=?2 AND root_user_id=?1)",
                )?
                .query_row(params![msg.id, session], |row| row.get(0))?;
            if reserved {
                return Err(conflict());
            }
            Ok(false)
        }
        _ => Err(conflict()),
    }
}

fn checked_layout(db: &Database, id: &str) -> Result<transcripts::TranscriptLayout> {
    let layout = sessions::session_layout(db, id)?;
    let count: i64 =
        db.conn()
            .query_row("SELECT last_seq FROM sessions WHERE id=?1", [id], |row| {
                row.get(0)
            })?;
    if count != layout.message_count() as i64
        || (layout.message_count() > 0 && !layout.has_unique_complete_positions())
    {
        return Err(code_error("CONFLICT", "transcript requires recovery"));
    }
    Ok(layout)
}

// The canonical operations write JSONL first. Keep its original inode for a
// replacement, or only its pre-append length, until the index commits.
fn guarded_write<T>(
    db: &Database,
    id: &str,
    append: bool,
    write: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let path = transcripts::transcript_path(db.data_dir(), id)?;
    let backup = if path.try_exists()? {
        let tail = if append {
            Some(path.metadata()?.len())
        } else {
            None
        };
        Some(transcripts::TranscriptBackup::capture(
            db.data_dir(),
            id,
            tail,
        )?)
    } else {
        None
    };
    match write() {
        Ok(value) => {
            if let Some(b) = backup {
                b.commit();
            }
            Ok(value)
        }
        Err(err) => {
            sessions::invalidate_transcript_layout(id);
            if let Some(b) = backup {
                b.rollback().context("restore plugin transcript")?;
            } else if path.try_exists()? {
                std::fs::remove_file(path).context("restore empty plugin transcript")?;
            }
            Err(err)
        }
    }
}

pub fn append_message(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let id = target(st, plugin_id, input, &["message"])?;
    let msg = parse_text(&input["message"], &mut None)?;
    let db = &st.db;
    let layout = checked_layout(db, id)?;
    let inserted = !existing(db, id, &layout, &msg)?;
    if inserted {
        guarded_write(db, id, true, || {
            sessions::append_message(db, id, &msg, None)
        })?;
    }
    Ok(json!({"messageId":msg.id,"inserted":inserted}))
}

pub fn replace_messages(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let id = target(st, plugin_id, input, &["messages"])?;
    let items = input["messages"]
        .as_array()
        .ok_or_else(|| invalid("messages must be an array"))?;
    if items.len() > MAX_IMPORT_MESSAGES {
        return Err(limit("too many messages"));
    }
    let mut previous = None;
    let messages = items
        .iter()
        .map(|item| parse_text(item, &mut previous))
        .collect::<Result<Vec<_>>>()?;
    let db = &st.db;
    let layout = checked_layout(db, id)?;
    let mut ids = HashSet::new();
    for msg in &messages {
        if !ids.insert(&msg.id) {
            return Err(invalid("duplicate message id"));
        }
        existing(db, id, &layout, msg)?;
    }
    guarded_write(db, id, false, || {
        sessions::replace_plugin_history(db, id, &messages)
    })?;
    Ok(json!({"messageCount":messages.len()}))
}

pub fn delete_message(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let id = target(st, plugin_id, input, &["messageId"])?;
    let message = message_id(&input["messageId"])?;
    let layout = checked_layout(&st.db, id)?;
    let deleted = if layout.message_count() == 0
        || transcripts::find_message_position(st.db.data_dir(), id, &layout, message)?.is_none()
    {
        0
    } else {
        sessions::delete_message(&st.db, id, message)?
    };
    Ok(json!({"deleted":deleted>0,"deletedCount":deleted}))
}

pub fn truncate_from(st: &AppState, plugin_id: &str, input: &Value) -> Result<Value> {
    let id = target(st, plugin_id, input, &["fromMessageId", "keepCount"])?;
    let (from, keep) = match (input.get("fromMessageId"), input.get("keepCount")) {
        (Some(value), None) => (Some(message_id(value)?), None),
        (None, Some(value)) => (
            None,
            Some(
                value
                    .as_i64()
                    .filter(|v| *v >= 0)
                    .ok_or_else(|| invalid("keepCount must be a nonnegative integer"))?,
            ),
        ),
        _ => {
            return Err(invalid(
                "provide exactly one of fromMessageId and keepCount",
            ))
        }
    };
    let db = &st.db;
    let layout = checked_layout(db, id)?;
    if let Some(message) = from {
        if layout.message_count() == 0
            || transcripts::find_message_position(db.data_dir(), id, &layout, message)?.is_none()
        {
            return Err(not_found("message not found"));
        }
    } else if keep.is_some_and(|n| n >= layout.message_count() as i64) {
        return Ok(json!({"keptCount":layout.message_count(),"discardedCount":0}));
    }
    let result = guarded_write(db, id, false, || {
        sessions::truncate_from(db, id, from, keep)
    })?;
    Ok(json!({"keptCount":result.kept_count,"discardedCount":result.discarded_count}))
}
