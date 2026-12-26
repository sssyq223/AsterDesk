//! Automatic titles are metadata. Only a new local default can be changed, and
//! a generated or manual title wins even if the text itself did not change.
use super::{Database, MessageRecord, SessionSummary};
use crate::assistant_identity::restart::RETIRED;
use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

// Record root ownership when indexing. The text column already contains only
// plain text; reading JSONL here would load attachments and tool payloads.
pub(super) fn visible_text(record: &MessageRecord) -> bool {
    if !matches!(record.role.as_str(), "user" | "assistant")
        || record.is_error
        || record.tool_name.is_some()
    {
        return false;
    }
    let Some(meta) = &record.meta else {
        return true;
    };
    meta.is_object()
        && meta.get("sessionMessage").is_none()
        && meta.get("parentToolCallId").is_none()
        && meta.get("agentName").is_none()
        && meta.get("error").is_none()
        && meta["steering"] != true
        && meta["hidden"] != true
        && meta["status"] != "streaming"
        && meta["status"] != "error"
}

#[test]
fn auto_title_index_excludes_collaboration_and_steering() {
    let mut message: super::UiMessage = serde_json::from_value(serde_json::json!({
        "id":"m", "role":"user", "content":"prompt", "createdAt":"2026-01-01T00:00:00Z"
    }))
    .unwrap();
    assert!(visible_text(&super::ui_to_record(&message).0));
    message.steering = Some(true);
    assert!(!visible_text(&super::ui_to_record(&message).0));
    message.steering = None;
    message.session_message = Some(serde_json::json!({"messageId":"delivery"}));
    assert!(!visible_text(&super::ui_to_record(&message).0));
}
// Match the Desktop locale catalog, but only *after* creation has distinguished
// an explicitly named task from a placeholder with identical spelling.
pub(crate) fn placeholder(title: &str) -> bool {
    matches!(
        title.trim().to_lowercase().as_str(),
        "" | "new task"
            | "new chat"
            | "新建任务"
            | "新对话"
            | "新建任務"
            | "新對話"
            | "새 작업"
            | "새 채팅"
            | "neue aufgabe"
            | "neuer chat"
            | "nueva tarea"
            | "nuevo chat"
            | "nouvelle tâche"
            | "nouvelle discussion"
            | "yeni görev"
            | "yeni sohbet"
    )
}

// available_sessions hides team workers. Imports, forks and recovered rows
// default to legacy at insertion, irrespective of their title or UUID.
const ELIGIBLE: &str = "FROM available_sessions s
    WHERE s.id = ?1 AND s.title_source = 'default' AND s.deleted_at IS NULL
      AND s.side_ask_parent_json IS NULL AND COALESCE(s.source, '') IN ('', 'desktop')
      AND s.id GLOB '????????-????-????-????-????????????'
      AND length(replace(s.id, '-', '')) = 32 AND s.id NOT GLOB '*[^a-f0-9-]*'
      AND NOT EXISTS(SELECT 1 FROM session_import_origins WHERE session_id = s.id)
      AND NOT EXISTS(SELECT 1 FROM assistant_session_identities WHERE session_id = s.id)
      AND NOT EXISTS(SELECT 1 FROM kv WHERE ns = ?2 AND key = s.id)";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutoTitleContext {
    session_id: String,
    expected_title: String,
    user_prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    assistant_reply: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_key: Option<String>,
}

struct Prompt {
    seq: i64,
    turn_id: Option<String>,
    context: AutoTitleContext,
}

