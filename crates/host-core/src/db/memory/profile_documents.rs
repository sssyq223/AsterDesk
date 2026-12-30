//! Immutable user-facing document overlays, separate from evidence-bearing memory.
use super::*;
use serde::Deserialize;
use serde_json::json;

mod daily;
const CHAPTER_LIMIT: usize = 20_000;
const DOCUMENT_LIMIT: usize = 80_000;

#[cfg(test)]
#[path = "profile_documents_tests.rs"]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Section {
    section: String,
    content: String,
}

fn validate_sections(sections: &[Section]) -> Result<()> {
    if sections.len() != PROFILE_SECTIONS.len() {
        return Err(anyhow!(
            "profile sections must contain all five chapters exactly once"
        ));
    }
    let mut names = std::collections::HashSet::new();
    let mut total = 0;
    for section in sections {
        if !PROFILE_SECTIONS.contains(&section.section.as_str())
            || !names.insert(section.section.as_str())
        {
            return Err(anyhow!("invalid or duplicate profile chapter"));
        }
        let size = section.content.chars().count();
        if size > CHAPTER_LIMIT {
            return Err(anyhow!("profile chapter exceeds 20000 characters"));
        }
        total += size;
        reject_sensitive_memory(&section.content)?;
    }
    if total > DOCUMENT_LIMIT {
        return Err(anyhow!("profile document exceeds 80000 characters"));
    }
    Ok(())
}

