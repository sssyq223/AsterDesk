//! Catalog metadata and activity are read under the caller's Host state lock.
use std::collections::HashSet;

use anyhow::Result;
use serde::Serialize;
use serde_json::{json, Value};

use crate::{db::Database, sessions};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogSession {
    #[serde(flatten)]
    session: sessions::SessionSummary,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    scheduled_run: bool,
}

fn session_ids(db: &Database, sql: &str) -> Result<HashSet<String>> {
    let mut statement = db.conn().prepare_cached(sql)?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<std::result::Result<_, _>>()?)
}

pub(super) fn list(db: &Database) -> Result<Value> {
    let scheduled = session_ids(
        db,
        "SELECT DISTINCT session_id FROM task_runs WHERE session_id IS NOT NULL",
    )?;
    let running = session_ids(
        db,
        "SELECT session_id FROM turns WHERE status IN ('running', 'queued', 'admitted')
         UNION SELECT session_id FROM turn_queue",
    )?;
    let sessions: Vec<_> = sessions::list_sessions(db)?
        .into_iter()
        .map(|session| CatalogSession {
            scheduled_run: scheduled.contains(&session.id),
            session,
        })
        .collect();
    Ok(json!({ "sessions": sessions, "runningSessionIds": running }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::sync::{mpsc, Mutex};

    #[tokio::test]
    async fn session_list_returns_fresh_activity_and_scheduled_provenance() {
        let dir = tempfile::tempdir().unwrap();
        let mut state = crate::state::AppState::open(dir.path()).unwrap();
        state.handshook = true;
        let state = Arc::new(Mutex::new(state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let created =
            super::super::handle_request(state.clone(), "session.create", json!({}), tx.clone())
                .await
                .unwrap();
        let id = created["session"]["id"].as_str().unwrap();
        let first =
            super::super::handle_request(state.clone(), "session.list", json!({}), tx.clone())
                .await
                .unwrap();
        assert_eq!(first["runningSessionIds"], json!([]));
        assert!(first["sessions"][0].get("scheduledRun").is_none());
        {
            let st = state.lock().await;
            st.db.conn().execute(
                "INSERT INTO turns(id, session_id, status, started_at) VALUES ('fixture-turn', ?1, 'running', 1)",
                [id],
            ).unwrap();
            st.db.conn().execute(
                "INSERT INTO scheduled_tasks(id, title, prompt, created_at, updated_at) VALUES ('fixture-task', 'Fixture', 'Fixture', 1, 1)",
                [],
            ).unwrap();
            st.db.conn().execute(
                "INSERT INTO task_runs(id, task_id, session_id, started_at) VALUES ('fixture-run', 'fixture-task', ?1, 1)",
                [id],
            ).unwrap();
        }
        let busy =
            super::super::handle_request(state.clone(), "session.list", json!({}), tx.clone())
                .await
                .unwrap();
        assert_eq!(busy["runningSessionIds"], json!([id]));
        assert_eq!(busy["sessions"][0]["scheduledRun"], true);
        for status in ["queued", "admitted"] {
            state
                .lock()
                .await
                .db
                .conn()
                .execute(
                    "UPDATE turns SET status=?1 WHERE id='fixture-turn'",
                    [status],
                )
                .unwrap();
            let pending =
                super::super::handle_request(state.clone(), "session.list", json!({}), tx.clone())
                    .await
                    .unwrap();
            assert_eq!(pending["runningSessionIds"], json!([id]), "{status}");
        }
        state
            .lock()
            .await
            .db
            .conn()
            .execute(
                "UPDATE turns SET status='completed' WHERE id='fixture-turn'",
                [],
            )
            .unwrap();
        state
            .lock()
            .await
            .db
            .conn()
            .execute(
                "INSERT INTO turn_queue(id, session_id, principal, input_hash, content,
             permission_mode, position, created_at)
             VALUES ('fixture-queue', ?1, 'fixture', 'fixture', 'queued input', 'inherit', 0, 1)",
                [id],
            )
            .unwrap();
        let queued =
            super::super::handle_request(state.clone(), "session.list", json!({}), tx.clone())
                .await
                .unwrap();
        assert_eq!(queued["runningSessionIds"], json!([id]));
        state
            .lock()
            .await
            .db
            .conn()
            .execute("DELETE FROM turn_queue WHERE id='fixture-queue'", [])
            .unwrap();
        let idle = super::super::handle_request(state, "session.list", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(idle["runningSessionIds"], json!([]));
        assert_eq!(idle["sessions"][0]["scheduledRun"], true);
    }
}
