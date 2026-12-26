//! One visibility predicate for discovery, projection and every write, including purge.
use super::*;

#[derive(PartialEq, Eq, Clone, Copy)]
pub(super) enum Scope {
    Own,
    All,
}

impl Scope {
    pub(super) fn parse(input: &Value) -> Result<Self> {
        validate_payload(input)?;
        match input.get("scope") {
            None => Ok(Self::Own),
            Some(Value::String(s)) if s == "own" => Ok(Self::Own),
            Some(Value::String(s)) if s == "all" => Ok(Self::All),
            _ => Err(invalid("scope must be own or all")),
        }
    }

    fn owner(self, plugin_id: &str) -> Option<&str> {
        (self == Self::Own).then_some(plugin_id)
    }
}

// Desktop creates lowercase UUIDs, as does the host-owned plugin importer.
// Do not admit opaque CLI ids, recovered internal transcripts or other importers
// merely because they lack an origin row. available_sessions hides team workers.
const VISIBLE: &str = "FROM available_sessions s
    LEFT JOIN session_import_origins oi ON oi.session_id = s.id
    WHERE (?1 IS NULL OR oi.plugin_id = ?1)
      AND (oi.session_id IS NOT NULL OR COALESCE(s.source, '') IN ('', 'desktop'))
      AND s.id GLOB '????????-????-????-????-????????????'
      AND length(replace(s.id, '-', '')) = 32 AND s.id NOT GLOB '*[^a-f0-9-]*'
      AND NOT EXISTS(SELECT 1 FROM assistant_session_identities a WHERE a.session_id = s.id)
      AND NOT EXISTS(SELECT 1 FROM kv WHERE ns = ?2 AND key = s.id)";

const SELECT: &str = "SELECT s.id, s.title, COALESCE(oi.source_id, 'desktop'), oi.external_id,
    s.project_id, s.last_seq, s.created_at, s.updated_at, s.model_id, s.provider_id, oi.origin_json";

struct View {
    id: String,
    title: String,
    source: String,
    external_id: Option<String>,
    project_id: Option<i64>,
    count: i64,
    created: i64,
    updated: i64,
    model: Option<String>,
    provider: Option<String>,
    history: Option<String>,
}

impl View {
    fn read(row: &rusqlite::Row<'_>, scope: Scope) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            title: row.get(1)?,
            source: row.get(2)?,
            external_id: row.get(3)?,
            project_id: row.get(4)?,
            count: row.get(5)?,
            created: row.get(6)?,
            updated: row.get(7)?,
            model: if scope == Scope::All {
                row.get(8)?
            } else {
                None
            },
            provider: if scope == Scope::All {
                row.get(9)?
            } else {
                None
            },
            history: row.get(10)?,
        })
    }

    fn summary(&self) -> Value {
        json!({
            "sessionId": self.id, "title": self.title, "source": self.source,
            "externalId": self.external_id, "projectId": self.project_id, "messageCount": self.count,
            "originKind": if self.external_id.is_some() {"imported"} else {"created"},
            "bound": { "workspace": self.project_id.is_some(), "model": self.model.is_some() && self.provider.is_some() },
            "createdAt": ms_to_ts(self.created), "updatedAt": ms_to_ts(self.updated),
        })
    }
}

use crate::assistant_identity::restart::RETIRED;

pub(super) fn session_id(input: &Value) -> Result<&str> {
    let id = input
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if id.is_empty() || id.trim() != id || id.chars().any(char::is_control) {
        return Err(invalid("invalid sessionId"));
    }
    if id.len() > 128 {
        return Err(limit("sessionId exceeds 128 bytes"));
    }
    Ok(id)
}

fn lookup(db: &Database, plugin_id: &str, input: &Value) -> Result<View> {
    let scope = Scope::parse(input)?;
    let id = session_id(input)?;
    db.conn()
        .prepare_cached(&format!(
            "{SELECT} {VISIBLE} AND s.id = ?3 AND s.deleted_at IS NULL"
        ))?
        .query_row(params![scope.owner(plugin_id), RETIRED, id], |row| {
            View::read(row, scope)
        })
        .optional()?
        .ok_or_else(|| not_found("session not found"))
}

pub(super) fn require_visible(
    db: &Database,
    plugin_id: &str,
    scope: Scope,
    id: &str,
    purge: bool,
) -> Result<()> {
    let visible: bool = db
        .conn()
        .prepare_cached(&format!(
            "SELECT EXISTS(SELECT 1 {VISIBLE} AND s.id = ?3 AND (?4 OR s.deleted_at IS NULL))"
        ))?
        .query_row(params![scope.owner(plugin_id), RETIRED, id, purge], |row| {
            row.get(0)
        })?;
    if !visible {
        return Err(not_found("session not found"));
    }
    Ok(())
}

pub fn get(db: &Database, plugin_id: &str, input: &Value) -> Result<Value> {
    let view = lookup(db, plugin_id, input)?;
    let mut result = view.summary();
    let path = view
        .project_id
        .map(|id| db.project_path(id))
        .transpose()?
        .flatten();
    result["projectPath"] = json!(path);
    result["modelId"] = json!(view.model);
    result["providerId"] = json!(view.provider);
    result["history"] = history_from_json(view.history);
    Ok(result)
}

