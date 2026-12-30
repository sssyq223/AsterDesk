use super::*;

mod active;
mod profile_context;
mod profile_documents;
mod reconciliation;
mod search;
mod structured;

pub(crate) use search::{
    candidate_matches_query, filter_and_rank_memory_records, text_matches_lexical_query,
};
pub use structured::{
    build_memory_write_guidance, daily_memory_key, effective_profile_section, is_hot_status,
    ms_to_local_iso, ms_to_local_minute, normalize_profile_section, normalize_project_tag,
    normalize_status, normalize_topic_key, status_recall_boost, MemoryMeta, MemoryMetaPatch,
    CONCISE_MEMORY_SOFT_CHARS, HOT_MEMORY_LIMIT, MEMORY_STATUSES, PROFILE_SECTIONS,
};
use structured::{
    ensure_memory_target, is_session_profile_section, memory_from_row, memory_from_row_at,
    normalize_memory_scope, reject_sensitive_memory,
};

pub const MAX_MEMORY_TITLE_BYTES: usize = 256;
pub const MAX_MEMORY_CONTENT_BYTES: usize = 16 * 1024;
pub const MAX_MEMORY_RESULTS: usize = 50;

const MEMORY_KINDS: [&str; 5] = ["fact", "preference", "decision", "procedure", "constraint"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    pub id: String,
    pub scope: String,
    pub scope_key: String,
    pub title: String,
    pub content: String,
    pub kind: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    pub pinned: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub accessed_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
    pub revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub topic_key: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_section: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResult {
    #[serde(flatten)]
    pub memory: MemoryRecord,
    pub score: f64,
    pub snippet: String,
    /// Higher is better, independent of the raw search score exposed to callers.
    #[serde(skip)]
    recall_relevance: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecallResult {
    #[serde(flatten)]
    pub memory: MemoryRecord,
    pub score: f64,
    pub relevance: f64,
    pub scope_boost: f64,
    pub snippet: String,
    pub source_scope: String,
    pub sort_reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCandidate {
    pub id: String,
    pub session_id: String,
    pub scope: String,
    pub scope_key: String,
    pub title: String,
    pub content: String,
    pub kind: String,
    pub source: String,
    pub confidence: Option<f64>,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub resolved_at: Option<i64>,
}

impl Database {
    fn candidate_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryCandidate> {
        Ok(MemoryCandidate {
            id: row.get(0)?,
            session_id: row.get(1)?,
            scope: row.get(2)?,
            scope_key: row.get(3)?,
            title: row.get(4)?,
            content: row.get(5)?,
            kind: row.get(6)?,
            confidence: row.get(7)?,
            source: row.get(8)?,
            status: row.get(9)?,
            created_at: row.get(10)?,
            updated_at: row.get(11)?,
            resolved_at: row.get(12)?,
        })
    }
    pub fn memory_candidate_create(
        &self,
        session_id: &str,
        scope: &str,
        scope_key: &str,
        title: &str,
        content: &str,
        kind: &str,
        source: &str,
        confidence: Option<f64>,
    ) -> Result<MemoryCandidate> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return Err(anyhow!("candidate session id must not be blank"));
        }
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let title = title.trim();
        let content = content.trim();
        let kind = kind.trim();
        let source = source.trim();
        if title.is_empty() || content.is_empty() {
            return Err(anyhow!("candidate title and content must not be blank"));
        }
        if title.len() > MAX_MEMORY_TITLE_BYTES || content.len() > MAX_MEMORY_CONTENT_BYTES {
            return Err(anyhow!("candidate exceeds memory size limits"));
        }
        if !MEMORY_KINDS.contains(&kind) {
            return Err(anyhow!("invalid memory candidate kind"));
        }
        if let Some(value) = confidence {
            if !value.is_finite() || !(0.0..=1.0).contains(&value) {
                return Err(anyhow!("invalid memory candidate confidence"));
            }
        }
        reject_sensitive_memory(title)?;
        reject_sensitive_memory(content)?;
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO memory_candidates (id, session_id, scope, scope_key, title, content, kind, confidence, source, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?10)",
            params![id, session_id, scope, scope_key, title, content, kind, confidence, source, now],
        )?;
        let candidate = self
            .memory_candidate_get(&id)?
            .ok_or_else(|| anyhow!("candidate disappeared after create"))?;
        crate::audit::append(
            self,
            "memory_candidate_created",
            Some(session_id),
            serde_json::json!({ "candidateId": candidate.id, "scope": candidate.scope, "kind": candidate.kind }),
        )?;
        Ok(candidate)
    }

    pub fn memory_candidate_get(&self, id: &str) -> Result<Option<MemoryCandidate>> {
        self.conn.query_row(
            "SELECT id, session_id, scope, scope_key, title, content, kind, confidence, source, status, created_at, updated_at, resolved_at FROM memory_candidates WHERE id = ?1",
            params![id.trim()], Self::candidate_from_row,
        ).optional().map_err(Into::into)
    }

    pub fn memory_candidate_list(
        &self,
        session_id: &str,
        scope: Option<&str>,
        include_resolved: bool,
        limit: usize,
    ) -> Result<Vec<MemoryCandidate>> {
        let limit = limit.clamp(1, 100) as i64;
        let mut sql = String::from("SELECT id, session_id, scope, scope_key, title, content, kind, confidence, source, status, created_at, updated_at, resolved_at FROM memory_candidates WHERE session_id = ?1");
        if let Some(scope) = scope {
            sql.push_str(" AND scope = ?2");
            if !include_resolved {
                sql.push_str(" AND status = 'pending'");
            }
            sql.push_str(" ORDER BY created_at DESC LIMIT ?3");
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![session_id, scope, limit], Self::candidate_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            return Ok(rows);
        }
        if !include_resolved {
            sql.push_str(" AND status = 'pending'");
        }
        sql.push_str(" ORDER BY created_at DESC LIMIT ?2");
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params![session_id, limit], Self::candidate_from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn memory_candidate_resolve(
        &self,
        session_id: &str,
        id: &str,
        accept: bool,
        title: Option<&str>,
        content: Option<&str>,
        kind: Option<&str>,
        confidence: Option<f64>,
        scope_key: &str,
    ) -> Result<Option<MemoryCandidate>> {
        let candidate = self
            .memory_candidate_get(id)?
            .ok_or_else(|| anyhow!("memory candidate not found"))?;
        if candidate.session_id != session_id {
            return Err(anyhow!("memory candidate does not belong to this session"));
        }
        if candidate.status != "pending" {
            return Ok(Some(candidate));
        }
        let now = now_ms();
        if accept {
            let compaction_source = self.memory_compaction_source(id)?;
            let source = compaction_source.as_ref();
            let profile_section = source.and_then(|value| value["profileSection"].as_str());
            let status = source.and_then(|value| {
                (value["kind"] == "open_item" || value["uncertain"] == true).then_some("waiting")
            });
            let saved = self.memory_save_internal(
                None,
                &candidate.scope,
                scope_key,
                title.unwrap_or(&candidate.title),
                content.unwrap_or(&candidate.content),
                kind.unwrap_or(&candidate.kind),
                "user-confirmed",
                confidence.or(candidate.confidence),
                false,
                MemoryMeta {
                    profile_section,
                    status,
                    ..MemoryMeta::default()
                },
                "memory_candidate_accepted",
            )?;
            self.copy_memory_compaction_source(id, &saved.id)?;
            self.conn.execute("UPDATE memory_candidates SET status = 'accepted', updated_at = ?1, resolved_at = ?1 WHERE id = ?2", params![now, id])?;
            crate::audit::append(
                self,
                "memory_candidate_saved",
                Some(session_id),
                serde_json::json!({ "candidateId": id, "memoryId": saved.id }),
            )?;
        } else {
            self.conn.execute("UPDATE memory_candidates SET status = 'rejected', updated_at = ?1, resolved_at = ?1 WHERE id = ?2", params![now, id])?;
            crate::audit::append(
                self,
                "memory_candidate_rejected",
                Some(session_id),
                serde_json::json!({ "candidateId": id }),
            )?;
        }
        self.memory_candidate_get(id)
    }
    pub fn memory_get(&self, id: &str, include_deleted: bool) -> Result<Option<MemoryRecord>> {
        let id = id.trim();
        if id.is_empty() {
            return Err(anyhow!("memory id must not be blank"));
        }
        let sql = if include_deleted {
            "SELECT id, scope, scope_key, title, content, kind, source, confidence,
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision,
                    topic_key, status, project_tag, profile_section
             FROM memory_records WHERE id = ?1"
        } else {
            "SELECT id, scope, scope_key, title, content, kind, source, confidence,
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision,
                    topic_key, status, project_tag, profile_section
             FROM memory_records WHERE id = ?1 AND deleted_at IS NULL"
        };
        self.conn
            .query_row(sql, params![id], memory_from_row)
            .optional()
            .map_err(Into::into)
    }

    pub fn memory_save(
        &self,
        id: Option<&str>,
        scope: &str,
        scope_key: &str,
        title: &str,
        content: &str,
        kind: &str,
        source: &str,
        confidence: Option<f64>,
        pinned: bool,
    ) -> Result<MemoryRecord> {
        self.memory_save_with_meta(
            id,
            scope,
            scope_key,
            title,
            content,
            kind,
            source,
            confidence,
            pinned,
            MemoryMeta::default(),
        )
    }

    pub fn memory_save_with_meta(
        &self,
        id: Option<&str>,
        scope: &str,
        scope_key: &str,
        title: &str,
        content: &str,
        kind: &str,
        source: &str,
        confidence: Option<f64>,
        pinned: bool,
        meta: MemoryMeta<'_>,
    ) -> Result<MemoryRecord> {
        self.memory_save_internal(
            id,
            scope,
            scope_key,
            title,
            content,
            kind,
            source,
            confidence,
            pinned,
            meta,
            "memory_saved",
        )
    }

    pub fn memory_auto_save(
        &self,
        project_path: Option<&str>,
        title: &str,
        content: &str,
        kind: &str,
        confidence: Option<f64>,
    ) -> Result<MemoryRecord> {
        let scope_key = project_path
            .and_then(canonical_project_path)
            .ok_or_else(|| anyhow!("automatic project memory requires a session project"))?;
        self.memory_save_internal(
            None,
            "project",
            &scope_key,
            title,
            content,
            kind,
            "runtime-auto",
            confidence,
            false,
            MemoryMeta::default(),
            "memory_auto_saved",
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn memory_save_internal(
        &self,
        id: Option<&str>,
        scope: &str,
        scope_key: &str,
        title: &str,
        content: &str,
        kind: &str,
        source: &str,
        confidence: Option<f64>,
        pinned: bool,
        meta: MemoryMeta<'_>,
        audit_kind: &str,
    ) -> Result<MemoryRecord> {
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let title = title.trim();
        let content = content.trim();
        let kind = kind.trim();
        let source = source.trim();
        let topic_key = normalize_topic_key(meta.topic_key)?;
        let status = normalize_status(meta.status)?;
        let project_tag = normalize_project_tag(meta.project_tag)?;
        let profile_section = normalize_profile_section(meta.profile_section)?;
        if profile_section.is_some()
            && scope != "global"
            && !is_session_profile_section(&scope, kind, profile_section.as_deref())
        {
            return Err(anyhow!(
                "profile section is incompatible with memory scope or kind"
            ));
        }
        if title.is_empty() {
            return Err(anyhow!("memory title must not be blank"));
        }
        if content.is_empty() {
            return Err(anyhow!("memory content must not be blank"));
        }
        if title.len() > MAX_MEMORY_TITLE_BYTES {
            return Err(anyhow!(
                "memory title exceeds {} bytes",
                MAX_MEMORY_TITLE_BYTES
            ));
        }
        if content.len() > MAX_MEMORY_CONTENT_BYTES {
            return Err(anyhow!(
                "memory content exceeds {} bytes",
                MAX_MEMORY_CONTENT_BYTES
            ));
        }
        if !MEMORY_KINDS.contains(&kind) {
            return Err(anyhow!(
                "memory kind must be one of: {}",
                MEMORY_KINDS.join(", ")
            ));
        }
        if let Some(confidence) = confidence {
            if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
                return Err(anyhow!("memory confidence must be between 0 and 1"));
            }
        }
        if scope == "project" && scope_key.trim().is_empty() {
            return Err(anyhow!("project memory requires a scope key"));
        }
        if scope == "session" && scope_key.trim().is_empty() {
            return Err(anyhow!("session memory requires a scope key"));
        }
        if scope == "global" && !scope_key.trim().is_empty() {
            return Err(anyhow!("global memory must not have a scope key"));
        }
        reject_sensitive_memory(title)?;
        reject_sensitive_memory(content)?;
        if let Some(ref key) = topic_key {
            reject_sensitive_memory(key)?;
        }
        if let Some(ref tag) = project_tag {
            reject_sensitive_memory(tag)?;
        }
        let mut upserted_id: Option<String> = None;
        let mut effective_audit_kind = audit_kind;
        if id.is_none() {
            if let Some(ref key) = topic_key {
                if let Some(existing_id) = self.find_existing_topic_id(&scope, &scope_key, key)? {
                    upserted_id = Some(existing_id);
                    effective_audit_kind = "memory_topic_upserted";
                }
            }
        }
        if id.is_none() && upserted_id.is_none() {
            let existing: Option<String> = self
                .conn
                .query_row(
                    "SELECT id FROM memory_records
                 WHERE scope=?1 AND scope_key=?2 AND title=?3 AND content=?4 AND kind=?5
                   AND (source = 'assistant-profile') = (?9 = 'assistant-profile')
                   AND status=?6 AND COALESCE(topic_key,'')=COALESCE(?7,'')
                   AND COALESCE(project_tag,'')=COALESCE(?8,'') AND deleted_at IS NULL
                 LIMIT 1",
                    params![
                        scope,
                        scope_key,
                        title,
                        content,
                        kind,
                        status,
                        topic_key,
                        project_tag,
                        source
                    ],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(existing) = existing {
                return self
                    .memory_get(&existing, false)?
                    .ok_or_else(|| anyhow!("memory disappeared"));
            }
        }
        let id = id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .or(upserted_id)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO memory_records
               (id, scope, scope_key, title, content, kind, source, confidence,
                pinned, created_at, updated_at, accessed_at, deleted_at, revision,
                topic_key, status, project_tag, profile_section)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?10, NULL, 1, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
               scope = excluded.scope,
               scope_key = excluded.scope_key,
               title = excluded.title,
               content = excluded.content,
               kind = excluded.kind,
               source = excluded.source,
               confidence = excluded.confidence,
               pinned = excluded.pinned,
               updated_at = excluded.updated_at,
               accessed_at = excluded.accessed_at,
               deleted_at = NULL,
               revision = memory_records.revision + 1,
               topic_key = excluded.topic_key,
               status = excluded.status,
               project_tag = excluded.project_tag,
               profile_section = excluded.profile_section",
            params![
                id,
                scope,
                scope_key,
                title,
                content,
                kind,
                source,
                confidence,
                pinned,
                now,
                topic_key,
                status,
                project_tag,
                profile_section
            ],
        )?;
        let record = self
            .memory_get(&id, true)?
            .ok_or_else(|| anyhow!("memory disappeared after save"))?;
        crate::audit::append(
            self,
            effective_audit_kind,
            None,
            serde_json::json!({
                "memoryId": record.id,
                "scope": record.scope,
                "scopeKey": record.scope_key,
                "kind": record.kind,
                "status": record.status,
                "topicKey": record.topic_key,
                "projectTag": record.project_tag,
                "source": record.source,
                "revision": record.revision
            }),
        )?;
        Ok(record)
    }

    pub fn memory_update(
        &self,
        id: &str,
        expected_revision: Option<i64>,
        title: Option<&str>,
        content: Option<&str>,
        kind: Option<&str>,
        confidence: Option<Option<f64>>,
        pinned: Option<bool>,
    ) -> Result<MemoryRecord> {
        self.memory_update_with_meta(
            id,
            expected_revision,
            title,
            content,
            kind,
            confidence,
            pinned,
            MemoryMetaPatch::default(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn memory_update_with_meta(
        &self,
        id: &str,
        expected_revision: Option<i64>,
        title: Option<&str>,
        content: Option<&str>,
        kind: Option<&str>,
        confidence: Option<Option<f64>>,
        pinned: Option<bool>,
        meta: MemoryMetaPatch<'_>,
    ) -> Result<MemoryRecord> {
        let current = self
            .memory_get(id, false)?
            .ok_or_else(|| anyhow!("memory not found"))?;
        if let Some(expected_revision) = expected_revision {
            if expected_revision != current.revision {
                return Err(anyhow!(
                    "memory revision conflict: expected {}, current {}",
                    expected_revision,
                    current.revision
                ));
            }
        }
        if title.is_none()
            && content.is_none()
            && kind.is_none()
            && confidence.is_none()
            && pinned.is_none()
            && meta.is_empty()
        {
            return Err(anyhow!("memory update requires at least one field"));
        }
        let source = current.source.clone();
        let next_topic = match meta.topic_key {
            Some(v) => v,
            None => current.topic_key.as_deref(),
        };
        let next_status = meta.status.unwrap_or(&current.status);
        let next_project_tag = match meta.project_tag {
            Some(v) => v,
            None => current.project_tag.as_deref(),
        };
        let next_profile_section = match meta.profile_section {
            Some(v) => v,
            None => current.profile_section.as_deref(),
        };
        let normalized_profile_section = normalize_profile_section(next_profile_section)?;
        if normalized_profile_section.is_some()
            && current.scope != "global"
            && !is_session_profile_section(
                &current.scope,
                kind.unwrap_or(&current.kind),
                normalized_profile_section.as_deref(),
            )
        {
            return Err(anyhow!(
                "profile section is incompatible with memory scope or kind"
            ));
        }
        self.memory_save_internal(
            Some(&current.id),
            &current.scope,
            &current.scope_key,
            title.unwrap_or(&current.title),
            content.unwrap_or(&current.content),
            kind.unwrap_or(&current.kind),
            &source,
            confidence.unwrap_or(current.confidence),
            pinned.unwrap_or(current.pinned),
            MemoryMeta {
                topic_key: next_topic,
                status: Some(next_status),
                project_tag: next_project_tag,
                profile_section: next_profile_section,
            },
            "memory_updated",
        )
    }

    pub fn memory_forget(&self, id: &str) -> Result<bool> {
        let id = id.trim();
        if id.is_empty() {
            return Err(anyhow!("memory id must not be blank"));
        }
        let now = now_ms();
        let changed = self.conn.execute(
            "UPDATE memory_records SET deleted_at = ?1, updated_at = ?1, revision = revision + 1
             WHERE id = ?2 AND deleted_at IS NULL",
            params![now, id],
        )?;
        if changed > 0 {
            crate::audit::append(
                self,
                "memory_forgotten",
                None,
                serde_json::json!({ "memoryId": id }),
            )?;
        }
        Ok(changed > 0)
    }

    /// Restore a forgotten record without changing its identity. This mirrors
    /// the reversible-delete workflow used by mature memory stores: forgetting
    /// is safe by default, while explicit restore remains auditable.
    pub fn memory_restore(&self, id: &str) -> Result<Option<MemoryRecord>> {
        let id = id.trim();
        if id.is_empty() {
            return Err(anyhow!("memory id must not be blank"));
        }
        let now = now_ms();
        let changed = self.conn.execute(
            "UPDATE memory_records SET deleted_at = NULL, updated_at = ?1, revision = revision + 1
             WHERE id = ?2 AND deleted_at IS NOT NULL",
            params![now, id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let record = self
            .memory_get(id, false)?
            .ok_or_else(|| anyhow!("memory disappeared after restore"))?;
        crate::audit::append(
            self,
            "memory_restored",
            None,
            serde_json::json!({ "memoryId": id, "revision": record.revision }),
        )?;
        Ok(Some(record))
    }

    pub fn memory_list(
        &self,
        scope: &str,
        scope_key: &str,
        include_deleted: bool,
        limit: usize,
    ) -> Result<Vec<MemoryRecord>> {
        self.memory_list_visible(scope, scope_key, include_deleted, limit, true)
    }

    fn memory_list_visible(
        &self,
        scope: &str,
        scope_key: &str,
        include_deleted: bool,
        limit: usize,
        allow_profile: bool,
    ) -> Result<Vec<MemoryRecord>> {
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let limit = limit.clamp(1, MAX_MEMORY_RESULTS) as i64;
        let deleted = if include_deleted {
            ""
        } else {
            " AND deleted_at IS NULL"
        };
        let sql = format!(
            "SELECT id, scope, scope_key, title, content, kind, source, confidence,
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision,
                    topic_key, status, project_tag, profile_section
             FROM memory_records WHERE scope = ?1 AND scope_key = ?2{deleted} AND (?4 OR source != 'assistant-profile')
             ORDER BY pinned DESC, updated_at DESC LIMIT ?3"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(
            params![scope, scope_key, limit, allow_profile],
            memory_from_row,
        )?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Rebuild the human-readable project projection from SQLite's active records.
    /// SQLite remains authoritative; this file is never read for authorization.
    pub fn memory_sync_project_markdown(&self, project_path: &str) -> Result<()> {
        if crate::workspace::is_remote_project(project_path) {
            return Err(anyhow!("remote projects have no local memory file"));
        }
        let project_path = PathBuf::from(
            crate::db::canonical_project_path(project_path)
                .ok_or_else(|| anyhow!("project path is not a directory"))?,
        );
        let key = project_path.to_string_lossy().to_string();
        let records = self.memory_list("project", &key, false, MAX_MEMORY_RESULTS)?;
        let mut output = String::from("# Durable Project Memory\n\n");
        output.push_str(
            "> Generated from AsterDesk SQLite memory. Do not edit as an authorization source.\n\n",
        );
        let kinds = ["constraint", "decision", "procedure", "preference", "fact"];
        for kind in kinds {
            let matching = records
                .iter()
                .filter(|record| record.kind == kind)
                .collect::<Vec<_>>();
            if matching.is_empty() {
                continue;
            }
            output.push_str(&format!("## {}\n\n", kind[..1].to_uppercase() + &kind[1..]));
            for record in matching {
                let title = record.title.replace(['\r', '\n'], " ");
                let content = record.content.replace('\r', "").trim().to_string();
                output.push_str(&format!("### {}\n\n{}\n\n", title, content));
            }
        }
        if records.is_empty() {
            output.push_str("No durable project memory has been saved.\n");
        }
        let target = project_path.join("MEMORY.md");
        let temporary = project_path.join(".MEMORY.md.tmp");
        std::fs::write(&temporary, output)?;
        std::fs::rename(&temporary, &target)?;
        Ok(())
    }

    pub fn memory_search(
        &self,
        query: &str,
        scope: &str,
        scope_key: &str,
        include_global: bool,
        limit: usize,
    ) -> Result<Vec<MemorySearchResult>> {
        self.memory_search_visible(query, scope, scope_key, include_global, limit, true)
    }

    fn memory_search_visible(
        &self,
        query: &str,
        scope: &str,
        scope_key: &str,
        include_global: bool,
        limit: usize,
        allow_profile: bool,
    ) -> Result<Vec<MemorySearchResult>> {
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let scope_clause = if include_global {
            "((m.scope = ?2 AND m.scope_key = ?3) OR (m.scope = 'global' AND m.scope_key = ''))"
        } else {
            "m.scope = ?2 AND m.scope_key = ?3"
        };
        let scope_clause = if allow_profile {
            scope_clause.to_owned()
        } else {
            format!("({scope_clause}) AND m.source != 'assistant-profile'")
        };
        let results =
            self.search_memory_index(query, &scope_clause, &scope, &scope_key, "", limit)?;
        for result in &results {
            self.conn.execute(
                "UPDATE memory_records SET accessed_at = ?1 WHERE id = ?2",
                params![now_ms(), result.memory.id],
            )?;
        }
        crate::audit::append(
            self,
            "memory_searched",
            None,
            serde_json::json!({ "scope": scope, "includeGlobal": include_global, "resultCount": results.len() }),
        )?;
        Ok(results)
    }

    /// Search the only scopes visible to a session and apply deterministic ranking.
    pub fn memory_recall(
        &self,
        query: &str,
        session_id: &str,
        project_path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemoryRecallResult>> {
        let query = query.trim();
        if query.is_empty() {
            return Err(anyhow!("memory recall query must not be blank"));
        }
        let mut candidates = Vec::new();
        // Search across all dates in the caller's authorized daily partition so
        // cold reference notes and archived decisions remain recallable beyond
        // the 7-day hot window while preserving strict partition isolation.
        let sample_daily_key = self.session_daily_memory_key(session_id, project_path, None)?;
        let daily_matches = self.search_memory_index(
            query,
            "m.scope = ?2 AND json_extract(CASE WHEN json_valid(m.scope_key) THEN m.scope_key ELSE '[]' END, '$[0]') IS json_extract(?3, '$[0]')",
            "daily",
            &sample_daily_key,
            "",
            MAX_MEMORY_RESULTS,
        )?;
        for item in &daily_matches {
            self.conn.execute(
                "UPDATE memory_records SET accessed_at = ?1 WHERE id = ?2",
                params![now_ms(), item.memory.id],
            )?;
        }
        for item in daily_matches {
            candidates.push((item, 2.0_f64));
        }
        if let Some(project_key) = project_path.map(canonical_project_path).flatten() {
            for item in
                self.memory_search(query, "project", &project_key, false, MAX_MEMORY_RESULTS)?
            {
                candidates.push((item, 3.0_f64));
            }
        }
        if !session_id.trim().is_empty() {
            for item in
                self.memory_search(query, "session", session_id, false, MAX_MEMORY_RESULTS)?
            {
                candidates.push((item, 2.0_f64));
            }
        }
        for item in self.memory_search_visible(
            query,
            "global",
            "",
            false,
            MAX_MEMORY_RESULTS,
            crate::assistant_identity::is_assistant(self, session_id)?,
        )? {
            candidates.push((item, 1.0_f64));
        }
        let mut results = candidates.into_iter().map(|(item, scope_boost)| {
            let relevance = item.recall_relevance;
            let confidence = item.memory.confidence.unwrap_or(0.5);
            let recency = 1.0 / (1.0 + ((now_ms() - item.memory.updated_at).max(0) as f64 / 86_400_000.0));
            let access = 1.0 / (1.0 + ((now_ms() - item.memory.accessed_at).max(0) as f64 / 86_400_000.0));
            let pinned = if item.memory.pinned { 1.0 } else { 0.0 };
            let status_boost = status_recall_boost(&item.memory.status);
            let score = relevance * 0.55 + scope_boost * 0.08 + pinned * 0.12 + confidence * 0.15 + recency * 0.07 + access * 0.03 + status_boost;
            let reason = format!("fts={relevance:.3}; scope={scope_boost:.1}; status={}; pinned={}; confidence={confidence:.2}; recency={recency:.3}; access={access:.3}", item.memory.status, item.memory.pinned);
            MemoryRecallResult { source_scope: item.memory.scope.clone(), sort_reason: reason, memory: item.memory, score, relevance, scope_boost, snippet: item.snippet }
        }).collect::<Vec<_>>();
        results.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.memory.pinned.cmp(&a.memory.pinned))
                .then_with(|| b.memory.updated_at.cmp(&a.memory.updated_at))
                .then_with(|| a.memory.id.cmp(&b.memory.id))
        });
        results.truncate(limit.clamp(1, MAX_MEMORY_RESULTS));
        crate::audit::append(
            self,
            "memory_recalled",
            None,
            serde_json::json!({ "sessionId": session_id, "resultCount": results.len() }),
        )?;
        Ok(results)
    }
}

impl Database {
    fn session_daily_memory_key(
        &self,
        session_id: &str,
        project: Option<&str>,
        date: Option<&str>,
    ) -> Result<String> {
        if crate::assistant_identity::is_assistant(self, session_id)? {
            return daily_memory_key(Some(&format!("assistant-memory:{session_id}")), date);
        }
        daily_memory_key(project, date)
    }

    /// Read only session metadata: never hydrate transcripts to authorize memory.
    pub fn memory_project_path(&self, session_id: &str) -> Result<Option<String>> {
        if crate::assistant_identity::is_assistant(self, session_id)? {
            return Ok(None);
        }
        self.conn.query_row("SELECT p.path FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?1 AND s.deleted_at IS NULL",
            params![session_id], |row| row.get::<_, Option<String>>(0)).optional()?
            .ok_or_else(|| anyhow!("memory session does not exist"))
    }
}
