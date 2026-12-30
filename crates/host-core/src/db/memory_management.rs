//! User-facing management only. Never exposed through the agent host proxy.
use super::memory::{normalize_status, MemoryMeta, MemoryMetaPatch};
use super::Database;
use anyhow::{anyhow, Result};
use rusqlite::params;
use serde_json::{json, Value};

mod profile;

impl Database {
    pub fn memory_manage(&self, input: &Value) -> Result<Value> {
        let action = input["action"].as_str().unwrap_or("list");
        if ![
            "save",
            "update",
            "forget",
            "restore",
            "accept",
            "reject",
            "forgetBatch",
            "archiveBatch",
            "forgetFiltered",
        ]
        .contains(&action)
        {
            return self.memory_manage_inner(input);
        }
        let id = input["id"].as_str().unwrap_or("");
        let mut projects: Vec<String> = Vec::new();
        if action == "save" {
            if let Some(p) = input["scope"]
                .as_str()
                .filter(|s| *s == "project")
                .and(input["scopeKey"].as_str())
            {
                projects.push(p.to_owned());
            }
        } else if action == "accept" {
            if let Some(p) = self
                .memory_candidate_get(id)?
                .filter(|c| c.scope == "project")
                .map(|c| c.scope_key)
            {
                projects.push(p);
            }
        } else if matches!(action, "forgetBatch" | "archiveBatch") {
            if let Some(ids) = input["ids"].as_array() {
                for item in ids.iter().filter_map(Value::as_str).take(200) {
                    if let Some(p) = self
                        .memory_get(item, true)?
                        .filter(|m| m.scope == "project")
                        .map(|m| m.scope_key)
                    {
                        if !projects.contains(&p) {
                            projects.push(p);
                        }
                    }
                }
            }
        } else if action == "forgetFiltered" {
            if let Some(p) = input["scope"]
                .as_str()
                .filter(|s| *s == "project")
                .and(input["scopeKey"].as_str())
                .filter(|s| !s.is_empty())
            {
                projects.push(p.to_owned());
            }
        } else if let Some(p) = self
            .memory_get(id, true)?
            .filter(|m| m.scope == "project")
            .map(|m| m.scope_key)
        {
            projects.push(p);
        }
        let tx = self.conn().unchecked_transaction()?;
        let mut result = self.memory_manage_inner(input)?;
        tx.commit()?;
        for project in projects {
            if !crate::workspace::is_remote_project(&project)
                && std::path::Path::new(&project).is_dir()
                && self.memory_sync_project_markdown(&project).is_err()
            {
                result["exportWarning"] = json!(true);
            }
        }
        Ok(result)
    }

