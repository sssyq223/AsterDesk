//! Host-owned background commands. No arbitrary PID operations or cross-session access.
use super::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

const MAX_RUNNING: usize = 16;
const MAX_SESSION_RUNNING: usize = 4;
const MAX_RECORDS: usize = 64;
const TAIL_BYTES: usize = 64 * 1024;
const LOG_BYTES: usize = 1024 * 1024;

#[derive(Clone, Default)]
pub struct ProcessRegistry(Arc<Mutex<Registry>>);

#[derive(Default)]
struct Registry {
    closed: bool,
    entries: HashMap<String, Entry>,
}

struct Entry {
    session: String,
    call: String,
    state: watch::Sender<Value>,
    stop: watch::Sender<bool>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    completion_pending: bool,
}

fn active(state: &Value) -> bool {
    matches!(
        state["status"].as_str(),
        Some("starting" | "running" | "stopping")
    )
}

fn error(code: &str, text: impl Into<String>) -> (String, String) {
    (code.into(), text.into())
}

impl ProcessRegistry {
    /// Host-lifetime outbox: retain terminal task records until the normal
    /// session queue has admitted the completion notice. Services never wake AI.
    pub fn pending_completions(&self) -> Vec<Value> {
        let registry = self.0.lock().unwrap();
        if registry.closed {
            return Vec::new();
        }
        let mut pending: Vec<Value> = registry.entries.values()
            .filter(|entry| entry.completion_pending)
            .map(|entry| json!({"sessionId": entry.session, "process": entry.state.borrow().clone()}))
            .collect();
        pending.sort_by_key(|entry| {
            entry["process"]["completedAt"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        });
        pending
    }

    pub fn acknowledge_completion(&self, session: &str, id: &str) -> bool {
        let mut registry = self.0.lock().unwrap();
        let Some(entry) = registry
            .entries
            .get_mut(id)
            .filter(|entry| entry.session == session)
        else {
            return false;
        };
        let pending = entry.completion_pending;
        entry.completion_pending = false;
        pending
    }

    pub fn shutdown(&self) {
        let mut registry = self.0.lock().unwrap();
        registry.closed = true;
        for entry in registry.entries.values() {
            entry.stop.send_replace(true);
        }
    }

    pub async fn execute(
        &self,
        session: &str,
        call: &str,
        workspace: Option<&Path>,
        scratch: Option<&Path>,
        args: &Value,
        options: Option<BashExecutionOptions>,
    ) -> ToolsExecuteResult {
        let started = Instant::now();
        let shell_id = options.as_ref().map(|o| o.command_shell_id.clone());
        let result = match args["action"].as_str() {
            Some("start") => {
                self.start(session, call, workspace, scratch, args, options)
                    .await
            }
            Some("list") => {
                let registry = self.0.lock().unwrap();
                let mut entries: Vec<Value> = registry
                    .entries
                    .values()
                    .filter(|e| e.session == session)
                    .map(|e| e.state.borrow().clone())
                    .collect();
                entries.sort_by_key(|e| e["startedAt"].as_str().unwrap_or_default().to_string());
                Ok(json!({"processes": entries, "lifetime": "host"}))
            }
            Some(action @ ("status" | "logs" | "stop")) => {
                self.inspect(session, args, action).await
            }
            _ => Err(error(
                "INVALID_ARGUMENT",
                "Process action must be start, status, logs, stop or list",
            )),
        };
        let (ok, content, code) = match result {
            Ok(value) => (true, value, None),
            Err((code, message)) => (false, json!({"error":message,"code":code}), Some(code)),
        };
        ToolsExecuteResult {
            tool_call_id: call.into(),
            ok,
            is_error: (!ok).then_some(true),
            content,
            duration_ms: started.elapsed().as_millis() as u64,
            denied: None,
            error_code: code,
            command_shell_id: shell_id,
        }
    }

    async fn inspect(
        &self,
        session: &str,
        args: &Value,
        action: &str,
    ) -> Result<Value, (String, String)> {
        let id = args["processId"]
            .as_str()
            .ok_or_else(|| error("INVALID_ARGUMENT", "processId required"))?;
        let mut status = {
            let registry = self.0.lock().unwrap();
            let entry = registry
                .entries
                .get(id)
                .filter(|e| e.session == session)
                .ok_or_else(|| {
                    error(
                        "PROCESS_NOT_FOUND",
                        "No managed process with this ID in this session",
                    )
                })?;
            if action == "logs" {
                let limit = match args.get("maxBytes") {
                    None => 16 * 1024,
                    Some(v) => v
                        .as_u64()
                        .filter(|v| (1..=TAIL_BYTES as u64).contains(v))
                        .ok_or_else(|| error("INVALID_ARGUMENT", "maxBytes must be 1..65536"))?
                        as usize,
                };
                let tail = |data: &[u8]| {
                    String::from_utf8_lossy(&data[data.len().saturating_sub(limit)..]).into_owned()
                };
                return Ok(
                    json!({"process":entry.state.borrow().clone(), "stdout":tail(&entry.stdout),
                    "stderr":tail(&entry.stderr), "tail":true, "maxBytesPerStream":limit}),
                );
            }
            if action == "stop" && active(&entry.state.borrow()) {
                entry.stop.send_replace(true);
                entry.state.send_modify(|state| {
                    // Settlement can race the request. Never resurrect a
                    // terminal process as permanently "stopping".
                    if active(state) {
                        state["status"] = json!("stopping");
                    }
                });
            }
            entry.state.subscribe()
        };
        if action == "stop" {
            // Bounded acknowledgement: never claim stopped until reaping completed.
            let _ = tokio::time::timeout(Duration::from_secs(3), async {
                while active(&status.borrow()) {
                    if status.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await;
        }
        let result = status.borrow().clone();
        Ok(result)
    }

    async fn start(
        &self,
        session: &str,
        call: &str,
        workspace: Option<&Path>,
        scratch: Option<&Path>,
        args: &Value,
        options: Option<BashExecutionOptions>,
    ) -> Result<Value, (String, String)> {
        let options =
            options.ok_or_else(|| error("INVALID_ARGUMENT", "Validated command shell required"))?;
        let purpose = match args.get("purpose") {
            None => "task",
            Some(value) if value == "task" => "task",
            Some(value) if value == "service" => "service",
            _ => {
                return Err(error(
                    "INVALID_ARGUMENT",
                    "Process purpose must be task or service",
                ))
            }
        };
        let command = args["command"]
            .as_str()
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                error(
                    "INVALID_ARGUMENT",
                    "Non-empty foreground command required for start",
                )
            })?;
        let root = require_workspace(workspace)?;
        let scratch = scratch
            .ok_or_else(|| error("INVALID_ARGUMENT", "Session scratch directory required"))?;
        let resolved = shell::resolve_shell(&options.command_shell_id)
            .map_err(|e| error("SHELL_NOT_FOUND", e))?;
        let invocation = shell::build_invocation_for_platform(
            shell::current_platform(),
            &options.command_shell_id,
            resolved.program,
            command,
        )
        .map_err(|e| error("INVALID_ARGUMENT", e))?;
        let id = uuid::Uuid::new_v4().to_string();
        let log_dir = scratch.join("processes").join(&id);
        let (stop_tx, stop_rx) = watch::channel(false);
        let initial = json!({"processId":id,"status":"starting","command":command,"purpose":purpose,
            "startedAt":chrono::Utc::now().to_rfc3339(),"lifetime":"host","readiness":"not_checked",
            "commandShellId":options.command_shell_id,"cwd":root,
            "stdoutPath":log_dir.join("stdout.log"),"stderrPath":log_dir.join("stderr.log"),
            "logMaxBytesPerStream":LOG_BYTES});
        let (status_tx, _) = watch::channel(initial);
        {
            let mut registry = self.0.lock().unwrap();
            if registry.closed {
                return Err(error("HOST_SHUTTING_DOWN", "Host is shutting down"));
            }
            if let Some(entry) = registry
                .entries
                .values()
                .find(|e| e.session == session && e.call == call)
            {
                return Ok(entry.state.borrow().clone());
            }
            let running = registry
                .entries
                .values()
                .filter(|e| active(&e.state.borrow()))
                .count();
            let session_running = registry
                .entries
                .values()
                .filter(|e| e.session == session && active(&e.state.borrow()))
                .count();
            if running >= MAX_RUNNING || session_running >= MAX_SESSION_RUNNING {
                return Err(error(
                    "PROCESS_LIMIT",
                    "Stop an existing process first (4 per session, 16 per host)",
                ));
            }
            if registry.entries.len() >= MAX_RECORDS {
                let oldest = registry
                    .entries
                    .iter()
                    .filter(|(_, e)| !active(&e.state.borrow()) && !e.completion_pending)
                    .min_by_key(|(_, e)| {
                        e.state.borrow()["startedAt"]
                            .as_str()
                            .unwrap_or_default()
                            .to_owned()
                    })
                    .map(|(id, _)| id.clone());
                if let Some(id) = oldest {
                    registry.entries.remove(&id);
                } else {
                    return Err(error(
                        "PROCESS_LIMIT",
                        "Process records are awaiting completion delivery",
                    ));
                }
            }
            registry.entries.insert(
                id.clone(),
                Entry {
                    session: session.into(),
                    call: call.into(),
                    state: status_tx.clone(),
                    stop: stop_tx,
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    completion_pending: false,
                },
            );
        }
        let started = async {
            tokio::fs::create_dir_all(&log_dir)
                .await
                .map_err(|e| error("TOOL_FAILED", e.to_string()))?;
            let out = tokio::fs::File::create(log_dir.join("stdout.log"))
                .await
                .map_err(|e| error("TOOL_FAILED", e.to_string()))?;
            let err = tokio::fs::File::create(log_dir.join("stderr.log"))
                .await
                .map_err(|e| error("TOOL_FAILED", e.to_string()))?;
            let cancelled = || {
                *stop_rx.borrow() || options.cancellation.as_ref().is_some_and(|rx| *rx.borrow())
            };
            if cancelled() {
                return Err(error("TOOL_ABORTED", "Process start cancelled"));
            }
            let mut runner = spawn_tool_runner(&ToolRunnerStartConfig {
                program: invocation.program,
                args: invocation.args,
                workspace: root.to_path_buf(),
                scratch_dir: Some(scratch.to_path_buf()),
                env_path: shell::user_login_path().map(str::to_string),
            })
            .await?;
            if cancelled() {
                kill_and_reap(
                    runner.pid,
                    &mut runner.ownership,
                    &mut runner.control,
                    &mut runner.wait_task,
                )
                .await
                .map_err(|e| error("TOOL_FAILED", e))?;
                return Err(error("TOOL_ABORTED", "Process start cancelled"));
            }
            status_tx.send_modify(|state| {
                state["pid"] = json!(runner.pid);
                state["status"] = json!("running");
            });
            let registry = self.clone();
            let task_id = id.clone();
            let state = status_tx.clone();
            tokio::spawn(async move {
                registry
                    .supervise(task_id, runner, stop_rx, state, out, err)
                    .await;
            });
            Ok(status_tx.borrow().clone())
        }
        .await;
        if let Err((code, message)) = &started {
            status_tx.send_modify(|state| {
                state["status"] = json!("failed");
                state["errorCode"] = json!(code);
                state["error"] = json!(message);
                state["completedAt"] = json!(chrono::Utc::now().to_rfc3339());
            });
        }
        started
    }

    async fn supervise(
        &self,
        id: String,
        mut runner: SpawnedToolRunner,
        mut stop: watch::Receiver<bool>,
        status: watch::Sender<Value>,
        stdout: tokio::fs::File,
        stderr: tokio::fs::File,
    ) {
        let (tx, mut rx) = mpsc::channel(OUTPUT_CHANNEL_CAPACITY);
        let out_reader = tokio::spawn(read_pipe(
            runner.stdout.take(),
            OutputStream::Stdout,
            tx.clone(),
        ));
        let err_reader = tokio::spawn(read_pipe(
            runner.stderr.take(),
            OutputStream::Stderr,
            tx.clone(),
        ));
        drop(tx);
        let mut logs = [BoundedLog::new(stdout), BoundedLog::new(stderr)];
        let mut output_closed = false;
        let mut stopped = false;
        let mut exit_code = None;
        let mut failure = None;
        loop {
            tokio::select! {
                biased;
                _ = async { if !*stop.borrow() { let _ = stop.changed().await; } } => {
                    stopped=true;
                    failure=kill_and_reap(runner.pid,&mut runner.ownership,&mut runner.control,&mut runner.wait_task).await.err();
                    break;
                }
                waited=&mut runner.wait_task => {
                    match waited {
                        Ok(Ok(exit)) => exit_code=exit.code(),
                        other => failure=Some(format!("Process wait failed: {other:?}")),
                    }
                    // A command must keep its service in the foreground. Its
                    // descendants cannot outlive the managed command owner.
                    if let Err(e)=terminate_runner_tree(runner.pid,&mut runner.ownership) { failure=Some(e); }
                    runner.control.take();
                    break;
                }
                chunk=rx.recv(), if !output_closed => match chunk {
                    Some(chunk) => self.capture(&id,chunk,&mut logs,&status).await,
                    None => output_closed=true,
                }
            }
        }
        let _ = tokio::time::timeout(PIPE_DRAIN_TIMEOUT, async {
            while let Some(chunk) = rx.recv().await {
                self.capture(&id, chunk, &mut logs, &status).await;
            }
        })
        .await;
        out_reader.abort();
        err_reader.abort();
        let _ = out_reader.await;
        let _ = err_reader.await;
        for log in &mut logs {
            let _ = log.file.flush().await;
        }
        // Publish terminal state and its outbox ownership atomically with
        // respect to admission/eviction, so a fast new start cannot evict it.
        let mut registry = self.0.lock().unwrap();
        status.send_modify(|s| {
            s["status"] = json!(if failure.is_some() {
                "failed"
            } else if stopped {
                "stopped"
            } else if exit_code == Some(0) {
                "exited"
            } else {
                "failed"
            });
            s["exitCode"] = json!(exit_code);
            s["completedAt"] = json!(chrono::Utc::now().to_rfc3339());
            if let Some(error) = failure {
                s["error"] = json!(error);
            }
        });
        if !registry.closed && !stopped {
            if let Some(entry) = registry.entries.get_mut(&id) {
                entry.completion_pending = status.borrow()["purpose"] == "task";
            }
        }
    }

    async fn capture(
        &self,
        id: &str,
        chunk: OutputChunk,
        logs: &mut [BoundedLog; 2],
        status: &watch::Sender<Value>,
    ) {
        let index = match chunk.stream {
            OutputStream::Stdout => 0,
            OutputStream::Stderr => 1,
        };
        {
            let mut registry = self.0.lock().unwrap();
            if let Some(entry) = registry.entries.get_mut(id) {
                let tail = if index == 0 {
                    &mut entry.stdout
                } else {
                    &mut entry.stderr
                };
                tail.extend_from_slice(&chunk.bytes);
                if tail.len() > TAIL_BYTES {
                    tail.drain(..tail.len() - TAIL_BYTES);
                }
            }
        }
        if let Err(error) = logs[index].write(&chunk.bytes).await {
            status.send_modify(|s| s["logError"] = json!(error.to_string()));
        }
    }
}

struct BoundedLog {
    file: tokio::fs::File,
    bytes: usize,
}
impl BoundedLog {
    fn new(file: tokio::fs::File) -> Self {
        Self { file, bytes: 0 }
    }
    async fn write(&mut self, chunk: &[u8]) -> io::Result<()> {
        let chunk = &chunk[chunk.len().saturating_sub(LOG_BYTES)..];
        if self.bytes + chunk.len() > LOG_BYTES {
            self.file.set_len(0).await?;
            self.file.seek(io::SeekFrom::Start(0)).await?;
            self.bytes = 0;
        }
        self.file.write_all(chunk).await?;
        self.bytes += chunk.len();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options() -> BashExecutionOptions {
        BashExecutionOptions::local(shell::default_shell_id().into(), None)
    }

    #[tokio::test]
    async fn process_completion_outbox_retains_tasks_until_owner_acknowledges() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ProcessRegistry::default();
        #[cfg(windows)]
        let command = "Write-Output DONE; exit 0";
        #[cfg(not(windows))]
        let command = "echo DONE; exit 0";
        for (key, purpose, exit) in [
            ("default", None, 0),
            ("task", Some("task"), 7),
            ("service", Some("service"), 0),
        ] {
            let mut args = json!({"action":"start","command":command.replace("exit 0", &format!("exit {exit}"))});
            if let Some(purpose) = purpose {
                args["purpose"] = json!(purpose);
            }
            let started = call(&registry, dir.path(), "owner", key, args.clone()).await;
            assert!(started.ok, "{started:?}");
            let id = started.content["processId"].as_str().unwrap();
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let done = {
                        let guard = registry.0.lock().unwrap();
                        let entry = &guard.entries[id];
                        !active(&entry.state.borrow())
                            && (purpose == Some("service") || entry.completion_pending)
                    };
                    if done {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            if purpose == Some("service") {
                assert!(registry.pending_completions().is_empty());
            } else {
                let pending = registry.pending_completions();
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0]["sessionId"], "owner");
                assert_eq!(pending[0]["process"]["exitCode"], exit);
                assert_eq!(pending[0]["process"]["purpose"], "task");
                assert_eq!(pending, registry.pending_completions());
                assert!(!registry.acknowledge_completion("other", id));
                let replay = call(&registry, dir.path(), "owner", key, args).await;
                assert_eq!(replay.content["processId"], id);
                assert_eq!(registry.pending_completions().len(), 1);
                assert!(registry.acknowledge_completion("owner", id));
                assert!(!registry.acknowledge_completion("owner", id));
                assert!(registry.pending_completions().is_empty());
            }
        }
        let bad = call(
            &registry,
            dir.path(),
            "owner",
            "invalid",
            json!({"action":"start","command":command,"purpose":"unknown"}),
        )
        .await;
        assert_eq!(bad.error_code.as_deref(), Some("INVALID_ARGUMENT"));
        registry.shutdown();
        assert!(registry.pending_completions().is_empty());
    }

    #[tokio::test]
    async fn process_outbox_prevents_eviction_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ProcessRegistry::default();
        {
            let mut guard = registry.0.lock().unwrap();
            for index in 0..MAX_RECORDS {
                let (state, _) = watch::channel(
                    json!({"status":"exited","purpose":"task","startedAt":index.to_string()}),
                );
                let (stop, _) = watch::channel(false);
                guard.entries.insert(
                    index.to_string(),
                    Entry {
                        session: "owner".into(),
                        call: format!("old-{index}"),
                        state,
                        stop,
                        stdout: Vec::new(),
                        stderr: Vec::new(),
                        completion_pending: true,
                    },
                );
            }
        }
        let args = json!({"action":"start","command":"echo DONE","purpose":"service"});
        let blocked = call(&registry, dir.path(), "owner", "new", args.clone()).await;
        assert_eq!(blocked.error_code.as_deref(), Some("PROCESS_LIMIT"));
        assert_eq!(registry.pending_completions().len(), MAX_RECORDS);
        assert!(registry.acknowledge_completion("owner", "0"));
        let admitted = call(&registry, dir.path(), "owner", "new", args).await;
        assert!(admitted.ok);
        assert_eq!(registry.0.lock().unwrap().entries.len(), MAX_RECORDS);
        assert_eq!(registry.pending_completions().len(), MAX_RECORDS - 1);
        registry.shutdown();
    }

