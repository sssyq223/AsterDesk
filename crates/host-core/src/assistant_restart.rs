//! User-confirmed desktop restart. The Host lock encloses admission checks and commit.
//! Receipts and retirement tombstones use the existing versioned KV extension boundary.
use anyhow::{anyhow, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{db::Database, sessions, state::AppState, transcripts};

const RECEIPTS: &str = "assistant.restart.receipts.v1";
const RETIRED: &str = "assistant.restart.retired.v1";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    request_id: String,
    confirmed: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    session_id: String,
    retired_session_ids: Vec<String>,
}

pub fn is_retired(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM kv WHERE ns=?1 AND key=?2)",
        params![RETIRED, id],
        |row| row.get(0),
    )?)
}

fn identities(db: &Database) -> Result<Vec<String>> {
    Ok(db
        .conn()
        .prepare("SELECT session_id FROM assistant_session_identities ORDER BY session_id")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?)
}

fn require_idle(st: &AppState, id: &str) -> Result<()> {
    // beginTurn persists running before runtime execution: this covers admitted
    // turns as well as streaming ones. Queue and collaboration are separate authorities.
    let busy: bool = st.db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE session_id=?1 AND status IN ('running','queued','admitted'))
         OR EXISTS(SELECT 1 FROM turn_queue WHERE session_id=?1)
         OR EXISTS(SELECT 1 FROM plan_approvals WHERE session_id=?1 AND (status='pending' OR execution_state IN ('queued','running')))
         OR EXISTS(SELECT 1 FROM session_collaboration_messages
                   WHERE (source_session_id=?1 OR target_session_id=?1) AND status IN ('queued','running'))",
        [id], |row| row.get(0),
    )?;
    if busy
        || !st.permissions.pending_requests(Some(id)).is_empty()
        || st
            .active_bash_cancellations
            .keys()
            .any(|(session, _)| session == id)
    {
        return Err(anyhow!("AGENT_BUSY: assistant has outstanding work"));
    }
    Ok(())
}

/// Only the trusted desktop RPC dispatch calls this; no plugin/model operation.
pub fn restart(st: &mut AppState, input: Value) -> Result<Value> {
    let request: Request =
        serde_json::from_value(input).map_err(|e| anyhow!("INVALID_PARAMS: {e}"))?;
    if !request.confirmed
        || request.request_id.trim().is_empty()
        || request.request_id.len() > 128
        || request.request_id.trim() != request.request_id
        || request.request_id.chars().any(char::is_control)
    {
        return Err(anyhow!(
            "INVALID_PARAMS: confirmed:true and a nonblank requestId (at most 128 bytes) required"
        ));
    }
    if let Some(value) = st.db.kv_get(RECEIPTS, &request.request_id)? {
        let receipt: Receipt = serde_json::from_value(value.clone())?;
        finish_cleanup(st, &receipt);
        return Ok(value);
    }
    let tx = st.db.conn().unchecked_transaction()?;
    let retired = identities(&st.db)?;
    for id in &retired {
        require_idle(st, id)?;
    }
    let fresh = sessions::create_session_with_options(
        &st.db,
        sessions::SessionCreateOptions {
            title: Some("私人助理".into()),
            mode: Some("agent".into()),
            permission_mode: Some("ask".into()),
            ..Default::default()
        },
    )?;
    super::register(&st.db, &fresh.id)?;
    for id in &retired {
        // Never traverse worker ownership to delete worker sessions or transcripts.
        // Remove ledger links only; worker-visible transcript messages remain intact.
        st.db.conn().execute("DELETE FROM assistant_task_deliveries WHERE grant_id IN (SELECT id FROM assistant_task_grants WHERE source_session_id=?1) OR message_id IN (SELECT id FROM session_collaboration_messages WHERE source_session_id=?1 OR target_session_id=?1)", [id])?;
        st.db.conn().execute(
            "DELETE FROM kv WHERE ns='task_grant_thinking' AND key IN (SELECT id FROM assistant_task_grants WHERE source_session_id=?1)",
            [id],
        )?;
        st.db.conn().execute(
            "DELETE FROM assistant_task_grants WHERE source_session_id=?1",
            [id],
        )?;
        st.db.conn().execute("DELETE FROM session_collaboration_messages WHERE source_session_id=?1 OR target_session_id=?1", [id])?;
        st.db.conn().execute("DELETE FROM session_collaboration_links WHERE session_id=?1 OR created_by_session_id=?1", [id])?;
        // Tombstones prevent stale controller imports, outbox replay, and orphan
        // transcript recovery from reviving the retired identity after a crash.
        st.db
            .kv_set(RETIRED, id, &json!({"requestId":request.request_id}))?;
        st.db
            .conn()
            .execute("DELETE FROM sessions WHERE id=?1", [id])?;
        st.db.conn().execute(
            "DELETE FROM assistant_session_identities WHERE session_id=?1",
            [id],
        )?;
    }
    // Read raw settings to preserve even unknown/legacy settings verbatim.
    if let Some(mut settings) = st.db.kv_get("app", "app")? {
        let object = settings
            .as_object_mut()
            .ok_or_else(|| anyhow!("invalid stored app settings"))?;
        object.remove("assistantPersona");
        object.remove("assistantName");
        object.remove("assistantTimeAwareness");
        st.db.kv_set("app", "app", &settings)?;
    }
    let receipt = Receipt {
        session_id: fresh.id,
        retired_session_ids: retired,
    };
    let value = serde_json::to_value(&receipt)?;
    st.db.kv_set(RECEIPTS, &request.request_id, &value)?;
    tx.commit()?;
    // File failures cannot turn a committed reset into a second reset. Retry on
    // receipt replay and startup; persistent tombstones fence failed cleanup.
    finish_cleanup(st, &receipt);
    Ok(value)
}

fn finish_cleanup(st: &mut AppState, receipt: &Receipt) {
    for id in &receipt.retired_session_ids {
        st.session_grants.remove(id);
        st.hashline.drop_session(id);
        sessions::invalidate_transcript_layout(id);
        remove_retired_files(&st.db, id);
    }
}

pub fn retry_cleanup(db: &Database) -> Result<()> {
    let mut stmt = db.conn().prepare("SELECT key FROM kv WHERE ns=?1")?;
    for id in stmt.query_map([RETIRED], |row| row.get::<_, String>(0))? {
        remove_retired_files(db, &id?);
    }
    Ok(())
}

// Only retired assistants use this additional cleanup; ordinary deletion is unchanged.
fn remove_retired_files(db: &Database, id: &str) {
    transcripts::remove_session_files(db.data_dir(), id);
    let path = match transcripts::revisions_path(db.data_dir(), id) {
        Ok(path) => path.with_extension("jsonl.tmp"),
        Err(error) => {
            tracing::warn!(%error, "retired assistant revision temp path rejected");
            return;
        }
    };
    if let Err(error) = std::fs::remove_file(&path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(path = %path.display(), %error, "retired assistant revision temp cleanup failed");
        }
    }
}
