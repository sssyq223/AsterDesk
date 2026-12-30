use super::super::profile_context::append_record;
use super::*;

fn dynamic(name: &str) -> bool {
    matches!(name, "current_focus" | "recent_activity")
}

impl Database {
    pub(in crate::db::memory) fn dynamic_profile(&self, session: &str) -> Result<Value> {
        self.require_profile_document_session(&json!({"profileSessionId":session}))?;
        if !self.assistant_cross_project_read_allowed(session)? {
            return Err(anyhow!("Cross-project read access is disabled"));
        }
        let doc = self.profile_snapshot(session, None)?.unwrap_or(Value::Null);
        let mut sections = self.profile_sections_or_records(session, &doc)?;
        sections.retain(|s| dynamic(&s.section));
        let mut truncated = false;
        for section in &mut sections {
            if section.content.chars().count() > 1200 {
                truncated = true;
                section.content = section.content.chars().take(1200).collect();
            }
        }
        crate::audit::append(
            self,
            "assistant_dynamic_profile_read",
            Some(session),
            json!({"versionId":doc["id"]}),
        )?;
        Ok(
            json!({"versionId":doc["id"],"day":doc["day"],"updatedAt":doc["createdAt"],"sections":sections,"truncated":truncated}),
        )
    }
    fn profile_sections_or_records(&self, session: &str, doc: &Value) -> Result<Vec<Section>> {
        if doc.is_null() {
            self.record_sections(session)
        } else {
            Ok(serde_json::from_value(doc["sections"].clone())?)
        }
    }
    // Only a dated Worker record can trigger a job. Project records are supporting evidence.
    fn next_profile_day(&self, session: &str) -> Result<Value> {
        if !self.active_memory_allowed(session)?
            || !crate::assistant_identity::is_assistant(self, session)?
            || !self.assistant_cross_project_read_allowed(session)?
            || crate::sessions::session_mode(self, session)?.as_deref() != Some("agent")
        {
            return Ok(Value::Null);
        }
        let today = chrono::Local::now().date_naive();
        let mut stmt=self.conn.prepare("SELECT id,json_extract(scope_key,'$[1]') AS day FROM memory_records
      WHERE scope='daily' AND deleted_at IS NULL AND status IN ('active','waiting')
      AND profile_section IS NULL AND source NOT IN ('assistant-profile','assistant-compaction')
      AND json_valid(scope_key) AND json_extract(scope_key,'$[1]') BETWEEN ?1 AND ?2
      AND instr(json_extract(scope_key,'$[0]'),'assistant-memory:')!=1
      AND NOT EXISTS(SELECT 1 FROM daily_profile_versions d WHERE d.session_id=?3 AND d.day=json_extract(memory_records.scope_key,'$[1]'))
      ORDER BY day,updated_at DESC,id")?;
        let mut rows = stmt.query(params![
            (today - chrono::Duration::days(6)).to_string(),
            (today - chrono::Duration::days(1)).to_string(),
            session
        ])?;
        let mut day = String::new();
        let mut sources = Vec::new();
        let mut remaining = 44000;
        let mut truncated = false;
        let mut projects = std::collections::BTreeSet::new();
        while let Some(row) = rows.next()? {
            let date: String = row.get(1)?;
            if !day.is_empty() && date != day {
                break;
            }
            if sources.len() >= 32 {
                truncated = true;
                break;
            }
            let Some(record) = self.memory_get(&row.get::<_, String>(0)?, true)? else {
                continue;
            };
            if !self.assistant_profile_source_allowed(session, &record)? {
                continue;
            }
            let key: Value = serde_json::from_str(&record.scope_key)?;
            if let Some(path) = key[0].as_str() {
                projects.insert(path.to_owned());
            }
            day = date;
            append_record(&mut sources, &record, &mut remaining, &mut truncated);
        }
        if sources.is_empty() {
            return Ok(Value::Null);
        }
        for project in projects {
            let mut stmt=self.conn.prepare("SELECT id FROM memory_records WHERE scope='project' AND scope_key=?1 AND deleted_at IS NULL AND status IN ('active','waiting') AND profile_section IS NULL ORDER BY updated_at DESC,id LIMIT 4")?;
            for id in stmt.query_map([project], |r| r.get::<_, String>(0))? {
                if sources.len() >= 48 {
                    truncated = true;
                    break;
                }
                if let Some(record) = self.memory_get(&id?, true)? {
                    if self.assistant_profile_source_allowed(session, &record)? {
                        append_record(&mut sources, &record, &mut remaining, &mut truncated);
                    }
                }
            }
        }
        let doc = self.profile_snapshot(session, None)?.unwrap_or(Value::Null);
        let sections = self.profile_sections_or_records(session, &doc)?;
        let existing:Vec<_>=sections.iter().filter(|s|dynamic(&s.section)&&!s.content.is_empty()).map(|s|json!({
      "id":format!("chapter:{}",s.section),"scope":"session","status":"active","kind":"fact","revision":1,
      "profileSection":s.section,"title":s.section,"content":s.content.chars().take(1000).collect::<String>(),"updatedAt":doc["createdAt"].as_i64().unwrap_or(0)
    })).collect();
        Ok(
            json!({"day":day,"versionId":doc["id"],"context":{"version":1,"sources":sources,"existingProfile":existing,"truncated":truncated}}),
        )
    }
    pub(crate) fn daily_profile(&self, input: &Value) -> Result<Value> {
        let session = input["sessionId"]
            .as_str()
            .ok_or_else(|| anyhow!("session required"))?;
        if input["action"] == "prepare" {
            return self.next_profile_day(session);
        }
        if input["action"] != "apply" {
            return Err(anyhow!("unknown daily profile action"));
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let job = self.next_profile_day(session)?;
        if job.is_null()
            || job["day"] != input["job"]["day"]
            || job["versionId"] != input["job"]["versionId"]
        {
            return Err(anyhow!("stale daily profile"));
        }
        let day = job["day"].as_str().ok_or_else(|| anyhow!("missing day"))?;
        let sources = job["context"]["sources"]
            .as_array()
            .ok_or_else(|| anyhow!("missing sources"))?;
        let candidates = input["candidates"]
            .as_array()
            .filter(|a| a.len() <= 8)
            .ok_or_else(|| anyhow!("invalid daily candidates"))?;
        for c in candidates {
            if !sources.iter().any(|s| {
                s["scope"] == "daily"
                    && s["id"] == c["evidenceSource"]["memoryId"]
                    && s["revision"] == c["evidenceSource"]["revision"]
            }) {
                return Err(anyhow!("unexpected daily evidence"));
            }
        }
        let previous = self.profile_snapshot(session, None)?.unwrap_or(Value::Null);
        let mut sections = self.profile_sections_or_records(session, &previous)?;
        let id = uuid::Uuid::new_v4().to_string();
        let result = self.admit_profile_candidates(&tx, session, &id, None, candidates)?;
        if result["rejected"] != 0 {
            return Err(anyhow!("daily evidence rejected"));
        }
        const DYNAMIC_CHAPTER_MAX_PARAGRAPHS: usize = 30;
        const DYNAMIC_CHAPTER_SOFT_CHARS: usize = 6_000;
        for section in sections.iter_mut().filter(|s| dynamic(&s.section)) {
            let mut lines = Vec::new();
            for entity in result["ids"].as_array().into_iter().flatten() {
                if let Some(record) = self.memory_get(entity.as_str().unwrap_or_default(), true)? {
                    if record.status == "active"
                        && record.profile_section.as_deref() == Some(&section.section)
                    {
                        lines.push(format!("{day} · {}", record.content));
                    }
                }
            }
            if !lines.is_empty() {
                let mut content = lines.join("\n\n");
                let mut paragraph_count = lines.len();
                for paragraph in section.content.split("\n\n").filter(|p| !p.is_empty()) {
                    if paragraph_count >= DYNAMIC_CHAPTER_MAX_PARAGRAPHS
                        || content.chars().count() + paragraph.chars().count() + 2
                            > DYNAMIC_CHAPTER_SOFT_CHARS.min(CHAPTER_LIMIT)
                    {
                        break;
                    }
                    content.push_str("\n\n");
                    content.push_str(paragraph);
                    paragraph_count += 1;
                }
                section.content = content;
            }
        }
        validate_sections(&sections)?;
        tx.execute("INSERT INTO daily_profile_versions(id,session_id,day,major,minor,created_at,sections_json) VALUES(?1,?2,?3,?4,?5,?6,?7)",params![id,session,day,previous["major"].as_i64().unwrap_or(0),previous["minor"].as_i64().unwrap_or(0),now_ms(),serde_json::to_string(&sections)?])?;
        crate::audit::append_tx(
            &tx,
            "daily_profile_saved",
            Some(session),
            json!({"day":day,"versionId":id}),
        )?;
        tx.commit()?;
        Ok(json!({"day":day,"versionId":id}))
    }
}
