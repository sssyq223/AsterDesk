mod activation;
mod agent_capabilities;
mod artifacts;
mod assistant_history;
mod assistant_identity;
mod audit;
mod db;
mod exec_reads;
mod keyboard;
mod mcp_servers;
mod network_proxy;
mod notifications;
mod permissions;
mod plans;
mod plugin_agent;
mod plugin_sessions;
mod plugin_usage;
mod plugins;
mod providers;
mod review;
mod rpc;
mod scheduled;
mod scratch;
mod secrets;
mod session_artifacts;
mod session_collaboration;
mod session_experts;
mod session_search;
mod sessions;
mod state;
mod tool_budget;
mod tools;
mod transcripts;
mod turn_queue;
mod user_skills;
mod user_subagents;
#[cfg(windows)]
mod windows_relative;
mod workspace;

use std::sync::Arc;
use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;

use crate::state::AppState;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if std::env::args().any(|arg| arg == tools::INTERNAL_TOOL_RUNNER_FLAG) {
        let exit_code = match tools::run_internal_tool_runner().await {
            Ok(exit_code) => exit_code,
            Err(error) => {
                eprintln!("internal tool runner failed: {error:#}");
                1
            }
        };
        std::process::exit(exit_code);
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let data_dir = std::env::var("ASTERDESK_DATA_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            dirs::home_dir()
                .unwrap_or_else(|| std::path::PathBuf::from("."))
                .join(".asterdesk")
        });

    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(data_dir.join("logs"))?;
    std::fs::create_dir_all(data_dir.join("plugins/installed"))?;
    std::fs::create_dir_all(data_dir.join("plugins/data"))?;
    std::fs::create_dir_all(data_dir.join("plugins/market"))?;
    std::fs::create_dir_all(data_dir.join("plugins/cache/download"))?;
    std::fs::create_dir_all(data_dir.join("cache"))?;
    std::fs::create_dir_all(data_dir.join("scratch"))?;

    let state = Arc::new(Mutex::new(AppState::open(&data_dir)?));
    tracing::info!(path = %data_dir.display(), "host-core starting");
    {
        // Sweep orphaned/stale session scratch dirs left behind by crashes or
        // deletions that bypassed session.delete (D114).
        let st = state.lock().await;
        // Only sweep with a real session list: an empty fallback on a db
        // error would wipe scratch dirs of sessions that still exist.
        match sessions::repair_missing_transcripts(&st.db) {
            Ok(count) if count > 0 => {
                tracing::warn!(
                    count,
                    "repaired missing session transcripts from SQLite index"
                );
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(%error, "could not repair missing session transcripts");
            }
        }
        if let Ok(live) = st.db.live_session_ids() {
            scratch::sweep(&st.scratch_cleanup, &live);
            review::sweep(&data_dir, &live);
            session_artifacts::sweep(&st);
        }
    }
    let result = rpc::serve(state.clone()).await;
    // Stop between entries, retaining the backlog on disk. Joining happens
    // outside AppState: the worker never owns or acquires the shared lock.
    let worker = state.lock().await.scratch_cleanup.stop();
    if let Some(worker) = worker {
        match tokio::task::spawn_blocking(move || worker.join()).await {
            Ok(Ok(())) => {}
            _ => tracing::warn!("scratch cleanup worker shutdown failed"),
        }
    }
    result
}