impl Database {
    fn require_profile_document_session<'a>(&self, input: &'a Value) -> Result<&'a str> {
        let session = input["profileSessionId"]
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.len() <= 512)
            .ok_or_else(|| anyhow!("profileSessionId required"))?;
        if !crate::assistant_identity::is_assistant(self, session)?
            || !self.active_memory_allowed(session)?
        {
            return Err(anyhow!("assistant profile access is not allowed"));
        }
        Ok(session)
    }

    pub(super) fn profile_snapshot(
        &self,
        session: &str,
        version: Option<&str>,
    ) -> Result<Option<Value>> {
        let row = self
            .conn
            .query_row(
                "SELECT id,major,minor,created_at,source,sections_json,day
             FROM profile_history WHERE session_id=?1 AND (?2 IS NULL OR id=?2)
             ORDER BY major DESC,minor DESC,seq DESC LIMIT 1",
                params![session, version],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, Option<String>>(6)?,
                    ))
                },
            )
            .optional()?;
        row.map(|(id, major, minor, created, source, sections, day)| {
            let sections: Vec<Section> = serde_json::from_str(&sections)?;
            let mut doc = json!({"id":id,"major":major,"minor":minor,"createdAt":created,
                "source":source,"sections":sections});
            if let Some(day) = day {
                doc["day"] = json!(day);
            }
            Ok(doc)
        })
        .transpose()
    }

    pub(crate) fn memory_manage_profile_document(&self, input: &Value) -> Result<Value> {
        let session = self.require_profile_document_session(input)?;
        match input["action"].as_str() {
            Some("profileHistory") => {
                let limit = match input.get("limit") {
                    None => 50,
                    Some(value) => value
                        .as_i64()
                        .filter(|n| (1..=200).contains(n))
                        .ok_or_else(|| anyhow!("profile history limit must be 1..200"))?,
                };
                let mut stmt = self.conn.prepare(
                    "SELECT id,major,minor,created_at,source,day FROM profile_history
                     WHERE session_id=?1 ORDER BY major DESC,minor DESC,seq DESC LIMIT ?2",
                )?;
                let versions = stmt
                    .query_map(params![session, limit], |r| {
                        let mut version=json!({"id":r.get::<_,String>(0)?,"major":r.get::<_,i64>(1)?,
                        "minor":r.get::<_,i64>(2)?,"createdAt":r.get::<_,i64>(3)?,
                        "source":r.get::<_,String>(4)?});
                        if let Some(day)=r.get::<_,Option<String>>(5)? {version["day"]=json!(day);}
                        Ok(version)
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                let current = versions
                    .first()
                    .map(|v| v["id"].clone())
                    .unwrap_or(Value::Null);
                Ok(json!({"versions":versions,"currentVersionId":current}))
            }
            Some("profileDocument") => {
                let version = match input.get("versionId") {
                    None => None,
                    Some(value) => Some(
                        value
                            .as_str()
                            .filter(|id| !id.is_empty() && id.len() <= 512)
                            .ok_or_else(|| anyhow!("invalid profile versionId"))?,
                    ),
                };
                Ok(json!({"document":self.profile_snapshot(session, version)?}))
            }
            Some("profileSave") => self.save_profile_document(session, input),
            _ => Err(anyhow!("unsupported profile document action")),
        }
    }

    fn save_profile_document(&self, session: &str, input: &Value) -> Result<Value> {
        let expected = match input.get("expectedVersionId") {
            Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() && id.len() <= 512 => Some(id.as_str()),
            _ => return Err(anyhow!("expectedVersionId must be a version id or null")),
        };
        let mut sections: Vec<Section> = serde_json::from_value(input["sections"].clone())?;
        validate_sections(&sections)?;
        sections.sort_by_key(|s| PROFILE_SECTIONS.iter().position(|name| *name == s.section));
        // Acquire the write reservation before checking OCC, including across connections.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        self.require_profile_document_session(input)?;
        let previous = self.profile_snapshot(session, None)?;
        if previous.as_ref().and_then(|s| s["id"].as_str()) != expected {
            return Err(anyhow!("CONFLICT: profile document version changed"));
        }
        let (major, minor) = match &previous {
            Some(previous) => (
                previous["major"]
                    .as_i64()
                    .ok_or_else(|| anyhow!("invalid stored profile major"))?,
                previous["minor"]
                    .as_i64()
                    .ok_or_else(|| anyhow!("invalid stored profile minor"))?
                    + 1,
            ),
            None => (0, 1),
        };
        let document =
            self.insert_profile_snapshot(session, major, minor, "manual", None, &sections)?;
        crate::audit::append_tx(
            &tx,
            "profile_document_saved",
            Some(session),
            json!({"versionId":document["id"],"major":major,"minor":minor}),
        )?;
        tx.commit()?;
        Ok(json!({"document":document}))
    }

    fn insert_profile_snapshot(
        &self,
        session: &str,
        major: i64,
        minor: i64,
        source: &str,
        checkpoint: Option<&str>,
        sections: &[Section],
    ) -> Result<Value> {
        validate_sections(sections)?;
        let id = uuid::Uuid::new_v4().to_string();
        let created = now_ms();
        self.conn.execute(
            "INSERT INTO profile_document_versions
             (id,session_id,major,minor,created_at,source,checkpoint_id,sections_json)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                id,
                session,
                major,
                minor,
                created,
                source,
                checkpoint,
                serde_json::to_string(sections)?
            ],
        )?;
        Ok(
            json!({"id":id,"major":major,"minor":minor,"createdAt":created,"source":source,
            "sections":sections}),
        )
    }

    /// Advisory finalization, called only after transcript append and progress completion.
    /// A storage failure must never invalidate an already-persisted continuation.
    pub(crate) fn finalize_profile_document_compaction(
        &self,
        session: &str,
        compaction: &crate::transcripts::CompactionRecord,
    ) {
        if self
            .try_finalize_profile_document_compaction(session, compaction)
            .is_err()
        {
            // Never log error strings, chapter contents, evidence or caller-supplied IDs.
            tracing::warn!(
                reason = "snapshot_storage_failed",
                "profile document finalization failed"
            );
        }
    }

    fn try_finalize_profile_document_compaction(
        &self,
        session: &str,
        compaction: &crate::transcripts::CompactionRecord,
    ) -> Result<()> {
        let Some(details) = compaction.details.as_ref() else {
            return Ok(());
        };
        let diagnostics = &details["assistantProfileExtraction"];
        let outcome = &details["assistantMemoryReconciliation"];
        if diagnostics["status"].as_str() != Some("completed")
            || !diagnostics["chunks"].as_u64().is_some_and(|n| n > 0)
            || diagnostics["failedChunks"].as_u64() != Some(0)
            || diagnostics
                .get("error")
                .is_some_and(|error| !error.is_null())
            || outcome.get("error").is_some_and(|error| !error.is_null())
            || compaction.id.trim().is_empty()
            || compaction.id.len() > 512
            || compaction.through_message_id.trim().is_empty()
            || compaction.through_message_id.len() > 512
        {
            return Ok(());
        }
        let counts = &outcome["counts"];
        let (Some(saved), Some(candidates), Some(_duplicates), Some(rejected)) = (
            counts["saved"].as_u64(),
            counts["candidates"].as_u64(),
            counts["duplicates"].as_u64(),
            counts["rejected"].as_u64(),
        ) else {
            return Ok(());
        };
        let safe_outcome = match outcome["status"].as_str() {
            Some("saved") => saved > 0 || candidates > 0,
            Some("unchanged") => saved == 0 && candidates == 0 && rejected == 0,
            _ => false,
        };
        if !safe_outcome {
            return Ok(());
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let eligible_session: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND deleted_at IS NULL AND mode='agent')",
            [session], |row| row.get(0),
        )?;
        if !eligible_session
            || !crate::assistant_identity::is_assistant(self, session)?
            || !self.active_memory_allowed(session)?
        {
            return Ok(());
        }
        let owns_boundary: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE session_id=?1 AND id=?2)",
            params![session, compaction.through_message_id],
            |row| row.get(0),
        )?;
        if !owns_boundary {
            return Ok(());
        }
        self.snapshot_compacted_profile(session, &compaction.id)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn has_profile_overlay(&self, session: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM profile_history WHERE session_id=?1 AND source IN ('manual','daily'))",
            [session],
            |r| r.get(0),
        )?)
    }

    /// Builds only the document overlay inside the post-append SQLite transaction.
    /// Once a user manual edit or daily synthesis exists, preserve the latest
    /// snapshot's chapters as the base and merge only newly updated eligible
    /// records instead of silently overwriting manual prose.
    fn snapshot_compacted_profile(&self, session: &str, checkpoint: &str) -> Result<()> {
        let exists: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM profile_document_versions WHERE session_id=?1 AND checkpoint_id=?2)",
            params![session, checkpoint], |r| r.get(0))?;
        if exists {
            return Ok(());
        }
        let previous = self.profile_snapshot(session, None)?;
        let sections = if self.has_profile_overlay(session)? {
            if let Some(prev) = previous.as_ref() {
                let base: Vec<Section> = serde_json::from_value(prev["sections"].clone())?;
                let since = prev["createdAt"].as_i64().unwrap_or(0);
                let prev_id = prev["id"].as_str().unwrap_or_default();
                self.merge_records_into_sections(session, base, since, prev_id)?
            } else {
                self.record_sections(session)?
            }
        } else {
            self.record_sections(session)?
        };
        let major = previous
            .as_ref()
            .and_then(|p| p["major"].as_i64())
            .unwrap_or(0)
            + 1;
        self.insert_profile_snapshot(session, major, 0, "compaction", Some(checkpoint), &sections)?;
        Ok(())
    }
    fn merge_records_into_sections(
        &self,
        session: &str,
        mut sections: Vec<Section>,
        since_ms: i64,
        prev_id: &str,
    ) -> Result<Vec<Section>> {
        let mut earlier_stmt = self
            .conn
            .prepare("SELECT sections_json FROM profile_history WHERE session_id=?1 AND id!=?2")?;
        let earlier_blobs = earlier_stmt
            .query_map(params![session, prev_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut total: usize = sections.iter().map(|s| s.content.chars().count()).sum();
        let mut stmt = self.conn.prepare(
            "SELECT scope,profile_section,kind,status,content,updated_at FROM memory_records
             WHERE deleted_at IS NULL AND status='active' AND updated_at >= ?2
               AND (scope='global' OR (scope='session' AND scope_key=?1 AND kind='fact'
                 AND profile_section IN ('current_focus','recent_activity')))
             ORDER BY updated_at DESC,id",
        )?;
        let mut rows = stmt.query(params![session, since_ms])?;
        while let Some(row) = rows.next()? {
            let scope: String = row.get(0)?;
            let stored: Option<String> = row.get(1)?;
            let kind: String = row.get(2)?;
            let status: String = row.get(3)?;
            let Some(name) = effective_profile_section(&scope, stored.as_deref(), &kind, &status)
            else {
                continue;
            };
            let Some(section) = sections.iter_mut().find(|s| s.section == name) else {
                continue;
            };
            let content: String = row.get(4)?;
            let updated_at: i64 = row.get(5)?;
            let trimmed = content.trim();
            if trimmed.is_empty() || section.content.contains(trimmed) {
                continue;
            }
            if updated_at == since_ms && earlier_blobs.iter().any(|blob| blob.contains(trimmed)) {
                continue;
            }
            let separator = if section.content.is_empty() {
                ""
            } else {
                "\n\n"
            };
            let added = separator.len() + trimmed.chars().count();
            if section.content.chars().count() + added <= CHAPTER_LIMIT
                && total + added <= DOCUMENT_LIMIT
            {
                if section.content.is_empty() {
                    section.content.push_str(trimmed);
                } else {
                    section.content = format!("{trimmed}\n\n{}", section.content);
                }
                total += added;
            }
        }
        Ok(sections)
    }
    fn record_sections(&self, session: &str) -> Result<Vec<Section>> {
        let mut sections = PROFILE_SECTIONS
            .iter()
            .map(|name| Section {
                section: name.to_string(),
                content: String::new(),
            })
            .collect::<Vec<_>>();
        // Every completed checkpoint regenerates all chapters from eligible records.
        // Manual prose belongs only to its immutable historical snapshot.
        let mut total = 0;
        let mut stmt = self.conn.prepare(
            "SELECT scope,profile_section,kind,status,content FROM memory_records
             WHERE deleted_at IS NULL AND status='active'
               AND (scope='global' OR (scope='session' AND scope_key=?1 AND kind='fact'
                 AND profile_section IN ('current_focus','recent_activity')))
             ORDER BY updated_at DESC,id",
        )?;
        let mut rows = stmt.query([session])?;
        while let Some(row) = rows.next()? {
            let scope: String = row.get(0)?;
            let stored: Option<String> = row.get(1)?;
            let kind: String = row.get(2)?;
            let status: String = row.get(3)?;
            let Some(name) = effective_profile_section(&scope, stored.as_deref(), &kind, &status)
            else {
                continue;
            };
            let Some(section) = sections.iter_mut().find(|s| s.section == name) else {
                continue;
            };
            let content: String = row.get(4)?;
            if content.is_empty() {
                continue;
            }
            let separator = if section.content.is_empty() {
                ""
            } else {
                "\n\n"
            };
            let added = separator.len() + content.chars().count();
            if section.content.chars().count() + added <= CHAPTER_LIMIT
                && total + added <= DOCUMENT_LIMIT
            {
                // Never clip a fact mid-sentence or lose its uncertainty qualifier.
                section.content.push_str(separator);
                section.content.push_str(&content);
                total += added;
            }
        }
        Ok(sections)
    }
}