    async fn call(
        registry: &ProcessRegistry,
        dir: &Path,
        session: &str,
        id: &str,
        args: Value,
    ) -> ToolsExecuteResult {
        registry
            .execute(
                session,
                id,
                Some(dir),
                Some(dir),
                &args,
                (args["action"] == "start").then(options),
            )
            .await
    }

    async fn wait_logs(registry: &ProcessRegistry, dir: &Path, id: &str, needle: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let logs = call(
                    registry,
                    dir,
                    "a",
                    "logs",
                    json!({"action":"logs","processId":id}),
                )
                .await;
                if logs.content["stdout"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(needle)
                {
                    return logs.content;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("process must emit its readiness marker")
    }

    #[tokio::test]
    async fn process_survives_call_and_cancellation_then_stops_owned_listener() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ProcessRegistry::default();
        #[cfg(windows)]
        let command = "$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0); $l.Start(); Write-Output ('PORT='+$l.LocalEndpoint.Port); Start-Sleep -Seconds 60";
        #[cfg(not(windows))]
        let command = "python3 -u -c 'import socket,time; s=socket.socket(); s.bind((\"127.0.0.1\",0)); s.listen(); print(\"PORT=\"+str(s.getsockname()[1])); time.sleep(60)'";
        let (cancel, rx) = watch::channel(false);
        let mut opts = options();
        opts.cancellation = Some(rx);
        let started = registry
            .execute(
                "a",
                "launch",
                Some(dir.path()),
                Some(dir.path()),
                &json!({"action":"start","command":command}),
                Some(opts),
            )
            .await;
        assert!(started.ok, "{:?}", started);
        let id = started.content["processId"].as_str().unwrap();
        assert_eq!(started.content["readiness"], "not_checked");
        // A later turn cancellation must not affect an accepted background process.
        cancel.send_replace(true);
        let logs = wait_logs(&registry, dir.path(), id, "PORT=").await;
        let text = logs["stdout"].as_str().unwrap();
        let port: u16 = text.split("PORT=").nth(1).unwrap().trim().parse().unwrap();
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok());
        let denied = call(
            &registry,
            dir.path(),
            "b",
            "foreign",
            json!({"action":"stop","processId":id}),
        )
        .await;
        assert_eq!(denied.error_code.as_deref(), Some("PROCESS_NOT_FOUND"));
        let repeated = call(
            &registry,
            dir.path(),
            "a",
            "launch",
            json!({"action":"start","command":command}),
        )
        .await;
        assert_eq!(repeated.content["processId"], id);
        let stopped = call(
            &registry,
            dir.path(),
            "a",
            "stop",
            json!({"action":"stop","processId":id}),
        )
        .await;
        assert_eq!(stopped.content["status"], "stopped");
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err());
        let again = call(
            &registry,
            dir.path(),
            "a",
            "stop-again",
            json!({"action":"stop","processId":id}),
        )
        .await;
        assert_eq!(again.content["status"], "stopped");
        registry.shutdown();
    }

    #[tokio::test]
    async fn process_shutdown_and_pre_cancel_prevent_or_stop_launches() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ProcessRegistry::default();
        #[cfg(windows)]
        let command = "Write-Output READY; Start-Sleep -Seconds 60";
        #[cfg(not(windows))]
        let command = "echo READY; sleep 60";
        let (cancel, rx) = watch::channel(true);
        let mut opts = options();
        opts.cancellation = Some(rx);
        let cancelled = registry
            .execute(
                "a",
                "cancelled",
                Some(dir.path()),
                Some(dir.path()),
                &json!({"action":"start","command":command}),
                Some(opts),
            )
            .await;
        assert_eq!(cancelled.error_code.as_deref(), Some("TOOL_ABORTED"));
        drop(cancel);
        let started = call(
            &registry,
            dir.path(),
            "a",
            "start",
            json!({"action":"start","command":command}),
        )
        .await;
        assert!(started.ok);
        let id = started.content["processId"].as_str().unwrap();
        wait_logs(&registry, dir.path(), id, "READY").await;
        registry.shutdown();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let state = call(
                    &registry,
                    dir.path(),
                    "a",
                    "status",
                    json!({"action":"status","processId":id}),
                )
                .await;
                if state.content["status"] == "stopped" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        let after = call(
            &registry,
            dir.path(),
            "a",
            "after",
            json!({"action":"start","command":command}),
        )
        .await;
        assert_eq!(after.error_code.as_deref(), Some("HOST_SHUTTING_DOWN"));
    }

    #[tokio::test]
    async fn process_logs_wrap_and_retain_bounded_tail() {
        let dir = tempfile::tempdir().unwrap();
        let registry = ProcessRegistry::default();
        let (status, _) = watch::channel(json!({}));
        let (stop, _) = watch::channel(false);
        registry.0.lock().unwrap().entries.insert(
            "test".into(),
            Entry {
                session: "a".into(),
                call: "x".into(),
                state: status.clone(),
                stop,
                stdout: Vec::new(),
                stderr: Vec::new(),
                completion_pending: false,
            },
        );
        let mut logs = [
            BoundedLog::new(
                tokio::fs::File::create(dir.path().join("out"))
                    .await
                    .unwrap(),
            ),
            BoundedLog::new(
                tokio::fs::File::create(dir.path().join("err"))
                    .await
                    .unwrap(),
            ),
        ];
        for _ in 0..40 {
            registry
                .capture(
                    "test",
                    OutputChunk {
                        stream: OutputStream::Stdout,
                        bytes: vec![b'x'; 32768],
                    },
                    &mut logs,
                    &status,
                )
                .await;
        }
        registry
            .capture(
                "test",
                OutputChunk {
                    stream: OutputStream::Stdout,
                    bytes: b"LATEST".to_vec(),
                },
                &mut logs,
                &status,
            )
            .await;
        logs[0].file.flush().await.unwrap();
        assert!(
            tokio::fs::metadata(dir.path().join("out"))
                .await
                .unwrap()
                .len()
                <= LOG_BYTES as u64
        );
        let response = call(
            &registry,
            dir.path(),
            "a",
            "logs",
            json!({"action":"logs","processId":"test","maxBytes":6}),
        )
        .await;
        assert_eq!(response.content["stdout"], "LATEST");
        assert_eq!(
            registry.0.lock().unwrap().entries["test"].stdout.len(),
            TAIL_BYTES
        );
    }
}