pub fn list(db: &Database, plugin_id: &str, params_value: &Value) -> Result<Value> {
    let scope = Scope::parse(params_value)?;
    let page_limit = match params_value.get("limit") {
        None => DEFAULT_LIST_LIMIT,
        Some(value) => value
            .as_u64()
            .ok_or_else(|| invalid("limit must be a number"))?
            .try_into()
            .map_err(|_| limit("limit is too large"))?,
    };
    if page_limit == 0 || page_limit > MAX_LIST_LIMIT {
        return Err(limit(format!("limit must be 1..{MAX_LIST_LIMIT}")));
    }
    let offset = cursor_offset(params_value.get("cursor"))?;
    let source = params_value
        .get("source")
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| invalid("source must be a string"))
                .and_then(validate_source)
        })
        .transpose()?;
    let updated_after = params_value
        .get("updatedAfter")
        .map(|value| {
            let value = value
                .as_str()
                .ok_or_else(|| invalid("updatedAfter must be a string"))?;
            strict_timestamp(value, "updatedAfter").map(|(_, ms)| ms)
        })
        .transpose()?;
    let offset = i64::try_from(offset).map_err(|_| invalid("cursor is invalid"))?;
    let mut stmt = db.conn().prepare_cached(&format!(
        "{SELECT} {VISIBLE} AND s.deleted_at IS NULL
        AND (?3 IS NULL OR COALESCE(oi.source_id, 'desktop') = ?3)
        AND (?4 IS NULL OR s.updated_at > ?4)
        ORDER BY s.updated_at DESC, s.id DESC LIMIT ?5 OFFSET ?6"
    ))?;
    let items = stmt
        .query_map(
            params![
                scope.owner(plugin_id),
                RETIRED,
                source,
                updated_after,
                page_limit as i64,
                offset
            ],
            |row| Ok(View::read(row, scope)?.summary()),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = (items.len() == page_limit).then(|| (offset + items.len() as i64).to_string());
    Ok(response(items, next))
}

fn response(items: Vec<Value>, cursor: Option<String>) -> Value {
    let mut response = Map::new();
    response.insert("items".into(), Value::Array(items));
    if let Some(cursor) = cursor {
        response.insert("nextCursor".into(), Value::String(cursor));
    }
    Value::Object(response)
}

fn truncate_chars(value: &str, limit: usize) -> (String, bool) {
    let mut chars = value.chars();
    let truncated = chars.clone().nth(limit).is_some();
    let result = chars.by_ref().take(limit).collect::<String>();
    (result, truncated)
}

fn plugin_message(record: MessageRecord, content_limit: usize, imported: bool) -> Value {
    let message = sessions::record_to_ui(record);
    let (content, content_truncated) = truncate_chars(&message.content, content_limit);
    let mut result = json!({
        "id": message.id,
        "role": message.role,
        "content": content,
        "createdAt": message.created_at,
        "origin": if imported { "external" } else { "desktop" },
    });
    if content_truncated {
        result["contentTruncated"] = Value::Bool(true);
    }
    if message.role == "tool" {
        result["tool"] = json!({
            "name": message.tool_name,
            "callId": message.tool_call_id,
            "status": message.tool_status,
            "args": message.tool_args,
            "result": message.tool_result,
        });
    }
    if let Some(tool) = result.get_mut("tool") {
        scrub_host_reserved(tool);
    }
    result
}

pub fn list_messages(db: &Database, plugin_id: &str, params_value: &Value) -> Result<Value> {
    let view = lookup(db, plugin_id, params_value)?;
    let page_limit = match params_value.get("limit") {
        None => DEFAULT_MESSAGE_LIMIT,
        Some(value) => value
            .as_u64()
            .ok_or_else(|| invalid("limit must be a number"))?
            .try_into()
            .map_err(|_| limit("limit is too large"))?,
    };
    if page_limit == 0 || page_limit > MAX_MESSAGE_LIMIT {
        return Err(limit(format!("limit must be 1..{MAX_MESSAGE_LIMIT}")));
    }
    let content_limit = match params_value.get("contentLimit") {
        None => DEFAULT_CONTENT_LIMIT,
        Some(value) => value
            .as_u64()
            .ok_or_else(|| invalid("contentLimit must be a number"))?
            .try_into()
            .map_err(|_| limit("contentLimit is too large"))?,
    };
    if content_limit == 0 || content_limit > MAX_CONTENT_LIMIT {
        return Err(limit(format!(
            "contentLimit must be 1..{MAX_CONTENT_LIMIT}"
        )));
    }
    let descending = match params_value.get("order") {
        None => false,
        Some(Value::String(s)) if s == "asc" => false,
        Some(Value::String(s)) if s == "desc" => true,
        _ => return Err(invalid("order must be asc or desc")),
    };
    let offset = cursor_offset(params_value.get("cursor"))?;
    let layout = sessions::session_layout(db, &view.id)?;
    // Preserve the canonical keep-last rule for interrupted append retries.
    let (mut records, total) = if layout.has_unique_complete_positions() {
        let total = layout.message_count();
        let count = page_limit.min(total.saturating_sub(offset));
        if count == 0 {
            return Ok(response(vec![], None));
        }
        let start = if descending {
            total - offset - count
        } else {
            offset
        };
        let read = transcripts::read_transcript_messages_with_layout(
            db.data_dir(),
            &view.id,
            &layout,
            start,
            Some(count),
        )?;
        (read.messages, total)
    } else {
        let mut all =
            sessions::dedupe_records(transcripts::read_transcript(db.data_dir(), &view.id)?);
        let total = all.len();
        let count = page_limit.min(total.saturating_sub(offset));
        let start = if descending {
            total.saturating_sub(offset) - count
        } else {
            offset.min(total)
        };
        (all.drain(start..start + count).collect(), total)
    };
    if descending {
        records.reverse();
    }
    let end = offset.saturating_add(records.len());
    let items = records
        .into_iter()
        .map(|r| plugin_message(r, content_limit, view.external_id.is_some()))
        .collect();
    Ok(response(items, (end < total).then(|| end.to_string())))
}
