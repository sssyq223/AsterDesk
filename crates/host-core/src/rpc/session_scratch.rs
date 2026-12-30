use super::{rpc_err, AppState, JsonRpcError};
use crate::{scratch, sessions};
use serde_json::{json, Value};

pub(super) fn ensure(state: &AppState, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| id.len() <= 128)
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let path = scratch::session_dir(&state.data_dir, session_id)
        .ok_or_else(|| rpc_err(1002, "invalid session id", "INVALID_PARAMS"))?;
    let project = match params.get("projectPath") {
        Some(Value::Null) => None,
        Some(Value::String(path)) if !path.is_empty() => Some(path.as_str()),
        _ => return Err(rpc_err(1002, "projectPath required", "INVALID_PARAMS")),
    };
    let Some(session) = sessions::get_session_summary(&state.db, session_id)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
    else {
        return Ok(json!({"path": null}));
    };
    if session.project_path.as_deref() != project
        || project.is_some_and(|path| path.starts_with("remote-project:"))
        || !scratch::ensure_directory(&path)
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
    {
        return Ok(json!({"path": null}));
    }
    Ok(json!({"path": path.to_string_lossy()}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::handle_request;
    use std::{fs, path::PathBuf, sync::Arc};
    use tokio::sync::{mpsc, Mutex};

    type State = Arc<Mutex<AppState>>;

    async fn rpc(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
        handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
    }

    fn fixture() -> (tempfile::TempDir, State) {
        let dir = tempfile::tempdir_in(
            std::env::var_os("PI_SCRATCH_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir),
        )
        .unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        (dir, Arc::new(Mutex::new(app)))
    }

    #[tokio::test]
    async fn scratch_creation_requires_live_session_and_exact_project() {
        let (dir, state) = fixture();
        let project = dir.path().join("project");
        fs::create_dir(&project).unwrap();
        let created = rpc(&state, "session.create", json!({"projectPath": project}))
            .await
            .unwrap();
        let id = &created["session"]["id"];
        let path = scratch::session_dir(dir.path(), id.as_str().unwrap()).unwrap();
        let input = json!({"sessionId": id, "projectPath": created["session"]["projectPath"]});
        let method = "session.ensureScratchDirectory";
        assert_eq!(
            rpc(&state, "session.getScratchPath", json!({"sessionId":id}))
                .await
                .unwrap()["path"],
            json!(path)
        );
        assert!(!path.exists());
        for project in [Value::Null, json!(dir.path().join("wrong"))] {
            assert!(rpc(
                &state,
                method,
                json!({"sessionId":id,"projectPath":project})
            )
            .await
            .unwrap()["path"]
                .is_null());
            assert!(!path.exists());
        }
        assert_eq!(
            rpc(&state, method, input.clone()).await.unwrap()["path"],
            json!(path)
        );
        fs::write(path.join("keep"), "owned").unwrap();
        assert_eq!(
            rpc(&state, method, input.clone()).await.unwrap()["path"],
            json!(path)
        );
        assert_eq!(fs::read_to_string(path.join("keep")).unwrap(), "owned");
        rpc(&state, "session.delete", json!({"id":id}))
            .await
            .unwrap();
        assert!(!path.exists());
        assert!(rpc(&state, method, input).await.unwrap()["path"].is_null());
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn scratch_temporary_sessions_require_explicit_null_and_safe_ids() {
        let (dir, state) = fixture();
        let created = rpc(&state, "session.create", json!({})).await.unwrap();
        let id = &created["session"]["id"];
        let method = "session.ensureScratchDirectory";
        for input in [
            json!({}),
            json!({"sessionId":id}),
            json!({"sessionId":id,"projectPath":false}),
            json!({"sessionId":id,"projectPath":""}),
        ] {
            assert_eq!(rpc(&state, method, input).await.unwrap_err().code, 1002);
        }
        for id in [
            "",
            "../escape",
            "a/b",
            "a\\b",
            "NUL",
            "COM1",
            &"a".repeat(129),
        ] {
            assert_eq!(
                rpc(&state, method, json!({"sessionId":id,"projectPath":null}))
                    .await
                    .unwrap_err()
                    .code,
                1002
            );
        }
        assert!(rpc(
            &state,
            method,
            json!({"sessionId":"missing","projectPath":null})
        )
        .await
        .unwrap()["path"]
            .is_null());
        let result = rpc(&state, method, json!({"sessionId":id,"projectPath":null}))
            .await
            .unwrap();
        let path = PathBuf::from(result["path"].as_str().unwrap());
        assert_eq!(path, dir.path().join("scratch").join(id.as_str().unwrap()));
        assert!(path.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
    }

    #[tokio::test]
    async fn scratch_remote_projects_are_rejected_by_host() {
        let (dir, state) = fixture();
        let created = rpc(&state, "session.create", json!({"projectPath": dir.path()}))
            .await
            .unwrap();
        let id = created["session"]["id"].as_str().unwrap();
        let project = "remote-project:fixture/root";
        state
            .lock()
            .await
            .db
            .conn()
            .execute(
                "UPDATE projects SET path = ?1 WHERE id = (SELECT project_id FROM sessions WHERE id = ?2)",
                rusqlite::params![project, id],
            )
            .unwrap();
        assert!(rpc(
            &state,
            "session.ensureScratchDirectory",
            json!({"sessionId":id,"projectPath":project})
        )
        .await
        .unwrap()["path"]
            .is_null());
        assert!(!scratch::session_dir(dir.path(), id).unwrap().exists());
    }

    #[tokio::test]
    async fn scratch_parent_child_links_and_files_are_rejected_without_writes() {
        for parent in [true, false] {
            for link in [true, false] {
                let (dir, state) = fixture();
                let created = rpc(&state, "session.create", json!({})).await.unwrap();
                let id = created["session"]["id"].as_str().unwrap();
                let base = dir.path().join("scratch");
                if !base.exists() {
                    fs::create_dir(&base).unwrap();
                }
                let path = base.join(id);
                let outside = dir.path().join("outside");
                fs::create_dir(&outside).unwrap();
                let target = if parent { &base } else { &path };
                if parent {
                    fs::remove_dir(&base).unwrap();
                }
                if link {
                    #[cfg(windows)]
                    {
                        let status = std::process::Command::new("cmd.exe")
                            .args(["/d", "/c", "mklink", "/J"])
                            .arg(target)
                            .arg(&outside)
                            .output()
                            .unwrap();
                        assert!(status.status.success(), "junction fixture creation failed");
                    }
                    #[cfg(unix)]
                    std::os::unix::fs::symlink(&outside, target).unwrap();
                } else {
                    fs::write(target, "not a directory").unwrap();
                }
                assert!(rpc(
                    &state,
                    "session.ensureScratchDirectory",
                    json!({"sessionId":id,"projectPath":null})
                )
                .await
                .unwrap()["path"]
                    .is_null());
                assert!(!outside.join(id).exists());
            }
        }
    }
}