    fn memory_manage_inner(&self, input: &Value) -> Result<Value> {
        let action = input["action"].as_str().unwrap_or("list");
        let id = input["id"].as_str().unwrap_or("");
        match action {
            "profileHistory" | "profileDocument" | "profileSave" => {
                self.memory_manage_profile_document(input)
            }
            "list" => {
                if input.get("profileSessionId").is_some() {
                    return self.memory_manage_profile(input);
                }
                let scope = input["scope"].as_str().unwrap_or("");
                let source = input["sourceSessionId"].as_str().unwrap_or("");
                let partition = input["scopeKey"].as_str();
                let query = input["query"].as_str().unwrap_or("").trim();
                let deleted = input["includeDeleted"].as_bool().unwrap_or(false);
                let offset = input["offset"].as_i64().unwrap_or(0).max(0);
                let date = input["date"].as_str().unwrap_or("");
                let status = input["status"].as_str().unwrap_or("");
                if !date.is_empty() {
                    // Reuse the trusted daily partition parser so a malformed date fails
                    // instead of silently matching nothing.
                    crate::db::daily_memory_key(None, Some(date))?;
                }
                if !status.is_empty() && !["hot", "cold"].contains(&status) {
                    normalize_status(Some(status))?;
                }
                // A date filter only narrows daily records; other scopes keep their own
                // partition semantics.
                let base_filter =
                    "FROM memory_records m LEFT JOIN memory_origins o ON o.entity_id=m.id
                    WHERE (?1='' OR m.scope=?1) AND (?2='' OR o.session_id=?2)
                    AND (?3 IS NULL OR m.scope_key=?3) AND (?4 OR m.deleted_at IS NULL)
                    AND (?5='' OR (m.scope='daily' AND json_valid(m.scope_key)
                        AND json_extract(m.scope_key,'$[1]')=?5))
                    AND (?6='' OR (?6='hot' AND m.status IN ('active','waiting'))
                         OR (?6='cold' AND m.status IN ('done','abandoned','reference'))
                         OR m.status=?6)";
                let (total, memories) = if query.is_empty() {
                    let total: i64 = self.conn().query_row(
                        &format!("SELECT COUNT(*) {base_filter}"),
                        params![scope, source, partition, deleted, date, status],
                        |r| r.get(0),
                    )?;
                    let mut stmt = self.conn().prepare(&format!(
                        "SELECT m.id {base_filter} ORDER BY m.updated_at DESC,m.id LIMIT 50 OFFSET ?7"
                    ))?;
                    let ids = stmt
                        .query_map(
                            params![scope, source, partition, deleted, date, status, offset],
                            |r| r.get::<_, String>(0),
                        )?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let memories = ids
                        .iter()
                        .map(|id| self.memory_get(id, true))
                        .collect::<Result<Vec<_>>>()?
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>();
                    (total, memories)
                } else {
                    let mut stmt = self.conn().prepare(&format!(
                        "SELECT m.id {base_filter} ORDER BY m.updated_at DESC,m.id LIMIT 2000"
                    ))?;
                    let ids = stmt
                        .query_map(
                            params![scope, source, partition, deleted, date, status],
                            |r| r.get::<_, String>(0),
                        )?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let all_records = ids
                        .iter()
                        .map(|id| self.memory_get(id, true))
                        .collect::<Result<Vec<_>>>()?
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>();
                    let ranked =
                        crate::db::memory::filter_and_rank_memory_records(all_records, query);
                    let total = ranked.len() as i64;
                    let page = ranked
                        .into_iter()
                        .skip(offset as usize)
                        .take(50)
                        .collect::<Vec<_>>();
                    (total, page)
                };
                let cf = "FROM memory_candidates c LEFT JOIN memory_origins o ON o.entity_id=c.id
                    WHERE c.status='pending' AND (?1='' OR c.scope=?1) AND (?2='' OR c.session_id=?2)
                    AND (?3 IS NULL OR c.scope_key=?3)
                    AND (?4='' OR (c.scope='daily' AND json_valid(c.scope_key)
                        AND json_extract(c.scope_key,'$[1]')=?4))";
                let (candidate_total, candidates) = if query.is_empty() {
                    let candidate_total: i64 = self.conn().query_row(
                        &format!("SELECT COUNT(*) {cf}"),
                        params![scope, source, partition, date],
                        |r| r.get(0),
                    )?;
                    let mut stmt = self.conn().prepare(&format!(
                        "SELECT c.id {cf} ORDER BY c.created_at DESC,c.id LIMIT 50 OFFSET ?5"
                    ))?;
                    let ids = stmt
                        .query_map(params![scope, source, partition, date, offset], |r| {
                            r.get::<_, String>(0)
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let candidates = ids
                        .iter()
                        .map(|id| self.memory_candidate_get(id))
                        .collect::<Result<Vec<_>>>()?
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>();
                    (candidate_total, candidates)
                } else {
                    let mut stmt = self.conn().prepare(&format!(
                        "SELECT c.id {cf} ORDER BY c.created_at DESC,c.id LIMIT 500"
                    ))?;
                    let ids = stmt
                        .query_map(params![scope, source, partition, date], |r| {
                            r.get::<_, String>(0)
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    let matched = ids
                        .iter()
                        .map(|id| self.memory_candidate_get(id))
                        .collect::<Result<Vec<_>>>()?
                        .into_iter()
                        .flatten()
                        .filter(|c| crate::db::memory::candidate_matches_query(c, query))
                        .collect::<Vec<_>>();
                    let candidate_total = matched.len() as i64;
                    let page = matched
                        .into_iter()
                        .skip(offset as usize)
                        .take(50)
                        .collect::<Vec<_>>();
                    (candidate_total, page)
                };
                let mut origins = Vec::new();
                for entity in memories
                    .iter()
                    .map(|m| m.id.as_str())
                    .chain(candidates.iter().map(|c| c.id.as_str()))
                {
                    if let Some(origin) = self.memory_manage_origin(entity)? {
                        origins.push(origin);
                    }
                }
                let mut stmt=self.conn().prepare("SELECT o.session_id,COALESCE(s.title,MAX(o.session_title)),s.id IS NULL FROM memory_origins o LEFT JOIN sessions s ON s.id=o.session_id GROUP BY o.session_id ORDER BY 2")?;
                let sources=stmt.query_map([],|r|Ok(json!({"sessionId":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?,"deleted":r.get::<_,bool>(2)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
                let mut stmt=self.conn().prepare("SELECT DISTINCT scope,scope_key FROM memory_records UNION SELECT DISTINCT scope,scope_key FROM memory_candidates ORDER BY 1,2")?;
                let partitions = stmt
                    .query_map([], |r| {
                        Ok(json!({"scope":r.get::<_,String>(0)?,"scopeKey":r.get::<_,String>(1)?}))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(
                    json!({"memories":memories,"candidates":candidates,"total":total,"candidateTotal":candidate_total,"origins":origins,"sources":sources,"partitions":partitions}),
                )
            }
            "get" => Ok(
                json!({"memory":self.memory_get(id,true)?,"origin":self.memory_manage_origin(id)?,"compactionSource":self.memory_compaction_source(id)?}),
            ),
            "candidate" => Ok(
                json!({"candidate":self.memory_candidate_get(id)?,"origin":self.memory_manage_origin(id)?}),
            ),
            "save" => {
                let scope = input["scope"].as_str().unwrap_or("global");
                let key = input["scopeKey"].as_str().unwrap_or("");
                let saved = self.memory_save_with_meta(
                    None,
                    scope,
                    key,
                    input["title"].as_str().unwrap_or(""),
                    input["content"].as_str().unwrap_or(""),
                    input["kind"].as_str().unwrap_or("fact"),
                    "user",
                    input["confidence"].as_f64(),
                    input["pinned"].as_bool().unwrap_or(false),
                    MemoryMeta {
                        topic_key: input["topicKey"].as_str(),
                        status: input["status"].as_str(),
                        project_tag: input["projectTag"].as_str(),
                        profile_section: input["profileSection"].as_str(),
                    },
                )?;
                if let Some(session) = input["sourceSessionId"].as_str().filter(|s| !s.is_empty()) {
                    self.conn().execute("INSERT OR IGNORE INTO memory_origins SELECT ?1,id,title FROM sessions WHERE id=?2",params![saved.id,session])?;
                }
                Ok(json!({"origin":self.memory_manage_origin(&saved.id)?,"memory":saved}))
            }
            "update" => {
                let revision = input["revision"]
                    .as_i64()
                    .ok_or_else(|| anyhow!("expected revision required"))?;
                let confidence = if input.get("confidence").is_some() {
                    Some(input["confidence"].as_f64())
                } else {
                    None
                };
                Ok(json!({
                    "memory": self.memory_update_with_meta(
                        id,
                        Some(revision),
                        input["title"].as_str(),
                        input["content"].as_str(),
                        input["kind"].as_str(),
                        confidence,
                        input["pinned"].as_bool(),
                        MemoryMetaPatch {
                            topic_key: input.get("topicKey").map(Value::as_str),
                            status: input.get("status").and_then(Value::as_str),
                            project_tag: input.get("projectTag").map(Value::as_str),
                            profile_section: input.get("profileSection").map(Value::as_str),
                        },
                    )?,
                    "origin": self.memory_manage_origin(id)?
                }))
            }
            "forget" => Ok(json!({"forgotten":self.memory_forget(id)?})),
            "forgetBatch" => {
                let ids = input["ids"]
                    .as_array()
                    .ok_or_else(|| anyhow!("ids array required"))?;
                if ids.len() > 200 {
                    return Err(anyhow!("at most 200 memories may be deleted per batch"));
                }
                let mut count = 0usize;
                for item in ids.iter().filter_map(Value::as_str) {
                    if self.memory_forget(item)? {
                        count += 1;
                    }
                }
                Ok(json!({"forgottenCount": count}))
            }
            "archiveBatch" => {
                let ids = input["ids"]
                    .as_array()
                    .ok_or_else(|| anyhow!("ids array required"))?;
                if ids.len() > 200 {
                    return Err(anyhow!("at most 200 memories may be updated per batch"));
                }
                let target_status = normalize_status(input["status"].as_str().or(Some("done")))?;
                let mut count = 0usize;
                for item in ids.iter().filter_map(Value::as_str) {
                    if self
                        .memory_update_with_meta(
                            item,
                            None,
                            None,
                            None,
                            None,
                            None,
                            None,
                            MemoryMetaPatch {
                                topic_key: None,
                                status: Some(target_status),
                                project_tag: None,
                                profile_section: None,
                            },
                        )
                        .is_ok()
                    {
                        count += 1;
                    }
                }
                Ok(json!({"updatedCount": count, "status": target_status}))
            }
            "forgetFiltered" => {
                let scope = input["scope"].as_str().unwrap_or("");
                let source = input["sourceSessionId"].as_str().unwrap_or("");
                let partition = input["scopeKey"].as_str();
                let query = input["query"].as_str().unwrap_or("").trim();
                let date = input["date"].as_str().unwrap_or("");
                let status = input["status"].as_str().unwrap_or("");
                if !date.is_empty() {
                    crate::db::daily_memory_key(None, Some(date))?;
                }
                if !status.is_empty() && !["hot", "cold"].contains(&status) {
                    normalize_status(Some(status))?;
                }
                if scope.is_empty()
                    && source.is_empty()
                    && partition.is_none()
                    && query.is_empty()
                    && date.is_empty()
                    && status.is_empty()
                {
                    return Err(anyhow!(
                        "bulk cleanup requires at least one active filter or scope"
                    ));
                }
                // Protect confirmed global preferences unless explicitly targeted.
                let protect_global = if scope == "global" { 0 } else { 1 };
                let mut stmt = self.conn().prepare(
                    "SELECT m.id FROM memory_records m LEFT JOIN memory_origins o ON o.entity_id=m.id
                     WHERE m.deleted_at IS NULL
                       AND (?7=0 OR m.scope != 'global')
                       AND (?1='' OR m.scope=?1) AND (?2='' OR o.session_id=?2)
                       AND (?3 IS NULL OR m.scope_key=?3)
                       AND (?4='' OR (m.scope='daily' AND json_valid(m.scope_key)
                            AND json_extract(m.scope_key,'$[1]')=?4))
                       AND (?5='' OR (?5='hot' AND m.status IN ('active','waiting'))
                            OR (?5='cold' AND m.status IN ('done','abandoned','reference'))
                            OR m.status=?5)
                     LIMIT ?6",
                )?;
                let raw_ids = stmt
                    .query_map(
                        params![
                            scope,
                            source,
                            partition,
                            date,
                            status,
                            2000i64,
                            protect_global
                        ],
                        |r| r.get::<_, String>(0),
                    )?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let ids: Vec<String> = if query.is_empty() {
                    raw_ids
                } else {
                    let records = raw_ids
                        .iter()
                        .map(|id| self.memory_get(id, false))
                        .collect::<Result<Vec<_>>>()?
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>();
                    crate::db::memory::filter_and_rank_memory_records(records, query)
                        .into_iter()
                        .map(|m| m.id)
                        .collect()
                };
                let mut count = 0usize;
                for item in ids {
                    if self.memory_forget(&item)? {
                        count += 1;
                    }
                }
                Ok(json!({"forgottenCount": count}))
            }
            "restore" => Ok(json!({"memory":self.memory_restore(id)?})),
            "accept" | "reject" => {
                let candidate = self
                    .memory_candidate_get(id)?
                    .ok_or_else(|| anyhow!("candidate not found"))?;
                if candidate.status != "pending" {
                    return Err(anyhow!("candidate already resolved"));
                }
                // No live session lookup: the candidate retains its original scope partition.
                let result = self.memory_candidate_resolve(
                    &candidate.session_id,
                    id,
                    action == "accept",
                    input["title"].as_str(),
                    input["content"].as_str(),
                    input["kind"].as_str(),
                    input["confidence"].as_f64(),
                    &candidate.scope_key,
                )?;
                let saved_id: Option<String> = if action == "accept" {
                    use rusqlite::OptionalExtension;
                    self.conn().query_row("SELECT json_extract(payload_json,'$.memoryId') FROM audit_log WHERE kind='memory_candidate_saved' AND json_extract(payload_json,'$.candidateId')=?1 ORDER BY id DESC LIMIT 1",params![id],|r|r.get(0)).optional()?
                } else {
                    None
                };
                let memory = match saved_id.as_deref() {
                    Some(id) => self.memory_get(id, true)?,
                    None => None,
                };
                let origin = match saved_id.as_deref() {
                    Some(id) => self.memory_manage_origin(id)?,
                    None => None,
                };
                Ok(json!({"candidate":result,"memory":memory,"origin":origin}))
            }
            "audit" => {
                let mut stmt=self.conn().prepare("SELECT id,ts,kind FROM audit_log WHERE kind LIKE 'memory_%' ORDER BY id DESC LIMIT 200")?;
                let entries=stmt.query_map([],|r|Ok(json!({"id":r.get::<_,i64>(0)?,"ts":r.get::<_,i64>(1)?,"kind":r.get::<_,String>(2)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
                Ok(json!({"entries":entries}))
            }
            _ => Err(anyhow!("unsupported memory management action")),
        }
    }

    fn memory_manage_origin(&self, id: &str) -> Result<Option<Value>> {
        use rusqlite::OptionalExtension;
        Ok(self.conn().query_row("SELECT o.session_id,COALESCE(s.title,o.session_title),s.id IS NULL FROM memory_origins o LEFT JOIN sessions s ON s.id=o.session_id WHERE o.entity_id=?1",params![id],|r|Ok(json!({"entityId":id,"sessionId":r.get::<_,String>(0)?,"title":r.get::<_,String>(1)?,"deleted":r.get::<_,bool>(2)?}))).optional()?)
    }
}
