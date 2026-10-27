use super::*;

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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResult {
    #[serde(flatten)]
    pub memory: MemoryRecord,
    pub score: f64,
    pub snippet: String,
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
                "memory_candidate_accepted",
            )?;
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
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision
             FROM memory_records WHERE id = ?1"
        } else {
            "SELECT id, scope, scope_key, title, content, kind, source, confidence,
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision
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
            "memory_auto_saved",
        )
    }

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
        audit_kind: &str,
    ) -> Result<MemoryRecord> {
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let title = title.trim();
        let content = content.trim();
        let kind = kind.trim();
        let source = source.trim();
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
        if id.is_none() {
            let existing: Option<String> = self.conn.query_row(
                "SELECT id FROM memory_records WHERE scope=?1 AND scope_key=?2 AND title=?3 AND content=?4 AND kind=?5 AND deleted_at IS NULL LIMIT 1",
                params![scope, scope_key, title, content, kind], |row| row.get(0)).optional()?;
            if let Some(existing) = existing { return self.memory_get(&existing, false)?.ok_or_else(|| anyhow!("memory disappeared")); }
        }
        let id = id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let now = now_ms();
        self.conn.execute(
            "INSERT INTO memory_records
               (id, scope, scope_key, title, content, kind, source, confidence,
                pinned, created_at, updated_at, accessed_at, deleted_at, revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?10, NULL, 1)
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
               revision = memory_records.revision + 1",
            params![id, scope, scope_key, title, content, kind, source, confidence, pinned, now],
        )?;
        let record = self
            .memory_get(&id, true)?
            .ok_or_else(|| anyhow!("memory disappeared after save"))?;
        crate::audit::append(
            self,
            audit_kind,
            None,
            serde_json::json!({
                "memoryId": record.id,
                "scope": record.scope,
                "scopeKey": record.scope_key,
                "kind": record.kind,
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
        {
            return Err(anyhow!("memory update requires at least one field"));
        }
        let source = current.source.clone();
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
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let limit = limit.clamp(1, MAX_MEMORY_RESULTS) as i64;
        let deleted = if include_deleted {
            ""
        } else {
            " AND deleted_at IS NULL"
        };
        let sql = format!(
            "SELECT id, scope, scope_key, title, content, kind, source, confidence,
                    pinned, created_at, updated_at, accessed_at, deleted_at, revision
             FROM memory_records WHERE scope = ?1 AND scope_key = ?2{deleted}
             ORDER BY pinned DESC, updated_at DESC LIMIT ?3"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params![scope, scope_key, limit], memory_from_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Rebuild the human-readable project projection from SQLite's active records.
    /// SQLite remains authoritative; this file is never read for authorization.
    pub fn memory_sync_project_markdown(&self, project_path: &str) -> Result<()> {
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
        let (scope, scope_key) = normalize_memory_scope(scope, scope_key)?;
        let scope_clause = if include_global {
            "((m.scope = ?2 AND m.scope_key = ?3) OR (m.scope = 'global' AND m.scope_key = ''))"
        } else {
            "m.scope = ?2 AND m.scope_key = ?3"
        };
        let results = self.search_memory_index(query, scope_clause, &scope, &scope_key, "", limit)?;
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

    /// Execute the shared full-text engine with a caller-authorized SQL scope.
    /// Scope clauses are internal constants; never pass model-provided SQL.
    fn search_memory_index(
        &self,
        query: &str,
        scope_clause: &str,
        scope: &str,
        scope_key: &str,
        date: &str,
        limit: usize,
    ) -> Result<Vec<MemorySearchResult>> {
        let query = query.trim();
        if query.is_empty() {
            return Err(anyhow!("memory search query must not be blank"));
        }
        // Model queries are literal terms, not executable FTS expressions. Keep
        // the existing input bound; discard tokenless terms and duplicate weight.
        let mut terms = Vec::new();
        for raw in query.split_whitespace().take(16) {
            let term = raw.replace('"', "");
            if !term.chars().any(char::is_alphanumeric) { continue; }
            let term = format!("\"{term}\"");
            if !terms.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&term)) {
                terms.push(term);
            }
        }
        if terms.is_empty() { return Ok(Vec::new()); }
        let limit = limit.clamp(1, MAX_MEMORY_RESULTS) as i64;
        let sql = format!(
            "SELECT m.id, m.scope, m.scope_key, m.title, m.content, m.kind, m.source,
                    m.confidence, m.pinned, m.created_at, m.updated_at, m.accessed_at,
                    m.deleted_at, m.revision, bm25(memory_records_fts),
                    snippet(memory_records_fts, -1, '', '', '…', 24)
             FROM memory_records_fts
             JOIN memory_records m ON m.rowid = memory_records_fts.rowid
             WHERE memory_records_fts MATCH ?1 AND m.deleted_at IS NULL AND {scope_clause}
               AND (?4='' OR (m.scope='daily' AND json_extract(CASE WHEN json_valid(m.scope_key) THEN m.scope_key ELSE '[]' END, '$[1]')=?4))
             ORDER BY bm25(memory_records_fts), m.pinned DESC, m.updated_at DESC
             LIMIT ?5"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let mut search = |fts_query: &str| -> Result<Vec<MemorySearchResult>> {
            let rows = stmt.query_map(params![fts_query, scope, scope_key, date, limit], |row| {
                Ok(MemorySearchResult {
                    memory: memory_from_row_at(row, 0)?,
                    score: row.get(14)?,
                    snippet: row.get(15)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        };
        let results = search(&terms.join(" AND "))?;
        // Preserve successful all-term searches. On a miss, one bounded lexical
        // fallback uses the exact same authorization/date/deletion predicates.
        // This is partial keyword matching, not semantic similarity.
        if results.is_empty() && terms.len() > 1 {
            return search(&terms.join(" OR "));
        }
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
        // Bounded recent-day recall. Explicit date searches can reach older notes.
        let today = chrono::Local::now().date_naive();
        for offset in 0..7 {
            let date = (today - chrono::Duration::days(offset)).format("%Y-%m-%d").to_string();
            let key = self.session_daily_memory_key(session_id, project_path, Some(&date))?;
            for item in self.memory_search(query, "daily", &key, false, MAX_MEMORY_RESULTS)? {
                candidates.push((item, 2.0_f64));
            }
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
        for item in self.memory_search(query, "global", "", false, MAX_MEMORY_RESULTS)? {
            candidates.push((item, 1.0_f64));
        }
        let mut results = candidates.into_iter().map(|(item, scope_boost)| {
            let relevance = 1.0 / (1.0 + item.score.abs());
            let confidence = item.memory.confidence.unwrap_or(0.5);
            let recency = 1.0 / (1.0 + ((now_ms() - item.memory.updated_at).max(0) as f64 / 86_400_000.0));
            let access = 1.0 / (1.0 + ((now_ms() - item.memory.accessed_at).max(0) as f64 / 86_400_000.0));
            let pinned = if item.memory.pinned { 1.0 } else { 0.0 };
            let score = relevance * 0.55 + scope_boost * 0.08 + pinned * 0.12 + confidence * 0.15 + recency * 0.07 + access * 0.03;
            let reason = format!("fts={relevance:.3}; scope={scope_boost:.1}; pinned={}; confidence={confidence:.2}; recency={recency:.3}; access={access:.3}", item.memory.pinned);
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
    /// Small, keyword-free navigation index. Full records remain behind memory_get.
    pub fn active_memory_directory(
        &self,
        session_id: &str,
        scope: Option<&str>,
        date: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        self.require_active_memory(session_id)?;
        let mode: String = self.conn.query_row("SELECT mode FROM sessions WHERE id=?1 AND deleted_at IS NULL", params![session_id], |row| row.get(0))?;
        if mode != "agent" { return Err(anyhow!("memory directory requires Agent mode")); }
        let project = self.memory_project_path(session_id)?;
        let today = chrono::Local::now().date_naive();
        let mut partitions: Vec<(String, String, Option<String>)> = Vec::new();
        let cross_project = self.assistant_cross_project_read_allowed(session_id)?;
        let selected_scope = scope.or(if date.is_some() { Some("daily") } else { None });
        if cross_project {
            // Authorization expands navigation as well as search/get, not mutations.
            if let Some(scope) = selected_scope {
                if !["global", "project", "session", "daily"].contains(&scope) {
                    return Err(anyhow!("invalid directory scope"));
                }
                let day = if scope == "daily" {
                    let day = date.map(str::to_string).unwrap_or_else(|| today.to_string());
                    self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?;
                    Some(day)
                } else { None };
                partitions.push((scope.to_string(), String::new(), day));
            } else {
                for scope in ["global", "project", "session"] {
                    partitions.push((scope.to_string(), String::new(), None));
                }
                for days in 0..7 {
                    partitions.push(("daily".to_string(), String::new(), Some((today - chrono::Duration::days(days)).to_string())));
                }
            }
        } else if let Some(scope) = selected_scope {
            let (key, day) = match scope {
                "global" => (String::new(), None),
                "session" => (session_id.to_string(), None),
                "project" => (project.as_deref().and_then(canonical_project_path).ok_or_else(|| anyhow!("memory tool requires a workspace project"))?, None),
                "daily" => {
                    let day = date.map(str::to_string).unwrap_or_else(|| today.to_string());
                    (self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?, Some(day))
                }
                _ => return Err(anyhow!("invalid directory scope")),
            };
            partitions.push((scope.to_string(), key, day));
        } else {
            partitions.push(("global".to_string(), String::new(), None));
            if let Some(key) = project.as_deref().and_then(canonical_project_path) {
                partitions.push(("project".to_string(), key, None));
            }
            partitions.push(("session".to_string(), session_id.to_string(), None));
            for days in 0..7 {
                let day = (today - chrono::Duration::days(days)).to_string();
                partitions.push(("daily".to_string(), self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?, Some(day)));
            }
        }
        if offset > i64::MAX as usize { return Err(anyhow!("directory offset is too large")); }
        let page_size = limit.clamp(1, 20).min(if selected_scope.is_none() { 4 } else { 20 });
        let mut groups = Vec::new();
        // Reserve ample space for at most ten bounded group headers. Count UTF-8
        // bytes, not characters; long CJK previews cannot overflow this budget.
        let mut remaining_bytes = 10_000usize;
        let mut truncated = false;
        for (scope, key, day) in partitions {
            let total: i64 = self.conn.query_row("SELECT COUNT(*) FROM memory_records WHERE scope=?1 AND (scope_key=?2 OR (?3=1 AND (?1!='daily' OR json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[1]')=?4))) AND deleted_at IS NULL", params![scope, key, cross_project, day.as_deref().unwrap_or("")], |row| row.get(0))?;
            let mut stmt = self.conn.prepare(
                "SELECT id, substr(title,1,80), substr(content,1,120), kind, updated_at, revision
                 FROM memory_records WHERE scope=?1 AND (scope_key=?2 OR (?3=1 AND (?1!='daily' OR json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[1]')=?4))) AND deleted_at IS NULL
                 ORDER BY pinned DESC, updated_at DESC, id LIMIT ?5 OFFSET ?6"
            )?;
            let rows = stmt.query_map(params![scope, key, cross_project, day.as_deref().unwrap_or(""), page_size as i64, offset as i64], |row| {
                Ok(serde_json::json!({
                    "id": row.get::<_,String>(0)?, "title": row.get::<_,String>(1)?,
                    "preview": row.get::<_,String>(2)?, "kind": row.get::<_,String>(3)?,
                    "updatedAt": row.get::<_,i64>(4)?, "revision": row.get::<_,i64>(5)?
                }))
            })?;
            let mut entries = Vec::new();
            for entry in rows {
                let entry = entry?;
                let bytes = serde_json::to_vec(&entry)?.len() + 1;
                if bytes > remaining_bytes { truncated = true; break; }
                remaining_bytes -= bytes;
                entries.push(entry);
            }
            let next = offset + entries.len();
            let has_more = (next as i64) < total;
            groups.push(serde_json::json!({"scope":scope,"date":day,"total":total,"offset":offset,
                "nextOffset":if has_more { Some(next) } else { None },"hasMore":has_more,"entries":entries}));
        }
        let directory = serde_json::json!({"version":1,"today":today.to_string(),
            "projectAvailable":project.is_some(),"recentDays":7,"groups":groups,
            "assistantCrossProjectRead": self.assistant_cross_project_read_allowed(session_id)?,
            "truncated":truncated,"readWith":"memory_get","browseWith":"memory_list"});
        if serde_json::to_vec(&directory)?.len() > 16_000 { return Err(anyhow!("memory directory budget exceeded")); }
        crate::audit::append(self, "memory_directory_read", None,
            serde_json::json!({"sessionId":session_id,"scope":selected_scope,"offset":offset,"truncated":truncated}))?;
        Ok(directory)
    }

    pub fn active_memory_allowed(&self, session_id: &str) -> Result<bool> {
        let value = self.get_setting("activeMemory")?.unwrap_or(serde_json::json!({}));
        if crate::assistant_identity::is_assistant(self, session_id)? {
            return Ok(value.get("assistantEnabled").and_then(Value::as_bool).unwrap_or(true)
                && crate::sessions::session_exists(self, session_id)?);
        }
        Ok(value.get("enabled").and_then(Value::as_bool) == Some(true)
            && value.get("sessionIds").and_then(Value::as_array)
                .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(session_id)))
            && crate::sessions::session_exists(self, session_id)?)
    }

    pub fn require_active_memory(&self, session_id: &str) -> Result<()> {
        if !self.active_memory_allowed(session_id)? {
            return Err(anyhow!("active memory is disabled for this session"));
        }
        Ok(())
    }
    /// default scope. Project scope is derived from the persisted session root,
    /// never from an arbitrary tool argument.
    fn assistant_cross_project_read_allowed(&self, session_id: &str) -> Result<bool> {
        Ok(crate::assistant_identity::is_assistant(self, session_id)?
            && self.active_memory_allowed(session_id)?
            && self.get_setting("activeMemory")?.and_then(|v| v.get("assistantCrossProjectRead").and_then(Value::as_bool)).unwrap_or(false))
    }

    pub fn assistant_session_summaries(&self, session_id: &str, args: &Value) -> Result<Value> {
        if !self.assistant_cross_project_read_allowed(session_id)? { return Err(anyhow!("Cross-project read access is disabled")); }
        let query = args.get("sessionQuery").and_then(Value::as_str).unwrap_or("").trim();
        if query.len() > 256 { return Err(anyhow!("query too long")); }
        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0).min(100000) as i64;
        let mut stmt = self.conn.prepare_cached("SELECT s.id, s.title, p.path, s.updated_at,
            EXISTS(SELECT 1 FROM turns t WHERE t.session_id=s.id AND t.status='running')
            FROM sessions s LEFT JOIN projects p ON p.id=s.project_id
            WHERE s.deleted_at IS NULL AND s.id<>?1
            AND (?2='' OR instr(lower(COALESCE(s.title,'')),lower(?2))>0 OR instr(lower(COALESCE(p.path,'')),lower(?2))>0)
            ORDER BY s.updated_at DESC, s.id LIMIT 21 OFFSET ?3")?;
        let mut entries = stmt.query_map(params![session_id,query,offset], |row| Ok(serde_json::json!({
            "sessionId":row.get::<_,String>(0)?,"title":row.get::<_,Option<String>>(1)?,
            "projectPath":row.get::<_,Option<String>>(2)?,"updatedAt":row.get::<_,i64>(3)?,"running":row.get::<_,bool>(4)?
        })))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = entries.len()>20; entries.truncate(20);
        crate::audit::append(self,"assistant_session_directory_read",None,serde_json::json!({"sessionId":session_id,"count":entries.len(),"offset":offset}))?;
        Ok(serde_json::json!({"sessions":entries,"hasMore":has_more,"nextOffset":if has_more {Some(offset+20)} else {None},
            "notice":"Metadata only. A stopped turn is not proof of task completion; search handoff memories for verified progress."}))
    }

    fn assistant_memory_read(&self, tool: &str, args: &Value, session_id: &str) -> Result<Value> {
        let records: Vec<MemoryRecord> = if tool == "memory_get" {
            vec![self.memory_get(args.get("id").and_then(Value::as_str).unwrap_or_default(), false)?
                .ok_or_else(|| anyhow!("memory not found"))?]
        } else {
            let query = args.get("query").and_then(Value::as_str).unwrap_or_default().trim();
            if query.is_empty() || query.len() > 1024 { return Err(anyhow!("query must contain 1..1024 bytes")); }
            let scope = args.get("scope").and_then(Value::as_str).unwrap_or("");
            if !["", "global", "project", "session", "daily"].contains(&scope) { return Err(anyhow!("invalid scope")); }
            let date = args.get("date").and_then(Value::as_str).unwrap_or("");
            if !date.is_empty() { daily_memory_key(None, Some(date))?; }
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(8).clamp(1, MAX_MEMORY_RESULTS as u64) as usize;
            // The grant changes readable scope, not query semantics or ranking.
            self.search_memory_index(query, "(?2='' OR m.scope=?2)", scope, "", date, limit)?
                .into_iter().map(|result| result.memory).collect()
        };
        for record in &records {
            self.conn.execute("UPDATE memory_records SET accessed_at=?2 WHERE id=?1", params![record.id, now_ms()])?;
            crate::audit::append(self, "memory_read", None, serde_json::json!({
                "memoryId":record.id,"scope":record.scope,"revision":record.revision,
                "sessionId":session_id,"access":"assistantCrossProjectRead"
            }))?;
        }
        if tool == "memory_get" { return Ok(serde_json::to_value(&records[0])?); }
        Ok(serde_json::to_value(records.iter().map(|record| serde_json::json!({
            "id":record.id,"title":record.title,"scope":record.scope,"scopeKey":record.scope_key,
            "source":record.source,"updatedAt":record.updated_at,"revision":record.revision,
            "preview":record.content.chars().take(600).collect::<String>(),"readWith":"memory_get"
        })).collect::<Vec<_>>())?)
    }

    pub fn execute_memory_tool(
        &self,
        tool_name: &str,
        args: &Value,
        session_id: &str,
        project_path: Option<&str>,
    ) -> Result<Value> {
        self.require_active_memory(session_id)?;
        // This grant expands reads only. Mutations continue through the original
        // session/project ownership checks below, even when the grant is enabled.
        if matches!(tool_name, "memory_search" | "memory_recall" | "memory_get")
            && self.assistant_cross_project_read_allowed(session_id)?
        {
            return self.assistant_memory_read(tool_name, args, session_id);
        }
        let directory = args.get("view").and_then(Value::as_str) == Some("directory")
            || (args.get("view").is_none() && args.get("scope").is_none() && args.get("date").is_none());
        if tool_name == "memory_list" && directory {
            return self.active_memory_directory(session_id, args.get("scope").and_then(Value::as_str),
                args.get("date").and_then(Value::as_str), args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize,
                args.get("limit").and_then(Value::as_u64).unwrap_or(4) as usize);
        }
        let target = args.get("id").and_then(Value::as_str)
            .map(|id| self.memory_get(id, true)).transpose()?.flatten();
        let scope = args.get("scope").and_then(Value::as_str)
            .or_else(|| target.as_ref().map(|record| record.scope.as_str())).unwrap_or("daily");
        let target_date = target.as_ref().filter(|record| record.scope == "daily")
            .and_then(|record| serde_json::from_str::<(Option<String>, String)>(&record.scope_key).ok())
            .map(|(_, date)| date);
        let scope_key = match scope {
            "daily" => self.session_daily_memory_key(session_id, project_path, args.get("date").and_then(Value::as_str).or(target_date.as_deref()))?,
            "global" => String::new(),
            "session" => session_id.to_string(),
            "project" => project_path
                .ok_or_else(|| anyhow!("memory tool requires a workspace project"))
                .and_then(|path| {
                    canonical_project_path(path)
                        .ok_or_else(|| anyhow!("project path must not be blank"))
                })?,
            _ => return Err(anyhow!("memory scope must be daily, global, project, or session")),
        };
        if tool_name == "memory_recall" {
            return Ok(serde_json::to_value(
                self.memory_recall(
                    args.get("query")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    session_id,
                    project_path,
                    args.get("limit").and_then(Value::as_u64).unwrap_or(8) as usize,
                )?,
            )?);
        }
        if scope == "global" && tool_name == "memory_save" {
            let candidate = self.memory_candidate_create(
                session_id, "global", "",
                args.get("title").and_then(Value::as_str).unwrap_or_default(),
                args.get("content").and_then(Value::as_str).unwrap_or_default(),
                args.get("kind").and_then(Value::as_str).unwrap_or("preference"),
                &format!("agent:{session_id}"),
                args.get("confidence").and_then(Value::as_f64),
            )?;
            return Ok(serde_json::json!({"status": "pending_confirmation", "candidate": candidate}));
        }
        if scope == "global" && matches!(tool_name, "memory_update" | "memory_forget" | "memory_restore") {
            return Err(anyhow!(
                "global memory changes require explicit user confirmation"
            ));
        }
        match tool_name {
            "memory_get" => {
                let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
                ensure_memory_target(self, id, scope, &scope_key, false)?;
                let record = self
                    .memory_get(id, false)?
                    .ok_or_else(|| anyhow!("memory not found"))?;
                self.conn.execute(
                    "UPDATE memory_records SET accessed_at = ?1 WHERE id = ?2",
                    params![now_ms(), id],
                )?;
                crate::audit::append(
                    self,
                    "memory_read",
                    None,
                    serde_json::json!({
                        "memoryId": record.id,
                        "scope": record.scope,
                        "revision": record.revision
                    }),
                )?;
                Ok(serde_json::to_value(record)?)
            }
            "memory_search" => Ok(serde_json::to_value(
                self.memory_search(
                    args.get("query")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    scope,
                    &scope_key,
                    args.get("includeGlobal")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize,
                )?,
            )?),
            "memory_list" => Ok(serde_json::to_value(self.memory_list(
                scope,
                &scope_key,
                false,
                args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize,
            )?)?),
            "memory_save" => Ok(serde_json::to_value(
                self.memory_save(
                    None,
                    scope,
                    &scope_key,
                    args.get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    args.get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    args.get("kind").and_then(Value::as_str).unwrap_or("fact"),
                    &format!("agent:{session_id}"),
                    args.get("confidence").and_then(Value::as_f64),
                    args.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                )?,
            )?),
            "memory_update" => {
                let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
                ensure_memory_target(self, id, scope, &scope_key, false)?;
                Ok(serde_json::to_value(self.memory_update(
                    id,
                    args.get("expectedRevision").and_then(Value::as_i64),
                    args.get("title").and_then(Value::as_str),
                    args.get("content").and_then(Value::as_str),
                    args.get("kind").and_then(Value::as_str),
                    args.get("confidence").map(Value::as_f64),
                    args.get("pinned").and_then(Value::as_bool),
                )?)?)
            }
            "memory_forget" => {
                let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
                ensure_memory_target(self, id, scope, &scope_key, false)?;
                Ok(serde_json::json!({
                    "memoryId": id,
                    "forgotten": self.memory_forget(id)?,
                }))
            }
            "memory_restore" => {
                let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
                ensure_memory_target(self, id, scope, &scope_key, true)?;
                Ok(serde_json::to_value(self.memory_restore(id)?)?)
            }
            "memory_recall" => Ok(serde_json::to_value(
                self.memory_recall(
                    args.get("query")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    session_id,
                    project_path,
                    args.get("limit").and_then(Value::as_u64).unwrap_or(8) as usize,
                )?,
            )?),
            _ => Err(anyhow!("unknown memory tool: {tool_name}")),
        }
    }
}

fn ensure_memory_target(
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

fn memory_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryRecord> {
    memory_from_row_at(row, 0)
}

fn memory_from_row_at(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<MemoryRecord> {
    Ok(MemoryRecord {
        id: row.get(offset)?,
        scope: row.get(offset + 1)?,
        scope_key: row.get(offset + 2)?,
        title: row.get(offset + 3)?,
        content: row.get(offset + 4)?,
        kind: row.get(offset + 5)?,
        source: row.get(offset + 6)?,
        confidence: row.get(offset + 7)?,
        pinned: row.get(offset + 8)?,
        created_at: row.get(offset + 9)?,
        updated_at: row.get(offset + 10)?,
        accessed_at: row.get(offset + 11)?,
        deleted_at: row.get(offset + 12)?,
        revision: row.get(offset + 13)?,
    })
}

fn normalize_memory_scope(scope: &str, scope_key: &str) -> Result<(String, String)> {
    match scope.trim() {
        "daily" => {
            let (project, date): (Option<String>, String) = serde_json::from_str(scope_key)
                .map_err(|_| anyhow!("invalid daily memory key"))?;
            Ok(("daily".into(), daily_memory_key(project.as_deref(), Some(&date))?))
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

fn reject_sensitive_memory(content: &str) -> Result<()> {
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
            if parsed.format("%Y-%m-%d").to_string() != value { return Err(anyhow!("date must be YYYY-MM-DD")); }
            value.to_string()
        }
        None => chrono::Local::now().format("%Y-%m-%d").to_string(),
    };
    // Reserved Host-derived identity partition; never interpreted as a filesystem path.
    let project = project_path.and_then(|path| if path.starts_with("assistant-memory:") { Some(path.to_string()) } else { canonical_project_path(path) });
    Ok(serde_json::to_string(&(project, date))?)
}

impl Database {
    fn session_daily_memory_key(&self, session_id: &str, project: Option<&str>, date: Option<&str>) -> Result<String> {
        if crate::assistant_identity::is_assistant(self, session_id)? {
            return daily_memory_key(Some(&format!("assistant-memory:{session_id}")), date);
        }
        daily_memory_key(project, date)
    }

    /// Read only session metadata: never hydrate transcripts to authorize memory.
    pub fn memory_project_path(&self, session_id: &str) -> Result<Option<String>> {
        if crate::assistant_identity::is_assistant(self, session_id)? { return Ok(None); }
        self.conn.query_row("SELECT p.path FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?1 AND s.deleted_at IS NULL",
            params![session_id], |row| row.get::<_, Option<String>>(0)).optional()?
            .ok_or_else(|| anyhow!("memory session does not exist"))
    }
}
