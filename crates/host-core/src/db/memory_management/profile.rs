//! User-facing profile projection; never available through the agent Host proxy.
use super::*;

impl Database {
    pub(super) fn memory_manage_profile(&self, input: &Value) -> Result<Value> {
        let session_id = input["profileSessionId"]
            .as_str()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| anyhow!("profileSessionId required"))?;
        if !crate::assistant_identity::is_assistant(self, session_id)? {
            return Err(anyhow!("profileSessionId must identify an assistant"));
        }
        let query = input["query"].as_str().unwrap_or("").trim();
        let offset = input["offset"].as_i64().unwrap_or(0).max(0);
        // Ownership follows scope_key, not the editable/display-only origin.
        // Caller-supplied status/deletion flags cannot widen this projection.
        let filter = "FROM memory_records m
            WHERE m.deleted_at IS NULL AND m.status='active'
            AND (m.scope='global' OR (m.scope='session' AND m.scope_key=?1
                AND m.kind='fact' AND m.profile_section IN ('current_focus','recent_activity')))";
        let limit = if query.is_empty() { 50 } else { 2000 };
        let page_offset = if query.is_empty() { offset } else { 0 };
        let mut stmt = self.conn().prepare(&format!(
            "SELECT m.id {filter} ORDER BY m.updated_at DESC,m.id LIMIT ?2 OFFSET ?3"
        ))?;
        let ids = stmt
            .query_map(params![session_id, limit, page_offset], |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let records = ids
            .iter()
            .map(|id| self.memory_get(id, true))
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        let (total, memories) = if query.is_empty() {
            let total: i64 = self.conn().query_row(
                &format!("SELECT COUNT(*) {filter}"),
                [session_id],
                |row| row.get(0),
            )?;
            (total, records)
        } else {
            let ranked = crate::db::memory::filter_and_rank_memory_records(records, query);
            let total = ranked.len() as i64;
            (
                total,
                ranked.into_iter().skip(offset as usize).take(50).collect(),
            )
        };
        let mut origins = Vec::new();
        for memory in &memories {
            if let Some(origin) = self.memory_manage_origin(&memory.id)? {
                origins.push(origin);
            }
        }
        Ok(json!({"memories":memories,"total":total,"origins":origins,
            "candidates":[],"candidateTotal":0,"sources":[],"partitions":[]}))
    }
}
