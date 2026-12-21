use super::*;

pub const MEMORY_STATUSES: [&str; 5] = ["active", "waiting", "done", "abandoned", "reference"];
pub const PROFILE_SECTIONS: [&str; 5] = [
    "work_learning",
    "personal",
    "stable_preferences",
    "current_focus",
    "recent_activity",
];
pub const HOT_MEMORY_LIMIT: usize = 25;
pub const CONCISE_MEMORY_SOFT_CHARS: usize = 450;
pub const MAX_TOPIC_KEY_BYTES: usize = 128;
pub const MAX_PROJECT_TAG_BYTES: usize = 64;

#[derive(Debug, Clone, Default)]
pub struct MemoryMeta<'a> {
    pub topic_key: Option<&'a str>,
    pub status: Option<&'a str>,
    pub project_tag: Option<&'a str>,
    pub profile_section: Option<&'a str>,
}

#[derive(Debug, Clone, Default)]
pub struct MemoryMetaPatch<'a> {
    pub topic_key: Option<Option<&'a str>>,
    pub status: Option<&'a str>,
    pub project_tag: Option<Option<&'a str>>,
    pub profile_section: Option<Option<&'a str>>,
}

impl<'a> MemoryMetaPatch<'a> {
    pub fn is_empty(&self) -> bool {
        self.topic_key.is_none()
            && self.status.is_none()
            && self.project_tag.is_none()
            && self.profile_section.is_none()
    }
}

pub fn normalize_topic_key(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(anyhow!(
            "memory topicKey must not contain control characters"
        ));
    }
    let normalized = trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    if normalized.len() > MAX_TOPIC_KEY_BYTES {
        return Err(anyhow!(
            "memory topicKey exceeds {} bytes",
            MAX_TOPIC_KEY_BYTES
        ));
    }
    Ok(Some(normalized))
}

pub fn normalize_status(raw: Option<&str>) -> Result<&'static str> {
    let Some(raw) = raw else {
        return Ok("active");
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("active");
    }
    MEMORY_STATUSES
        .iter()
        .copied()
        .find(|candidate| *candidate == trimmed)
        .ok_or_else(|| {
            anyhow!(
                "memory status must be one of: {}",
                MEMORY_STATUSES.join(", ")
            )
        })
}

pub fn normalize_project_tag(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().any(char::is_control) {
        return Err(anyhow!(
            "memory projectTag must not contain control characters"
        ));
    }
    if trimmed.len() > MAX_PROJECT_TAG_BYTES {
        return Err(anyhow!(
            "memory projectTag exceeds {} bytes",
            MAX_PROJECT_TAG_BYTES
        ));
    }
    Ok(Some(trimmed.to_string()))
}

pub fn is_hot_status(status: &str) -> bool {
    matches!(status, "active" | "waiting")
}

pub fn status_recall_boost(status: &str) -> f64 {
    match status {
        "active" | "waiting" => 0.06,
        "reference" => 0.03,
        _ => 0.0,
    }
}

fn legacy_profile_section(kind: &str, status: &str) -> &'static str {
    match kind {
        "preference" => "stable_preferences",
        "procedure" => "work_learning",
        "decision" | "constraint" => "current_focus",
        _ if is_hot_status(status) => "current_focus",
        _ => "recent_activity",
    }
}

pub fn normalize_profile_section(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    PROFILE_SECTIONS
        .iter()
        .copied()
        .find(|candidate| *candidate == trimmed)
        .map(|value| Some(value.to_owned()))
        .ok_or_else(|| {
            anyhow!(
                "memory profileSection must be one of: {}",
                PROFILE_SECTIONS.join(", ")
            )
        })
}

pub(super) fn is_session_profile_section(scope: &str, kind: &str, section: Option<&str>) -> bool {
    scope == "session"
        && kind == "fact"
        && matches!(section, Some("current_focus" | "recent_activity"))
}

pub fn effective_profile_section(
    scope: &str,
    stored: Option<&str>,
    kind: &str,
    status: &str,
) -> Option<String> {
    if scope != "global" {
        return stored
            .and_then(|value| normalize_profile_section(Some(value)).ok().flatten())
            .filter(|section| is_session_profile_section(scope, kind, Some(section)));
    }
    stored
        .and_then(|value| normalize_profile_section(Some(value)).ok().flatten())
        .or_else(|| Some(legacy_profile_section(kind, status).to_string()))
}

