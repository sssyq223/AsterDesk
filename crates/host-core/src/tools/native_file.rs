//! File walks and system rg can run for minutes. Never run them on an RPC worker.
use super::{hashline, tool_edit, tool_glob, tool_grep, tool_read, tool_write, HashlineContext};
use crate::review;
use crate::{exec_reads::ExecReadScope, tool_budget::ToolPermit};
use serde_json::Value;
use std::{path::Path, sync::Arc};
use tokio::sync::watch;

pub fn is_native_file(name: &str) -> bool {
    matches!(name, "Read" | "Glob" | "Grep" | "Write" | "Edit")
}

pub struct FileControl {
    pub(crate) capture: Option<crate::session_artifacts::Capture>,
    pub data_dir: std::path::PathBuf,
    pub tool_call_id: String,
    pub cancellation: Option<watch::Receiver<bool>>,
    pub scope: Option<ExecReadScope>,
    pub(crate) plugin_policy: Option<crate::plugin_agent::files::Policy>,
    pub(crate) _plugin_run: Option<tokio::sync::OwnedMutexGuard<()>>,
    // Dropping the caller does not stop a blocking job. Keep it charged until it exits.
    pub _permit: Arc<ToolPermit>,
}

impl FileControl {
    fn cancelled(&self) -> bool {
        self.cancellation.as_ref().is_some_and(|rx| *rx.borrow())
            || self.scope.as_ref().is_some_and(|scope| !scope.active())
            || self
                .plugin_policy
                .as_ref()
                .is_some_and(|policy| policy.cancelled())
    }
}

pub(super) fn check_cancelled(cancelled: &dyn Fn() -> bool) -> Result<(), (String, String)> {
    if cancelled() {
        return Err(("TOOL_ABORTED".into(), "native file cancelled".into()));
    }
    Ok(())
}

pub(super) async fn execute(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    name: &str,
    args: &Value,
    external: bool,
    hashline: Option<HashlineContext<'_>>,
    control: Option<FileControl>,
) -> Result<Value, hashline::ToolError> {
    let workspace = workspace.map(Path::to_path_buf);
    let scratch = scratch.map(Path::to_path_buf);
    let name = name.to_owned();
    let args = args.clone();
    let context = hashline.map(|ctx| (ctx.session_id.to_owned(), ctx.store.clone()));
    // Only tests override rg on the invoking thread. Production discovery runs off-thread.
    #[cfg(test)]
    let test_rg = super::grep_rg::resolve_rg();
    tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        let _rg = test_rg.map(super::grep_rg::install_test_rg);
        let _policy = crate::plugin_agent::files::install(
            control
                .as_ref()
                .and_then(|control| control.plugin_policy.clone()),
        );
        let workspace = workspace.as_deref();
        let scratch = scratch.as_deref();
        let hashline = context
            .as_ref()
            .map(|(session_id, store)| HashlineContext { session_id, store });
        let cancelled = || control.as_ref().is_some_and(FileControl::cancelled);
        check_cancelled(&cancelled)?;
        if matches!(name.as_str(), "Write" | "Edit") {
            if let Some(dir) = scratch {
                let _ = std::fs::create_dir_all(dir);
            }
            let pending = match (&control, &hashline) {
                (Some(control), Some(ctx)) if control.plugin_policy.is_none() => {
                    review::prepare_change(
                        &control.data_dir,
                        ctx.session_id,
                        &control.tool_call_id,
                        workspace,
                        scratch,
                        &name,
                        &args,
                    )
                    .unwrap_or_else(|error| {
                        tracing::warn!(%error, "review snapshot preparation failed");
                        None
                    })
                }
                _ => None,
            };
            // Do not overwrite a committed mutation with a late cancellation.
            let mut result: Result<Value, hashline::ToolError> = if cancelled() {
                Err(hashline::ToolError::new(
                    "TOOL_ABORTED",
                    "native file operation cancelled",
                ))
            } else if name == "Write" {
                tool_write(workspace, scratch, &args, external, hashline.as_ref())
                    .map_err(Into::into)
            } else {
                tool_edit(workspace, scratch, &args, external, hashline.as_ref())
            };
            if let Some(pending) = pending {
                if let Ok(Value::Object(content)) = &mut result {
                    match review::finalize_with_artifact(&pending).and_then(
                        |(change, postimage)| {
                            if let (Some(capture), Some((path, digest))) = (
                                control.as_ref().and_then(|ctrl| ctrl.capture.as_ref()),
                                postimage,
                            ) {
                                if capture.native(&path, &digest).is_err() {
                                    tracing::warn!("native session artifact unavailable");
                                }
                            }
                            Ok(serde_json::to_value(change)?)
                        },
                    ) {
                        Ok(change) => {
                            content.insert("review".into(), change);
                        }
                        Err(error) => {
                            tracing::warn!(%error, "review snapshot finalization failed");
                            review::discard_change(pending);
                        }
                    }
                } else {
                    review::discard_change(pending);
                }
            }
            return result;
        }
        if name == "Read" && args["present"] == true {
            let unavailable =
                || hashline::ToolError::new("ARTIFACT_UNAVAILABLE", "Cannot present this file");
            let capture = control
                .as_ref()
                .and_then(|ctrl| ctrl.capture.as_ref())
                .ok_or_else(unavailable)?;
            let input = args["path"].as_str().ok_or_else(unavailable)?;
            let (path, _) = crate::workspace::resolve_tool_path_with_external(
                workspace.ok_or_else(unavailable)?,
                scratch,
                input,
                external,
            )
            .map_err(|_| unavailable())?;
            check_cancelled(&cancelled)?;
            capture.declare(&path).map_err(|_| unavailable())?;
            return Ok(serde_json::json!({"presented":true,"path":input}));
        }
        let result = match name.as_str() {
            "Read" => tool_read(workspace, scratch, &args, external, hashline.as_ref()),
            "Glob" => tool_glob(workspace, scratch, &args, external, &cancelled),
            "Grep" => tool_grep(
                workspace,
                scratch,
                &args,
                external,
                hashline.as_ref(),
                &cancelled,
            ),
            _ => unreachable!("only native files enter this worker"),
        };
        check_cancelled(&cancelled)?;
        result.map_err(Into::into)
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "native file worker failed");
        hashline::ToolError::new("TOOL_FAILED", "native file worker failed")
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn cancelled_walk_stops_even_without_any_matches() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..8 {
            std::fs::write(dir.path().join(format!("{i}.txt")), "inside").unwrap();
        }
        let visited = Cell::new(0);
        let error = tool_glob(
            Some(dir.path()),
            None,
            &serde_json::json!({"pattern":"**/*.rs"}),
            false,
            &|| {
                visited.set(visited.get() + 1);
                visited.get() >= 3
            },
        )
        .unwrap_err();
        assert_eq!(error.0, "TOOL_ABORTED");
    }
}