// Check the exact nullable binding and select the *first* user before filtering
// its text. A hidden or attachment-only prompt must not expose the second turn.
fn first_prompt(db: &Database, id: &str, project: Option<&str>) -> Result<Option<Prompt>> {
    let sql = format!(
        "SELECT s.title, s.provider_id || '/' || s.model_id, m.seq, m.turn_id,
                substr(m.text, 1, 1000)
         FROM (SELECT id, title, provider_id, model_id {ELIGIBLE}
               AND ((s.project_id IS NULL AND ?3 IS NULL) OR
                    EXISTS(SELECT 1 FROM projects WHERE id=s.project_id AND path=?3))) s
         JOIN messages m ON m.session_id=s.id
         WHERE m.seq=(SELECT min(seq) FROM messages WHERE session_id=s.id AND role='user')
           AND m.title_visible=1 AND m.text IS NOT NULL"
    );
    let prompt = db
        .conn()
        .prepare_cached(&sql)?
        .query_row(params![id, RETIRED, project], |row| {
            Ok(Prompt {
                seq: row.get(2)?,
                turn_id: row.get(3)?,
                context: AutoTitleContext {
                    session_id: id.to_owned(),
                    expected_title: row.get(0)?,
                    user_prompt: row.get(4)?,
                    assistant_reply: None,
                    model_key: row.get(1)?,
                },
            })
        })
        .optional()?;
    Ok(prompt.filter(|p| !p.context.user_prompt.trim().is_empty()))
}

pub(crate) fn context(
    db: &Database,
    id: &str,
    project: Option<&str>,
) -> Result<Option<AutoTitleContext>> {
    let Some(mut prompt) = first_prompt(db, id, project)? else {
        return Ok(None);
    };
    let mut stmt = db.conn().prepare_cached(
        "SELECT substr(text, 1, 500) FROM messages
         WHERE session_id=?1 AND seq>?2 AND role='assistant' AND title_visible=1
           AND text IS NOT NULL AND (?3 IS NULL OR turn_id=?3)
           AND seq < COALESCE((SELECT min(seq) FROM messages WHERE session_id=?1
                               AND role='user' AND seq>?2), 9223372036854775807)
         ORDER BY seq",
    )?;
    let mut rows = stmt.query(params![id, prompt.seq, prompt.turn_id])?;
    while let Some(row) = rows.next()? {
        let reply: String = row.get(0)?;
        if !reply.trim().is_empty() {
            prompt.context.assistant_reply = Some(reply);
            break;
        }
    }
    Ok(Some(prompt.context))
}

pub(crate) enum Write<'a> {
    Fallback,
    Summary,
    Plugin(Option<&'a str>),
}

pub(crate) fn apply(
    db: &Database,
    id: &str,
    expected: &str,
    title: &str,
    write: Write<'_>,
) -> Result<bool> {
    // Desktop submits the fallback before the first append. Plugins must
    // instead prove a prompt is still readable in the same transaction.
    let tx = db.conn().unchecked_transaction()?;
    let source = match write {
        Write::Fallback if !placeholder(expected) => return Ok(false),
        Write::Fallback => "default",
        Write::Summary => "generated",
        Write::Plugin(project) => {
            if first_prompt(db, id, project)?.is_none() {
                return Ok(false);
            }
            "generated"
        }
    };
    let sql = format!(
        "UPDATE sessions SET title=?4, title_source=?5
         WHERE id IN (SELECT s.id {ELIGIBLE}) AND title=?3"
    );
    let changed = tx
        .prepare_cached(&sql)?
        .execute(params![id, RETIRED, expected, title, source])?;
    tx.commit()?;
    Ok(changed == 1)
}

pub(super) fn derive_on_list(db: &Database, session: &mut SessionSummary) -> Result<()> {
    if !placeholder(&session.title) || session.message_count == 0 {
        return Ok(());
    }
    let Some(prompt) = first_prompt(db, &session.id, session.project_path.as_deref())? else {
        return Ok(());
    };
    let text = prompt
        .context
        .user_prompt
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut title: String = text.chars().take(48).collect();
    if text.chars().count() > 48 {
        title.push('…');
    }
    if title != session.title && apply(db, &session.id, &session.title, &title, Write::Fallback)? {
        session.title = title;
    }
    Ok(())
}
