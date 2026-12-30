use super::*;

fn attach_local_timestamps(mut value: Value, created_at: i64, updated_at: i64) -> Value {
    value["createdAtLocal"] = serde_json::json!(ms_to_local_minute(created_at));
    value["updatedAtLocal"] = serde_json::json!(ms_to_local_minute(updated_at));
    value["createdAtIso"] = serde_json::json!(ms_to_local_iso(created_at));
    value["updatedAtIso"] = serde_json::json!(ms_to_local_iso(updated_at));
    value
}

fn bounded_utf8_prefix(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end].to_string()
}

impl Database {
    /// Small, keyword-free navigation index. Full records remain behind memory_get.
    pub fn active_memory_directory(
        &self,
        session_id: &str,
        scope: Option<&str>,
        date: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        self.active_memory_directory_with_options(
            session_id, scope, date, offset, limit, false, false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn active_memory_directory_with_options(
        &self,
        session_id: &str,
        scope: Option<&str>,
        date: Option<&str>,
        offset: usize,
        limit: usize,
        include_archived: bool,
        allow_profile: bool,
    ) -> Result<Value> {
        self.require_active_memory(session_id)?;
        let mode: String = self.conn.query_row(
            "SELECT mode FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            params![session_id],
            |row| row.get(0),
        )?;
        if mode != "agent" {
            return Err(anyhow!("memory directory requires Agent mode"));
        }
        let project = self.memory_project_path(session_id)?;
        let today = chrono::Local::now().date_naive();
        let mut partitions: Vec<(String, String, Option<String>)> = Vec::new();
        let cross_project = self.assistant_cross_project_read_allowed(session_id)?;
        let selected_scope = scope.or(if date.is_some() { Some("daily") } else { None });
        if cross_project {
            // Authorization expands navigation to projects and non-foreign daily partitions,
            // while keeping session and other assistants' daily partitions strictly isolated.
            if let Some(scope) = selected_scope {
                if !["global", "project", "session", "daily"].contains(&scope) {
                    return Err(anyhow!("invalid directory scope"));
                }
                let (key, day) = match scope {
                    "session" => (session_id.to_string(), None),
                    "daily" => {
                        let day = date
                            .map(str::to_string)
                            .unwrap_or_else(|| today.to_string());
                        (
                            self.session_daily_memory_key(
                                session_id,
                                project.as_deref(),
                                Some(&day),
                            )?,
                            Some(day),
                        )
                    }
                    _ => (String::new(), None),
                };
                partitions.push((scope.to_string(), key, day));
            } else {
                partitions.push(("global".to_string(), String::new(), None));
                partitions.push(("project".to_string(), String::new(), None));
                partitions.push(("session".to_string(), session_id.to_string(), None));
                for days in 0..7 {
                    let day = (today - chrono::Duration::days(days)).to_string();
                    partitions.push((
                        "daily".to_string(),
                        self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?,
                        Some(day),
                    ));
                }
            }
        } else if let Some(scope) = selected_scope {
            let (key, day) = match scope {
                "global" => (String::new(), None),
                "session" => (session_id.to_string(), None),
                "project" => (
                    project
                        .as_deref()
                        .and_then(canonical_project_path)
                        .ok_or_else(|| anyhow!("memory tool requires a workspace project"))?,
                    None,
                ),
                "daily" => {
                    let day = date
                        .map(str::to_string)
                        .unwrap_or_else(|| today.to_string());
                    (
                        self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?,
                        Some(day),
                    )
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
                partitions.push((
                    "daily".to_string(),
                    self.session_daily_memory_key(session_id, project.as_deref(), Some(&day))?,
                    Some(day),
                ));
            }
        }
        if offset > i64::MAX as usize {
            return Err(anyhow!("directory offset is too large"));
        }
        let base_limit = limit.clamp(1, 20);
        let status_clause = if include_archived {
            ""
        } else {
            " AND status IN ('active', 'waiting')"
        };
        let profile_clause = if allow_profile {
            ""
        } else {
            " AND source != 'assistant-profile' AND COALESCE(profile_section,'') NOT IN ('current_focus','recent_activity')"
        };
        let mut groups = Vec::new();
        // Reserve ample space for bounded group headers. Count UTF-8 bytes,
        // not characters; long CJK previews cannot overflow this budget.
        let mut remaining_bytes = 10_000usize;
        let mut truncated = false;
        let format_entry = |row: &rusqlite::Row<'_>| -> rusqlite::Result<Value> {
            let updated_at = row.get::<_, i64>(4)?;
            let mut obj = serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "preview": row.get::<_, String>(2)?,
                "kind": row.get::<_, String>(3)?,
                "updatedAt": updated_at,
                "updatedAtLocal": ms_to_local_minute(updated_at),
                "revision": row.get::<_, i64>(5)?,
                "status": row.get::<_, String>(6)?,
            });
            if let Some(topic_key) = row.get::<_, Option<String>>(7)? {
                obj["topicKey"] = serde_json::json!(topic_key);
            }
            if let Some(project_tag) = row.get::<_, Option<String>>(8)? {
                obj["projectTag"] = serde_json::json!(project_tag);
            }
            Ok(obj)
        };
        for (scope, key, day) in partitions {
            let group_cap = if selected_scope.is_some() {
                20
            } else if scope == "project" || scope == "global" {
                6
            } else {
                4
            };
            let page_size = base_limit.min(group_cap);
            let total: i64 = self.conn.query_row(
                &format!(
                    "SELECT COUNT(*) FROM memory_records WHERE scope=?1 AND (scope_key=?2 OR (?3=1 AND ?1!='session' AND (?1!='daily' OR (json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[1]')=?4 AND (instr(COALESCE(json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]'), ''), 'assistant-memory:')!=1 OR json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]') IS json_extract(CASE WHEN json_valid(?2) THEN ?2 ELSE '[]' END, '$[0]')))))) AND deleted_at IS NULL{status_clause}{profile_clause}"
                ),
                params![scope, key, cross_project, day.as_deref().unwrap_or("")],
                |row| row.get(0),
            )?;
            let mut stmt = self.conn.prepare(&format!(
                "SELECT id, substr(title,1,80), substr(content,1,120), kind, updated_at, revision, status, topic_key, project_tag
                 FROM memory_records WHERE scope=?1 AND (scope_key=?2 OR (?3=1 AND ?1!='session' AND (?1!='daily' OR (json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[1]')=?4 AND (instr(COALESCE(json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]'), ''), 'assistant-memory:')!=1 OR json_extract(CASE WHEN json_valid(scope_key) THEN scope_key ELSE '[]' END, '$[0]') IS json_extract(CASE WHEN json_valid(?2) THEN ?2 ELSE '[]' END, '$[0]')))))) AND deleted_at IS NULL{status_clause}{profile_clause}
                 ORDER BY pinned DESC,
                          CASE status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END ASC,
                          CASE WHEN topic_key IS NOT NULL THEN 0 ELSE 1 END ASC,
                          updated_at DESC,
                          id
                 LIMIT ?5 OFFSET ?6"
            ))?;
            let rows = stmt.query_map(
                params![
                    scope,
                    key,
                    cross_project,
                    day.as_deref().unwrap_or(""),
                    page_size as i64,
                    offset as i64
                ],
                format_entry,
            )?;
            let mut entries = Vec::new();
            for entry in rows {
                let entry = entry?;
                let bytes = serde_json::to_vec(&entry)?.len() + 1;
                if bytes > remaining_bytes {
                    truncated = true;
                    break;
                }
                remaining_bytes -= bytes;
                entries.push(entry);
            }
            let next = offset + entries.len();
            let has_more = (next as i64) < total;
            groups.push(serde_json::json!({"scope":scope,"date":day,"total":total,"offset":offset,
                "nextOffset":if has_more { Some(next) } else { None },"hasMore":has_more,"entries":entries}));
        }
        // Keep ongoing structured topic cards (`topic_key IS NOT NULL`) visible
        // in the hot working set even after 7 calendar days until settled.
        if selected_scope.is_none() && !include_archived {
            let cutoff_day = (today - chrono::Duration::days(6)).to_string();
            let sample_daily_key =
                self.session_daily_memory_key(session_id, project.as_deref(), None)?;
            let older_where = "scope='daily' AND topic_key IS NOT NULL AND status IN ('active', 'waiting') AND deleted_at IS NULL
                AND json_valid(scope_key) AND json_extract(scope_key, '$[1]') < ?1
                AND (json_extract(scope_key, '$[0]') IS json_extract(?3, '$[0]')
                     OR (?2=1 AND instr(COALESCE(json_extract(scope_key, '$[0]'), ''), 'assistant-memory:') != 1))";
            let older_total: i64 = self.conn.query_row(
                &format!("SELECT COUNT(*) FROM memory_records WHERE {older_where}"),
                params![cutoff_day, cross_project, sample_daily_key],
                |row| row.get(0),
            )?;
            if older_total > 0 {
                let mut stmt = self.conn.prepare(&format!(
                    "SELECT id, substr(title,1,80), substr(content,1,120), kind, updated_at, revision, status, topic_key, project_tag
                     FROM memory_records WHERE {older_where}
                     ORDER BY pinned DESC,
                              CASE status WHEN 'active' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END ASC,
                              updated_at DESC,
                              id
                     LIMIT ?4"
                ))?;
                let rows = stmt.query_map(
                    params![cutoff_day, cross_project, sample_daily_key, 8i64],
                    format_entry,
                )?;
                let mut entries = Vec::new();
                for entry in rows {
                    let entry = entry?;
                    let bytes = serde_json::to_vec(&entry)?.len() + 1;
                    if bytes > remaining_bytes {
                        truncated = true;
                        break;
                    }
                    remaining_bytes -= bytes;
                    entries.push(entry);
                }
                let has_more = (entries.len() as i64) < older_total;
                groups.push(serde_json::json!({
                    "scope": "daily",
                    "date": null,
                    "olderActiveTopics": true,
                    "total": older_total,
                    "offset": 0,
                    "nextOffset": if has_more { Some(entries.len()) } else { None },
                    "hasMore": has_more,
                    "entries": entries
                }));
            }
        }
        let (hot_count, cold_count) = self.count_visible_hot_and_cold(
            session_id,
            project.as_deref(),
            cross_project,
            allow_profile,
        )?;
        let mut directory = serde_json::json!({
            "version": 1,
            "today": today.to_string(),
            "projectAvailable": project.is_some(),
            "recentDays": 7,
            "hotCount": hot_count,
            "hotLimit": HOT_MEMORY_LIMIT,
            "coldCount": cold_count,
            "includeArchived": include_archived,
            "groups": groups,
            "assistantCrossProjectRead": cross_project,
            "truncated": truncated,
            "readWith": "memory_get",
            "browseWith": "memory_list"
        });
        // Gracefully trim trailing group entries instead of throwing an error that
        // disables all memory tools for the turn.
        while serde_json::to_vec(&directory)?.len() > 16_000 {
            let mut trimmed = false;
            if let Some(arr) = directory.get_mut("groups").and_then(Value::as_array_mut) {
                for group in arr.iter_mut().rev() {
                    if let Some(entries) = group.get_mut("entries").and_then(Value::as_array_mut) {
                        if entries.pop().is_some() {
                            group["hasMore"] = serde_json::json!(true);
                            directory["truncated"] = serde_json::json!(true);
                            trimmed = true;
                            break;
                        }
                    }
                }
            }
            if !trimmed {
                break;
            }
        }
        crate::audit::append(
            self,
            "memory_directory_read",
            None,
            serde_json::json!({"sessionId":session_id,"scope":selected_scope,"offset":offset,"truncated":truncated,"includeArchived":include_archived}),
        )?;
        Ok(directory)
    }

    pub fn active_memory_allowed(&self, session_id: &str) -> Result<bool> {
        let value = self
            .get_setting("activeMemory")?
            .unwrap_or(serde_json::json!({}));
        if crate::assistant_identity::is_assistant(self, session_id)? {
            return Ok(value
                .get("assistantEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true)
                && crate::sessions::session_exists(self, session_id)?);
        }
        Ok(value.get("enabled").and_then(Value::as_bool) == Some(true)
            && value
                .get("sessionIds")
                .and_then(Value::as_array)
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
    pub(super) fn assistant_cross_project_read_allowed(&self, session_id: &str) -> Result<bool> {
        Ok(crate::assistant_identity::is_assistant(self, session_id)?
            && self.active_memory_allowed(session_id)?
            && self
                .get_setting("activeMemory")?
                .and_then(|v| v.get("assistantCrossProjectRead").and_then(Value::as_bool))
                .unwrap_or(false))
    }

    pub fn assistant_session_summaries(&self, session_id: &str, args: &Value) -> Result<Value> {
        if !self.assistant_cross_project_read_allowed(session_id)? {
            return Err(anyhow!("Cross-project read access is disabled"));
        }
        let query = args
            .get("sessionQuery")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if query.len() > 256 {
            return Err(anyhow!("query too long"));
        }
        let offset = args
            .get("offset")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(100000) as i64;
        let mut stmt = self.conn.prepare_cached("SELECT s.id, s.title, p.path, s.updated_at,
            EXISTS(SELECT 1 FROM turns t WHERE t.session_id=s.id AND t.status='running')
            FROM available_sessions s LEFT JOIN projects p ON p.id=s.project_id
            WHERE s.deleted_at IS NULL AND s.id<>?1
            AND (?2='' OR instr(lower(COALESCE(s.title,'')),lower(?2))>0 OR instr(lower(COALESCE(p.path,'')),lower(?2))>0)
            ORDER BY s.updated_at DESC, s.id LIMIT 21 OFFSET ?3")?;
        let mut entries = stmt
            .query_map(params![session_id, query, offset], |row| {
                let updated_at = row.get::<_, i64>(3)?;
                Ok(serde_json::json!({
                    "sessionId":row.get::<_,String>(0)?,"title":row.get::<_,Option<String>>(1)?,
                    "projectPath":row.get::<_,Option<String>>(2)?,"updatedAt":updated_at,
                    "updatedAtLocal":ms_to_local_minute(updated_at),"running":row.get::<_,bool>(4)?
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = entries.len() > 20;
        entries.truncate(20);
        crate::audit::append(
            self,
            "assistant_session_directory_read",
            None,
            serde_json::json!({"sessionId":session_id,"count":entries.len(),"offset":offset}),
        )?;
        Ok(
            serde_json::json!({"sessions":entries,"hasMore":has_more,"nextOffset":if has_more {Some(offset+20)} else {None},
            "notice":"Metadata only. A stopped turn is not proof of task completion; search handoff memories for verified progress."}),
        )
    }

    /// Bounded read-only summary of hot (`active`/`waiting`) memories associated
    /// with a registered project: combines project-scoped records and non-project
    /// cards tagged with the project's basename (`projectTag`). Strictly gated
    /// by `assistantCrossProjectRead`.
    pub fn assistant_project_pulse_memories(
        &self,
        session_id: &str,
        project_path: &str,
        limit: usize,
    ) -> Result<Value> {
        if !self.assistant_cross_project_read_allowed(session_id)? {
            return Err(anyhow!("Cross-project read access is disabled"));
        }
        let canonical = canonical_project_path(project_path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let project_name = std::path::Path::new(&canonical)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let cap = limit.clamp(1, 20) as i64;
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, title, substr(content, 1, 160), kind, scope, status, topic_key, project_tag, updated_at, revision
             FROM memory_records
             WHERE deleted_at IS NULL
               AND status IN ('active', 'waiting')
               AND (
                 (scope = 'project' AND scope_key = ?1)
                 OR (?2 != '' AND project_tag IS NOT NULL AND lower(project_tag) = lower(?2))
               )
             ORDER BY pinned DESC, updated_at DESC, id
             LIMIT ?3",
        )?;
        let entries = stmt
            .query_map(params![canonical, project_name, cap], |row| {
                let updated_at = row.get::<_, i64>(8)?;
                let mut obj = serde_json::json!({
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "preview": row.get::<_, String>(2)?,
                    "kind": row.get::<_, String>(3)?,
                    "scope": row.get::<_, String>(4)?,
                    "status": row.get::<_, String>(5)?,
                    "updatedAt": updated_at,
                    "updatedAtLocal": ms_to_local_minute(updated_at),
                    "revision": row.get::<_, i64>(9)?,
                    "readWith": "memory_get"
                });
                if let Some(topic_key) = row.get::<_, Option<String>>(6)? {
                    obj["topicKey"] = serde_json::json!(topic_key);
                }
                if let Some(project_tag) = row.get::<_, Option<String>>(7)? {
                    obj["projectTag"] = serde_json::json!(project_tag);
                }
                Ok(obj)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        crate::audit::append(
            self,
            "assistant_project_pulse_read",
            None,
            serde_json::json!({"sessionId": session_id, "projectName": project_name, "count": entries.len()}),
        )?;
        Ok(serde_json::json!({ "memories": entries }))
    }

    /// Read a bounded cross-project daily memory view for assistant compaction.
    /// The caller supplies only the assistant session and numeric bounds; project
    /// identity is derived from the trusted daily scope key or explicit tag.
    pub fn assistant_recent_memory_memories(
        &self,
        session_id: &str,
        days: usize,
        limit: usize,
    ) -> Result<Value> {
        self.require_active_memory(session_id)?;
        if !self.assistant_cross_project_read_allowed(session_id)? {
            return Err(anyhow!("Cross-project read access is disabled"));
        }
        let day_count = days.clamp(1, 7);
        let cap = limit.clamp(1, 40);
        let today = chrono::Local::now().date_naive();
        // Use the remaining global cap for each day so sparse recent days do not
        // hide older entries while the total result remains bounded.
        let mut day_groups = Vec::new();
        let mut remaining = cap;
        for offset in 0..day_count {
            if remaining == 0 {
                break;
            }
            let date = today - chrono::Duration::days(offset as i64);
            let assistant_partition = format!("assistant-memory:{session_id}");
            let mut stmt = self.conn.prepare_cached(
                "SELECT id, substr(title, 1, 256), content, kind, status, updated_at,
                        topic_key, project_tag, profile_section, scope_key, revision
                 FROM memory_records
                 WHERE scope='daily' AND status IN ('active', 'waiting')
                   AND deleted_at IS NULL AND json_valid(scope_key)
                   AND json_extract(scope_key, '$[1]')=?1
                   AND (
                        json_extract(scope_key, '$[0]')=?2
                        OR instr(json_extract(scope_key, '$[0]'), 'assistant-memory:') != 1
                        OR NOT EXISTS (
                            SELECT 1 FROM assistant_session_identities a
                            WHERE a.session_id = substr(
                                json_extract(scope_key, '$[0]'), length('assistant-memory:') + 1
                            )
                        )
                   )
                 ORDER BY updated_at DESC, id
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(
                params![date.to_string(), assistant_partition, remaining as i64],
                |row| {
                    let updated_at = row.get::<_, i64>(5)?;
                    let topic_key = row.get::<_, Option<String>>(6)?;
                    let project_tag = row.get::<_, Option<String>>(7)?;
                    let profile_section = row.get::<_, Option<String>>(8)?;
                    let scope_key = row.get::<_, String>(9)?;
                    let revision = row.get::<_, i64>(10)?;
                    let (project_path, path_label) = serde_json::from_str::<Value>(&scope_key)
                        .ok()
                        .and_then(|value| {
                            value.get(0).and_then(Value::as_str).map(|path| {
                                if path.starts_with("assistant-memory:") || path.trim().is_empty() {
                                    (None, "personal".to_string())
                                } else {
                                    let normalized = canonical_project_path(path)
                                        .unwrap_or_else(|| path.to_string());
                                    (Some(normalized.clone()), project_display_name(&normalized))
                                }
                            })
                        })
                        .unwrap_or((None, "personal".to_string()));
                    let tag = project_tag
                        .as_deref()
                        .filter(|tag| !tag.trim().is_empty())
                        .map(str::to_owned);
                    let project = project_path
                        .as_deref()
                        .map(project_display_name)
                        .or_else(|| tag.as_deref().map(str::to_owned))
                        .unwrap_or(path_label);
                    let project_group = project_path
                        .clone()
                        .or(tag.clone())
                        .unwrap_or_else(|| "personal".to_string());
                    let mut metadata = serde_json::json!({
                        "kind": row.get::<_, String>(3)?,
                        "status": row.get::<_, String>(4)?,
                        "revision": revision
                    });
                    if let Some(topic_key) = topic_key {
                        metadata["topicKey"] = serde_json::json!(topic_key);
                    }
                    if let Some(profile_section) = profile_section {
                        metadata["profileSection"] = serde_json::json!(profile_section);
                    }
                    let mut memory = serde_json::json!({
                        "id": row.get::<_, String>(0)?,
                        "date": date.to_string(),
                        "title": row.get::<_, String>(1)?,
                        "preview": bounded_utf8_prefix(&row.get::<_, String>(2)?, 512),
                        "project": project,
                        "updatedAt": updated_at,
                        "updatedAtLocal": ms_to_local_minute(updated_at),
                        "metadata": metadata,
                        "readWith": "memory_get"
                    });
                    if let Some(project_path) = project_path {
                        memory["projectPath"] = serde_json::json!(project_path);
                    }
                    if let Some(project_tag) = project_tag {
                        memory["projectTag"] = serde_json::json!(project_tag);
                    }
                    Ok((project_group, memory))
                },
            )?;
            let mut projects: std::collections::BTreeMap<String, Vec<Value>> =
                std::collections::BTreeMap::new();
            for row in rows {
                let (project, memory) = row?;
                projects.entry(project).or_default().push(memory);
                remaining = remaining.saturating_sub(1);
            }
            if !projects.is_empty() {
                let project_groups = projects
                    .into_iter()
                    .map(|(project, memories)| serde_json::json!({"project": project, "memories": memories}))
                    .collect::<Vec<_>>();
                day_groups.push(serde_json::json!({
                    "date": date.to_string(),
                    "projects": project_groups
                }));
            }
        }
        crate::audit::append(
            self,
            "assistant_recent_memory_read",
            None,
            serde_json::json!({"sessionId": session_id, "days": day_count, "limit": cap, "count": cap.saturating_sub(remaining)}),
        )?;
        Ok(serde_json::json!({"days": day_groups, "daysRequested": day_count, "limit": cap}))
    }

    fn assistant_cross_project_record_allowed(
        session_id: &str,
        scope: &str,
        scope_key: &str,
    ) -> bool {
        match scope {
            "global" | "project" => true,
            "session" => scope_key == session_id,
            "daily" => {
                let Ok(parsed) = serde_json::from_str::<Value>(scope_key) else {
                    return false;
                };
                match parsed.get(0).and_then(Value::as_str) {
                    Some(partition) if partition.starts_with("assistant-memory:") => {
                        partition == format!("assistant-memory:{session_id}")
                    }
                    _ => true,
                }
            }
            _ => false,
        }
    }

    fn assistant_memory_read(&self, tool: &str, args: &Value, session_id: &str) -> Result<Value> {
        let records: Vec<MemoryRecord> = if tool == "memory_get" {
            let record = self
                .memory_get(
                    args.get("id").and_then(Value::as_str).unwrap_or_default(),
                    false,
                )?
                .ok_or_else(|| anyhow!("memory not found"))?;
            if !Self::assistant_cross_project_record_allowed(
                session_id,
                &record.scope,
                &record.scope_key,
            ) {
                return Err(anyhow!("memory not found"));
            }
            vec![record]
        } else {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if query.is_empty() || query.len() > 1024 {
                return Err(anyhow!("query must contain 1..1024 bytes"));
            }
            let scope = args.get("scope").and_then(Value::as_str).unwrap_or("");
            if !["", "global", "project", "session", "daily"].contains(&scope) {
                return Err(anyhow!("invalid scope"));
            }
            let date = args.get("date").and_then(Value::as_str).unwrap_or("");
            if !date.is_empty() {
                daily_memory_key(None, Some(date))?;
            }
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(8)
                .clamp(1, MAX_MEMORY_RESULTS as u64) as usize;
            // The grant expands readable project/daily scopes while keeping
            // session records and other assistants' private daily partitions isolated.
            let scope_clause = "((?2='' OR m.scope=?2) \
                AND (m.scope!='session' OR m.scope_key=?3) \
                AND (m.scope!='daily' OR NOT json_valid(m.scope_key) \
                     OR instr(COALESCE(json_extract(m.scope_key, '$[0]'), ''), 'assistant-memory:')!=1 \
                     OR json_extract(m.scope_key, '$[0]')=('assistant-memory:' || ?3)))";
            let mut hits = self.search_memory_index(
                query,
                scope_clause,
                scope,
                session_id,
                date,
                if tool == "memory_recall" {
                    (limit * 3).min(MAX_MEMORY_RESULTS)
                } else {
                    limit
                },
            )?;
            if tool == "memory_recall" {
                let now = now_ms();
                hits.sort_by(|a, b| {
                    let rank = |hit: &MemorySearchResult| -> f64 {
                        let m = &hit.memory;
                        let pinned = if m.pinned { 1.0 } else { 0.0 };
                        let age_days = ((now - m.updated_at).max(0) as f64) / 86_400_000.0;
                        let recency = 1.0 / (1.0 + age_days / 14.0);
                        let status_boost = match m.status.as_str() {
                            "active" => 0.08,
                            "waiting" => 0.05,
                            "reference" => 0.02,
                            _ => 0.0,
                        };
                        hit.recall_relevance * 0.55
                            + pinned * 0.12
                            + m.confidence.unwrap_or(0.5).clamp(0.0, 1.0) * 0.15
                            + recency * 0.07
                            + status_boost
                    };
                    rank(b)
                        .partial_cmp(&rank(a))
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| b.memory.updated_at.cmp(&a.memory.updated_at))
                });
                hits.truncate(limit);
            }
            hits.into_iter().map(|result| result.memory).collect()
        };
        for record in &records {
            self.conn.execute(
                "UPDATE memory_records SET accessed_at=?2 WHERE id=?1",
                params![record.id, now_ms()],
            )?;
            crate::audit::append(
                self,
                "memory_read",
                None,
                serde_json::json!({
                    "memoryId":record.id,"scope":record.scope,"revision":record.revision,
                    "sessionId":session_id,"access":"assistantCrossProjectRead"
                }),
            )?;
        }
        if tool == "memory_get" {
            return Ok(attach_local_timestamps(
                serde_json::to_value(&records[0])?,
                records[0].created_at,
                records[0].updated_at,
            ));
        }
        Ok(serde_json::to_value(
            records
                .iter()
                .map(|record| {
                    let mut obj = serde_json::json!({
                        "id": record.id,
                        "title": record.title,
                        "scope": record.scope,
                        "scopeKey": record.scope_key,
                        "source": record.source,
                        "status": record.status,
                        "createdAt": record.created_at,
                        "createdAtLocal": ms_to_local_minute(record.created_at),
                        "createdAtIso": ms_to_local_iso(record.created_at),
                        "updatedAt": record.updated_at,
                        "updatedAtLocal": ms_to_local_minute(record.updated_at),
                        "updatedAtIso": ms_to_local_iso(record.updated_at),
                        "revision": record.revision,
                        "preview": record.content.chars().take(600).collect::<String>(),
                        "readWith": "memory_get"
                    });
                    if let Some(ref topic_key) = record.topic_key {
                        obj["topicKey"] = serde_json::json!(topic_key);
                    }
                    if let Some(ref project_tag) = record.project_tag {
                        obj["projectTag"] = serde_json::json!(project_tag);
                    }
                    obj
                })
                .collect::<Vec<_>>(),
        )?)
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
        let allow_profile = crate::assistant_identity::is_assistant(self, session_id)?;
        if tool_name == "memory_list" && args["view"] == "profile" {
            return self.dynamic_profile(session_id);
        }
        let directory = args.get("view").and_then(Value::as_str) == Some("directory")
            || (args.get("view").is_none()
                && args.get("scope").is_none()
                && args.get("date").is_none());
        if tool_name == "memory_list" && directory {
            return self.active_memory_directory_with_options(
                session_id,
                args.get("scope").and_then(Value::as_str),
                args.get("date").and_then(Value::as_str),
                args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize,
                args.get("limit").and_then(Value::as_u64).unwrap_or(4) as usize,
                args.get("includeArchived")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                allow_profile,
            );
        }
        let target = args
            .get("id")
            .and_then(Value::as_str)
            .map(|id| self.memory_get(id, true))
            .transpose()?
            .flatten();
        let scope = args
            .get("scope")
            .and_then(Value::as_str)
            .or_else(|| target.as_ref().map(|record| record.scope.as_str()))
            .unwrap_or("daily");
        let target_date = target
            .as_ref()
            .filter(|record| record.scope == "daily")
            .and_then(|record| {
                serde_json::from_str::<(Option<String>, String)>(&record.scope_key).ok()
            })
            .map(|(_, date)| date);
        let scope_key = match scope {
            "daily" => self.session_daily_memory_key(
                session_id,
                project_path,
                args.get("date")
                    .and_then(Value::as_str)
                    .or(target_date.as_deref()),
            )?,
            "global" => String::new(),
            "session" => session_id.to_string(),
            "project" => project_path
                .ok_or_else(|| anyhow!("memory tool requires a workspace project"))
                .and_then(|path| {
                    canonical_project_path(path)
                        .ok_or_else(|| anyhow!("project path must not be blank"))
                })?,
            _ => {
                return Err(anyhow!(
                    "memory scope must be daily, global, project, or session"
                ))
            }
        };
        if tool_name == "memory_recall" {
            let items = self
                .memory_recall(
                    args.get("query")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    session_id,
                    project_path,
                    args.get("limit").and_then(Value::as_u64).unwrap_or(8) as usize,
                )?
                .into_iter()
                .map(|r| {
                    Ok(attach_local_timestamps(
                        serde_json::to_value(&r)?,
                        r.memory.created_at,
                        r.memory.updated_at,
                    ))
                })
                .collect::<Result<Vec<Value>>>()?;
            return Ok(Value::Array(items));
        }
        if scope == "global"
            && tool_name == "memory_save"
            && args.get("kind").and_then(Value::as_str) != Some("preference")
        {
            let kind = args
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("preference");
            let source = format!("agent:{session_id}");
            let candidate = self.memory_candidate_create(
                session_id,
                "global",
                "",
                args.get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                args.get("content")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                kind,
                &source,
                args.get("confidence").and_then(Value::as_f64),
            )?;
            return Ok(
                serde_json::json!({"status": "pending_confirmation", "candidate": candidate}),
            );
        }
        if scope == "global" && tool_name == "memory_save" {
            if let Some(key) = normalize_topic_key(args.get("topicKey").and_then(Value::as_str))? {
                if let Some(existing_id) = self.find_existing_topic_id(scope, &scope_key, &key)? {
                    let existing = self
                        .memory_get(&existing_id, true)?
                        .ok_or_else(|| anyhow!("memory topic disappeared"))?;
                    if existing.kind != "preference" {
                        return Err(anyhow!(
                            "global preference cannot replace a non-preference memory"
                        ));
                    }
                }
            }
        }
        if scope == "global"
            && matches!(
                tool_name,
                "memory_update" | "memory_forget" | "memory_restore"
            )
        {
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
                Ok(attach_local_timestamps(
                    serde_json::to_value(&record)?,
                    record.created_at,
                    record.updated_at,
                ))
            }
            "memory_search" => {
                let items = self
                    .memory_search_visible(
                        args.get("query")
                            .and_then(Value::as_str)
                            .unwrap_or_default(),
                        scope,
                        &scope_key,
                        args.get("includeGlobal")
                            .and_then(Value::as_bool)
                            .unwrap_or(true),
                        args.get("limit").and_then(Value::as_u64).unwrap_or(10) as usize,
                        allow_profile,
                    )?
                    .into_iter()
                    .map(|r| {
                        Ok(attach_local_timestamps(
                            serde_json::to_value(&r)?,
                            r.memory.created_at,
                            r.memory.updated_at,
                        ))
                    })
                    .collect::<Result<Vec<Value>>>()?;
                Ok(Value::Array(items))
            }
            "memory_list" => {
                let items = self
                    .memory_list_visible(
                        scope,
                        &scope_key,
                        false,
                        args.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize,
                        allow_profile,
                    )?
                    .into_iter()
                    .map(|r| {
                        Ok(attach_local_timestamps(
                            serde_json::to_value(&r)?,
                            r.created_at,
                            r.updated_at,
                        ))
                    })
                    .collect::<Result<Vec<Value>>>()?;
                Ok(Value::Array(items))
            }
            "memory_save" => {
                let saved = self.memory_save_with_meta(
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
                    MemoryMeta {
                        topic_key: args.get("topicKey").and_then(Value::as_str),
                        status: args.get("status").and_then(Value::as_str),
                        project_tag: args.get("projectTag").and_then(Value::as_str),
                        profile_section: args.get("profileSection").and_then(Value::as_str),
                    },
                )?;
                let mut value = serde_json::to_value(&saved)?;
                let (hot_count, _) = self.count_visible_hot_and_cold(
                    session_id,
                    project_path,
                    false,
                    allow_profile,
                )?;
                if let Some(guidance) =
                    build_memory_write_guidance(&saved.content, &saved.status, hot_count)
                {
                    value["guidance"] = serde_json::json!(guidance);
                }
                Ok(value)
            }
            "memory_update" => {
                let id = args.get("id").and_then(Value::as_str).unwrap_or_default();
                ensure_memory_target(self, id, scope, &scope_key, false)?;
                let updated = self.memory_update_with_meta(
                    id,
                    args.get("expectedRevision").and_then(Value::as_i64),
                    args.get("title").and_then(Value::as_str),
                    args.get("content").and_then(Value::as_str),
                    args.get("kind").and_then(Value::as_str),
                    args.get("confidence").map(Value::as_f64),
                    args.get("pinned").and_then(Value::as_bool),
                    MemoryMetaPatch {
                        topic_key: args.get("topicKey").map(Value::as_str),
                        status: args.get("status").and_then(Value::as_str),
                        project_tag: args.get("projectTag").map(Value::as_str),
                        profile_section: args.get("profileSection").map(Value::as_str),
                    },
                )?;
                let mut value = serde_json::to_value(&updated)?;
                let (hot_count, _) = self.count_visible_hot_and_cold(
                    session_id,
                    project_path,
                    false,
                    allow_profile,
                )?;
                if let Some(guidance) =
                    build_memory_write_guidance(&updated.content, &updated.status, hot_count)
                {
                    value["guidance"] = serde_json::json!(guidance);
                }
                Ok(value)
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