/// Format an epoch-ms timestamp in host local time as `YYYY-MM-DD HH:mm` so
/// models can read exact memory/session times without decoding raw Unix ms.
pub fn ms_to_local_minute(ms: i64) -> String {
    use chrono::{Local, TimeZone};
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

/// Format an epoch-ms timestamp with explicit local UTC offset (e.g. `2026-12-03T23:23+08:00`)
/// so models comparing UTC chat timestamps and local memory records never miscalculate offsets.
pub fn ms_to_local_iso(ms: i64) -> String {
    use chrono::{Local, TimeZone};
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%dT%H:%M%:z").to_string())
        .unwrap_or_default()
}

pub fn build_memory_write_guidance(content: &str, status: &str, hot_count: i64) -> Option<String> {
    let mut hints = Vec::new();
    let chars = content.chars().count();
    if chars > CONCISE_MEMORY_SOFT_CHARS {
        hints.push(format!(
            "Card is verbose ({chars} chars; target <=300 chars). Condense to conclusion, reason, status, and next step; omit line numbers, diffs, and test logs."
        ));
    }
    if is_hot_status(status) && hot_count > HOT_MEMORY_LIMIT as i64 {
        hints.push(format!(
            "Hot working set is {hot_count}/{HOT_MEMORY_LIMIT}. Reuse topicKey to update in place, mark settled topics done/abandoned, or use status='reference' for non-active notes."
        ));
    }
    if hints.is_empty() {
        None
    } else {
        Some(hints.join(" "))
    }
}

impl Database {
    /// Locate an existing non-deleted record sharing the same topic key within
    /// the caller's isolation partition. For `daily` scope this intentionally
    /// matches across calendar days within the exact same partition (`$[0]`)
    /// so ongoing topics update in place instead of spawning daily duplicates.
    pub(super) fn find_existing_topic_id(
        &self,
        scope: &str,
        scope_key: &str,
        topic_key: &str,
    ) -> Result<Option<String>> {
        if scope == "daily" {
            return self
                .conn
                .query_row(
                    "SELECT id FROM memory_records
                     WHERE scope = 'daily'
                       AND topic_key = ?1
                       AND deleted_at IS NULL
                       AND json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]')
                           IS json_extract(?2, '$[0]')
                     ORDER BY updated_at DESC, id
                     LIMIT 1",
                    params![topic_key, scope_key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(Into::into);
        }
        self.conn
            .query_row(
                "SELECT id FROM memory_records
                 WHERE scope = ?1 AND scope_key = ?2 AND topic_key = ?3 AND deleted_at IS NULL
                 ORDER BY updated_at DESC, id
                 LIMIT 1",
                params![scope, scope_key, topic_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Count hot (`active`/`waiting`) and cold (`done`/`abandoned`/`reference`)
    /// non-deleted records visible to this session.
    pub(super) fn count_visible_hot_and_cold(
        &self,
        session_id: &str,
        project_path: Option<&str>,
        cross_project: bool,
        allow_profile: bool,
    ) -> Result<(i64, i64)> {
        if cross_project {
            let hot: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM memory_records WHERE deleted_at IS NULL AND (?1 OR source != 'assistant-profile') AND status IN ('active', 'waiting')",
                [allow_profile],
                |r| r.get(0),
            )?;
            let cold: i64 = self.conn.query_row(
                "SELECT COUNT(*) FROM memory_records WHERE deleted_at IS NULL AND (?1 OR source != 'assistant-profile') AND status IN ('done', 'abandoned', 'reference')",
                [allow_profile],
                |r| r.get(0),
            )?;
            return Ok((hot, cold));
        }
        let project_key = project_path
            .and_then(canonical_project_path)
            .unwrap_or_default();
        let sample_daily_key = self.session_daily_memory_key(session_id, project_path, None)?;
        let where_visible = "deleted_at IS NULL AND (?4 OR source != 'assistant-profile') AND (
            (scope = 'global' AND scope_key = '')
            OR (scope = 'session' AND scope_key = ?1)
            OR (?2 != '' AND scope = 'project' AND scope_key = ?2)
            OR (scope = 'daily' AND json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]') IS json_extract(?3, '$[0]'))
        )";
        let hot: i64 = self.conn.query_row(
            &format!("SELECT COUNT(*) FROM memory_records WHERE {where_visible} AND status IN ('active', 'waiting')"),
            params![session_id, project_key, sample_daily_key,allow_profile],
            |r| r.get(0),
        )?;
        let cold: i64 = self.conn.query_row(
            &format!("SELECT COUNT(*) FROM memory_records WHERE {where_visible} AND status IN ('done', 'abandoned', 'reference')"),
            params![session_id, project_key, sample_daily_key,allow_profile],
            |r| r.get(0),
        )?;
        Ok((hot, cold))
    }
}

pub(super) fn ensure_memory_target(
    db: &Database,
    id: &str,
    scope: &str,
    scope_key: &str,
    include_deleted: bool,
) -> Result<()> {
    let record = db
        .memory_get(id, include_deleted)?
        .ok_or_else(|| anyhow!("memory not found"))?;
    if record.scope != scope || record.scope_key != scope_key {
        return Err(anyhow!("memory does not belong to the requested scope"));
    }
    if !include_deleted && record.deleted_at.is_some() {
        return Err(anyhow!("memory is forgotten"));
    }
    if include_deleted && record.deleted_at.is_none() {
        return Err(anyhow!("memory is not forgotten"));
    }
    Ok(())
}

pub(super) fn memory_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryRecord> {
    memory_from_row_at(row, 0)
}

pub(super) fn memory_from_row_at(
    row: &rusqlite::Row<'_>,
    offset: usize,
) -> rusqlite::Result<MemoryRecord> {
    let scope: String = row.get(offset + 1)?;
    let kind: String = row.get(offset + 5)?;
    let status: String = row.get(offset + 15)?;
    let source: String = row.get(offset + 6)?;
    let stored_profile_section: Option<String> = row.get(offset + 17)?;
    Ok(MemoryRecord {
        id: row.get(offset)?,
        scope: scope.clone(),
        scope_key: row.get(offset + 2)?,
        title: row.get(offset + 3)?,
        content: row.get(offset + 4)?,
        kind: kind.clone(),
        source: source.clone(),
        confidence: row.get(offset + 7)?,
        pinned: row.get(offset + 8)?,
        created_at: row.get(offset + 9)?,
        updated_at: row.get(offset + 10)?,
        accessed_at: row.get(offset + 11)?,
        deleted_at: row.get(offset + 12)?,
        revision: row.get(offset + 13)?,
        topic_key: row.get(offset + 14)?,
        status: status.clone(),
        project_tag: row.get(offset + 16)?,
        profile_section: effective_profile_section(
            &scope,
            stored_profile_section.as_deref(),
            &kind,
            &status,
        ),
    })
}

pub(super) fn normalize_memory_scope(scope: &str, scope_key: &str) -> Result<(String, String)> {
    match scope.trim() {
        "daily" => {
            let (project, date): (Option<String>, String) =
                serde_json::from_str(scope_key).map_err(|_| anyhow!("invalid daily memory key"))?;
            Ok((
                "daily".into(),
                daily_memory_key(project.as_deref(), Some(&date))?,
            ))
        }
        "global" => Ok(("global".into(), String::new())),
        "project" => Ok((
            "project".into(),
            canonical_project_path(scope_key)
                .ok_or_else(|| anyhow!("project memory scope requires a valid project path"))?,
        )),
        "session" => {
            let key = scope_key.trim();
            if key.is_empty() {
                Err(anyhow!("session memory scope requires a session id"))
            } else {
                Ok(("session".into(), key.to_string()))
            }
        }
        other => Err(anyhow!(
            "memory scope must be daily, global, project, or session (got {other})"
        )),
    }
}

pub(super) fn reject_sensitive_memory(content: &str) -> Result<()> {
    let lower = content.to_ascii_lowercase();
    let sensitive = [
        "-----begin ",
        "api_key=",
        "apikey=",
        "authorization: bearer",
        "password=",
        "secret=",
        "token=",
    ];
    if sensitive.iter().any(|marker| lower.contains(marker)) {
        return Err(anyhow!(
            "memory content appears to contain a secret; save a reference instead"
        ));
    }
    Ok(())
}

/// Trusted partition + local calendar date, never a model-provided workspace path.
pub fn daily_memory_key(project_path: Option<&str>, date: Option<&str>) -> Result<String> {
    let date = match date {
        Some(value) => {
            let parsed = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .map_err(|_| anyhow!("date must be YYYY-MM-DD"))?;
            if parsed.format("%Y-%m-%d").to_string() != value {
                return Err(anyhow!("date must be YYYY-MM-DD"));
            }
            value.to_string()
        }
        None => chrono::Local::now().format("%Y-%m-%d").to_string(),
    };
    // Reserved Host-derived identity partition; never interpreted as a filesystem path.
    let project = project_path.and_then(|path| {
        if path.starts_with("assistant-memory:") {
            Some(path.to_string())
        } else {
            canonical_project_path(path)
        }
    });
    Ok(serde_json::to_string(&(project, date))?)
}
