use super::*;
use serde::Deserialize;
use serde_json::json;

const SOURCE: &str = "assistant-compaction";
const PROVENANCE_NS: &str = "memory.compaction-source.v1";
const MAX_CANDIDATES: usize = 8;

#[cfg(test)]
#[path = "reconciliation_tests.rs"]
mod tests;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReconciliationCandidate {
    scope: String,
    kind: String,
    title: String,
    content: String,
    evidence: String,
    confidence: Option<f64>,
    event_date_text: Option<String>,
    date_precision: Option<String>,
    timezone: Option<String>,
    uncertain: Option<bool>,
}

impl Database {
    pub(crate) fn memory_compaction_source(&self, id: &str) -> Result<Option<Value>> {
        let text: Option<String> = self
            .conn
            .query_row(
                "SELECT value_json FROM kv WHERE ns=?1 AND key=?2",
                params![PROVENANCE_NS, id],
                |row| row.get(0),
            )
            .optional()?;
        text.map(|value| serde_json::from_str(&value).map_err(Into::into))
            .transpose()
    }

    pub(super) fn copy_memory_compaction_source(
        &self,
        candidate_id: &str,
        memory_id: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO kv(ns,key,value_json,updated_at)
             SELECT ns,?2,value_json,updated_at FROM kv WHERE ns=?1 AND key=?3",
            params![PROVENANCE_NS, memory_id, candidate_id],
        )?;
        Ok(())
    }

    pub(crate) fn memory_reconcile_compaction(&self, input: &Value) -> Result<Value> {
        let session_id = input
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| anyhow!("sessionId required"))?;
        let checkpoint_id = input
            .get("checkpointId")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty() && v.len() <= 512)
            .ok_or_else(|| anyhow!("checkpointId required"))?;
        let through_message_id = input
            .get("throughMessageId")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| anyhow!("throughMessageId required"))?;
        let raw_candidates = input
            .get("candidates")
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow!("candidates array required"))?;
        if raw_candidates.len() > MAX_CANDIDATES {
            return Err(anyhow!("too many reconciliation candidates"));
        }
        // This is the same connection used by the established save/candidate helpers.
        // None of those helpers begins or commits a transaction: all writes below,
        // including their origins and audit entries, share this rollback boundary.
        let tx = self.conn.unchecked_transaction()?;
        if !crate::assistant_identity::is_assistant(self, session_id)?
            || !self.active_memory_allowed(session_id)?
            || crate::sessions::session_mode(self, session_id)?.as_deref() != Some("agent")
        {
            return Err(anyhow!("assistant memory reconciliation is not allowed"));
        }
        let boundary: Option<i64> = tx
            .query_row(
                "SELECT seq FROM messages WHERE session_id=?1 AND id=?2",
                params![session_id, through_message_id],
                |row| row.get(0),
            )
            .optional()?;
        let boundary = boundary
            .ok_or_else(|| anyhow!("compaction boundary does not belong to this session"))?;
        let project_path: Option<String> = tx.query_row(
            "SELECT p.path FROM sessions s LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?1 AND s.deleted_at IS NULL",
            params![session_id], |row| row.get::<_, Option<String>>(0),
        ).optional()?.flatten();
        let mut saved = 0usize;
        let mut candidates = 0usize;
        let mut rejected = 0usize;
        let mut accepted = Vec::new();
        for raw in raw_candidates {
            let candidate: ReconciliationCandidate = match serde_json::from_value(raw.clone()) {
                Ok(value) => value,
                Err(_) => {
                    rejected += 1;
                    continue;
                }
            };
            if !matches!(candidate.scope.as_str(), "global" | "project" | "session")
                || !matches!(
                    candidate.kind.as_str(),
                    "decision" | "preference" | "open_item"
                )
            {
                rejected += 1;
                continue;
            }
            let title = candidate.title.trim();
            let content = candidate.content.trim();
            let evidence = candidate.evidence.as_str();
            if title.is_empty()
                || content.is_empty()
                || evidence.trim().is_empty()
                || title.len() > MAX_MEMORY_TITLE_BYTES
                || content.len() > MAX_MEMORY_CONTENT_BYTES
                || evidence.len() > 4_000
                || candidate
                    .event_date_text
                    .as_deref()
                    .is_some_and(|v| v.len() > 480 || reject_sensitive_memory(v).is_err())
                || candidate
                    .confidence
                    .is_some_and(|v| !v.is_finite() || !(0.0..=1.0).contains(&v))
                || candidate.date_precision.as_deref().is_some_and(|v| {
                    !matches!(
                        v,
                        "unknown" | "year" | "month" | "day" | "minute" | "second"
                    )
                })
                || candidate
                    .timezone
                    .as_deref()
                    .is_some_and(|v| v.len() > 256 || reject_sensitive_memory(v).is_err())
                || reject_sensitive_memory(title).is_err()
                || reject_sensitive_memory(content).is_err()
                || reject_sensitive_memory(evidence).is_err()
            {
                rejected += 1;
                continue;
            }
            let evidence_source: Option<(String, Option<String>, i64)> = tx
                .query_row(
                    "SELECT id,turn_id,created_at FROM messages
                 WHERE session_id=?1 AND role='user' AND seq<=?2 AND instr(text,?3)>0
                 ORDER BY seq DESC LIMIT 1",
                    params![session_id, boundary, evidence],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;
            let Some((message_id, turn_id, source_created_at)) = evidence_source else {
                rejected += 1;
                continue;
            };
            // An event date is a quote, not a model-invented normalized timestamp.
            if candidate
                .event_date_text
                .as_deref()
                .is_some_and(|v| v.is_empty() || !evidence.contains(v))
            {
                rejected += 1;
                continue;
            }
            let scope_key = match candidate.scope.as_str() {
                "global" => String::new(),
                "session" => session_id.to_string(),
                "project" => match project_path.as_deref().and_then(canonical_project_path) {
                    Some(path) => path,
                    None => {
                        rejected += 1;
                        continue;
                    }
                },
                _ => unreachable!(),
            };
            let source_kind = if candidate.kind == "open_item" {
                "decision"
            } else {
                candidate.kind.as_str()
            };
            // Include forgotten records and resolved candidates: automatic compaction
            // must not undo a user's forget/reject decision on a later checkpoint.
            let known: bool = tx.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM memory_candidates WHERE scope=?1 AND scope_key=?2
                      AND title=?3 AND content=?4 AND kind=?5 AND session_id=?6
                    UNION ALL
                    SELECT 1 FROM memory_records WHERE scope=?1 AND scope_key=?2
                      AND title=?3 AND content=?4 AND kind=?5 AND source!='assistant-profile'
                )",
                params![
                    candidate.scope,
                    scope_key,
                    title,
                    content,
                    source_kind,
                    session_id
                ],
                |row| row.get(0),
            )?;
            if known {
                continue;
            }
            let entity_id = if candidate.scope == "global" && source_kind != "preference" {
                let record = self.memory_candidate_create(
                    session_id,
                    &candidate.scope,
                    &scope_key,
                    title,
                    content,
                    source_kind,
                    SOURCE,
                    candidate.confidence,
                )?;
                candidates += 1;
                record.id
            } else {
                let status = if candidate.kind == "open_item" || candidate.uncertain == Some(true) {
                    "waiting"
                } else {
                    "active"
                };
                let record = self.memory_save_with_meta(
                    None,
                    &candidate.scope,
                    &scope_key,
                    title,
                    content,
                    source_kind,
                    SOURCE,
                    candidate.confidence,
                    false,
                    MemoryMeta {
                        status: Some(status),
                        ..MemoryMeta::default()
                    },
                )?;
                if candidate.scope != "global" {
                    tx.execute("INSERT OR IGNORE INTO memory_origins SELECT ?1,id,title FROM sessions WHERE id=?2",
                        params![record.id, session_id])?;
                }
                saved += 1;
                record.id
            };
            let provenance = json!({
                "version":1,"sessionId":session_id,"messageId":message_id,"turnId":turn_id,
                "sourceCreatedAt":source_created_at,"checkpointId":checkpoint_id,
                "throughMessageId":through_message_id,"kind":candidate.kind,"evidence":evidence,
                "eventDateText":candidate.event_date_text,"datePrecision":candidate.date_precision,
                "timezone":candidate.timezone,"uncertain":candidate.uncertain,
            });
            tx.execute(
                "INSERT INTO kv(ns,key,value_json,updated_at) VALUES(?1,?2,?3,?4)",
                params![PROVENANCE_NS, entity_id, provenance.to_string(), now_ms()],
            )?;
            crate::audit::append_tx(
                &tx,
                "memory_compaction_reconciled",
                Some(session_id),
                json!({"checkpointId":checkpoint_id,"throughMessageId":through_message_id,
                    "scope":candidate.scope,"kind":candidate.kind,"entityId":entity_id}),
            )?;
            accepted.push(entity_id);
        }
        tx.commit()?;
        Ok(
            json!({"ok":true,"saved":saved,"candidates":candidates,"rejected":rejected,"ids":accepted}),
        )
    }
}
