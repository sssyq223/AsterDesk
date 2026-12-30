//! Bounded comparison/source snapshot and shared authorization for profile synthesis.
use super::*;

impl Database {
    pub(super) fn assistant_profile_source_allowed(
        &self,
        session_id: &str,
        record: &MemoryRecord,
    ) -> Result<bool> {
        if record.deleted_at.is_some()
            || !matches!(record.status.as_str(), "active" | "waiting")
            || record.profile_section.is_some()
            || matches!(
                record.source.as_str(),
                "assistant-profile" | "assistant-compaction"
            )
        {
            return Ok(false);
        }
        // Public record projection normalizes inapplicable profile sections.
        // Evidence eligibility must inspect the stored value, not that projection.
        let profile_derived: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM memory_records WHERE id=?1 AND profile_section IS NOT NULL)",
            [&record.id], |row| row.get(0))?;
        if profile_derived {
            return Ok(false);
        }
        let cross_project = self.assistant_cross_project_read_allowed(session_id)?;
        if record.scope == "project" {
            return Ok(cross_project && canonical_project_path(&record.scope_key).is_some());
        }
        if record.scope != "daily" {
            return Ok(false);
        }
        let key: Value = match serde_json::from_str(&record.scope_key) {
            Ok(value) => value,
            Err(_) => return Ok(false),
        };
        let Some(parts) = key.as_array().filter(|parts| parts.len() == 2) else {
            return Ok(false);
        };
        let (Some(owner), Some(date)) = (parts[0].as_str(), parts[1].as_str()) else {
            return Ok(false);
        };
        let Ok(date) = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d") else {
            return Ok(false);
        };
        let age = (chrono::Local::now().date_naive() - date).num_days();
        if !(0..7).contains(&age) {
            return Ok(false);
        }
        if owner.starts_with("assistant-memory:") {
            // The assistant's own daily partition is always readable without cross-project grant.
            return Ok(owner == format!("assistant-memory:{session_id}"));
        }
        Ok(cross_project && canonical_project_path(owner).is_some())
    }

    pub fn assistant_profile_context(&self, session_id: &str) -> Result<Value> {
        self.require_active_memory(session_id)?;
        if !crate::assistant_identity::is_assistant(self, session_id)? {
            return Err(anyhow!("Assistant identity required"));
        }
        let mut truncated = false;
        let mut remaining = 48_000usize;
        let mut existing_profile = Vec::new();
        let mut sources = Vec::new();
        // Surface the latest profile overlay snapshot first when manual or daily
        // snapshots exist, so the assistant and subsequent compactions observe
        // user manual edits directly even after later compactions.
        if self.has_profile_overlay(session_id)? {
            if let Some(doc) = self.profile_snapshot(session_id, None)? {
                let updated_at = doc["createdAt"].as_i64().unwrap_or(0);
                if let Some(sections) = doc["sections"].as_array() {
                    for item in sections {
                        let Some(sec) = item["section"].as_str() else {
                            continue;
                        };
                        let content = item["content"].as_str().unwrap_or_default().trim();
                        if content.is_empty() || existing_profile.len() >= 16 {
                            continue;
                        }
                        let entry = serde_json::json!({
                            "id": format!("profile-doc:{sec}"),
                            "revision": doc["minor"].as_i64().unwrap_or(1).max(1),
                            "scope": if matches!(sec, "current_focus" | "recent_activity") { "session" } else { "global" },
                            "kind": if sec == "stable_preferences" { "preference" } else { "fact" },
                            "status": "active",
                            "profileSection": sec,
                            "title": sec,
                            "content": content.chars().take(2000).collect::<String>(),
                            "updatedAt": updated_at,
                        });
                        let bytes = serde_json::to_vec(&entry)
                            .map(|v| v.len())
                            .unwrap_or(usize::MAX);
                        if bytes <= remaining {
                            remaining -= bytes;
                            existing_profile.push(entry);
                        } else {
                            truncated = true;
                        }
                    }
                }
            }
        }
        // Match the user-facing profile ownership rules; pending candidates are
        // intentionally absent and caller arguments cannot widen the projection.
        let mut stmt = self.conn.prepare_cached(
            "SELECT id FROM memory_records
            WHERE deleted_at IS NULL AND status='active' AND
            (scope='global' OR (scope='session' AND scope_key=?1 AND kind='fact'
              AND profile_section IN ('current_focus','recent_activity')))
            ORDER BY updated_at DESC,id LIMIT 17",
        )?;
        let ids = stmt
            .query_map([session_id], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            if existing_profile.len() == 16 {
                truncated = true;
                break;
            }
            if let Some(record) = self.memory_get(&id, true)? {
                append_record(
                    &mut existing_profile,
                    &record,
                    &mut remaining,
                    &mut truncated,
                );
            }
        }
        let cross_project = self.assistant_cross_project_read_allowed(session_id)?;
        let cutoff = (chrono::Local::now().date_naive() - chrono::Duration::days(6)).to_string();
        let today = chrono::Local::now().date_naive().to_string();
        let partition = format!("assistant-memory:{session_id}");
        let ids: Vec<String> = if cross_project {
            // Scope and age checks happen before the SQL cap, so recent profile
            // or foreign-assistant records cannot starve eligible project data.
            let mut stmt = self.conn.prepare_cached("SELECT id FROM memory_records
                WHERE deleted_at IS NULL AND status IN ('active','waiting') AND profile_section IS NULL
                  AND source NOT IN ('assistant-profile','assistant-compaction') AND
                  (scope='project' OR (scope='daily' AND json_valid(scope_key) AND
                    json_extract(scope_key,'$[1]') BETWEEN ?1 AND ?2 AND
                    (json_extract(scope_key,'$[0]')=?3 OR
                     instr(json_extract(scope_key,'$[0]'),'assistant-memory:')!=1)))
                ORDER BY updated_at DESC,id LIMIT 65")?;
            let rows = stmt
                .query_map(params![cutoff, today, partition], |row| {
                    row.get::<_, String>(0)
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        } else {
            // Even without cross-project read, include this assistant's own recent daily notes.
            let mut stmt = self.conn.prepare_cached("SELECT id FROM memory_records
                WHERE deleted_at IS NULL AND status IN ('active','waiting') AND profile_section IS NULL
                  AND source NOT IN ('assistant-profile','assistant-compaction')
                  AND scope='daily' AND json_valid(scope_key)
                  AND json_extract(scope_key,'$[1]') BETWEEN ?1 AND ?2
                  AND json_extract(scope_key,'$[0]')=?3
                ORDER BY updated_at DESC,id LIMIT 33")?;
            let rows = stmt
                .query_map(params![cutoff, today, partition], |row| {
                    row.get::<_, String>(0)
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for id in ids {
            if sources.len() == 48 {
                truncated = true;
                break;
            }
            if let Some(record) = self.memory_get(&id, true)? {
                if self.assistant_profile_source_allowed(session_id, &record)? {
                    append_record(&mut sources, &record, &mut remaining, &mut truncated);
                }
            }
        }
        crate::audit::append(
            self,
            "assistant_profile_context_read",
            Some(session_id),
            serde_json::json!({"profileCount":existing_profile.len(),"sourceCount":sources.len(),"truncated":truncated}),
        )?;
        Ok(
            serde_json::json!({"version":1,"existingProfile":existing_profile,"sources":sources,"truncated":truncated}),
        )
    }
}

pub(super) fn append_record(
    target: &mut Vec<Value>,
    record: &MemoryRecord,
    remaining: &mut usize,
    truncated: &mut bool,
) {
    let mut value = serde_json::json!({"id":record.id,"revision":record.revision,"scope":record.scope,
        "kind":record.kind,"status":record.status,"title":record.title,"content":record.content,
        "updatedAt":record.updated_at});
    for (key, text) in [
        ("profileSection", &record.profile_section),
        ("topicKey", &record.topic_key),
        ("projectTag", &record.project_tag),
    ] {
        if let Some(text) = text {
            value[key] = serde_json::json!(text);
        }
    }
    let owner = if record.scope == "project" {
        Some(record.scope_key.clone())
    } else if record.scope == "daily" {
        serde_json::from_str::<Value>(&record.scope_key)
            .ok()
            .and_then(|key| key[0].as_str().map(str::to_owned))
    } else {
        None
    };
    if let Some(owner) = owner.filter(|owner| !owner.starts_with("assistant-memory:")) {
        value["projectPath"] = serde_json::json!(owner);
    }
    // Reserve array separators and envelope overhead without cutting quotes.
    let cost = value.to_string().len() + 8;
    if cost > *remaining {
        *truncated = true;
        return;
    }
    *remaining -= cost;
    target.push(value);
}
