use super::*;
use std::path::{Path, PathBuf};
use tokio::sync::{mpsc, Mutex};

struct Fixture {
    _data: tempfile::TempDir,
    project: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
    plugin: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let data = tempfile::tempdir().unwrap();
        // Windows' default temp directory is itself protected AppData.
        let project = tempfile::Builder::new()
            .prefix("plugin-agent-test-")
            .tempdir_in(std::env::current_dir().unwrap())
            .unwrap();
        std::fs::write(project.path().join("note.txt"), "one\ntwo\n").unwrap();
        std::fs::create_dir(project.path().join("nested")).unwrap();
        let mut state = AppState::open(data.path()).unwrap();
        state.handshook = true;
        state.workspace.set(project.path());
        state
            .db
            .ensure_project(project.path().to_str().unwrap(), false)
            .unwrap();
        let plugin = data.path().join("test-plugin");
        std::fs::create_dir_all(&plugin).unwrap();
        std::fs::write(plugin.join("main.js"), "export function onLoad() {}").unwrap();
        let permissions = vec![
            "agent.run".to_owned(),
            "agent.run.project".to_owned(),
            "agent.run.project.write".to_owned(),
        ];
        std::fs::write(plugin.join("manifest.json"), json!({
            "schemaVersion":1,"id":"demo.runner","name":"Runner","version":"1.0.0","main":"main.js","permissions":permissions
        }).to_string()).unwrap();
        state
            .plugins
            .load_dev_with_grants(plugin.to_str().unwrap(), Some(&permissions))
            .unwrap();
        Self {
            _data: data,
            project,
            state: Arc::new(Mutex::new(state)),
            plugin,
        }
    }
    fn request(&self, run: &str, tools: &[&str]) -> Value {
        json!({"pluginId":"demo.runner","runId":run,"root":self.project.path(),"readOnly":false,"tools":tools,"timeoutMs":10000})
    }
    async fn call(&self, method: &str, input: Value) -> Result<Value, JsonRpcError> {
        super::super::handle_request(
            self.state.clone(),
            method,
            input,
            mpsc::unbounded_channel().0,
        )
        .await
    }
    async fn begin(&self, run: &str, tools: &[&str]) -> String {
        self.call("pluginAgent.begin", self.request(run, tools))
            .await
            .unwrap()["leaseId"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    async fn execute(
        &self,
        lease: &str,
        call: &str,
        tool: &str,
        args: Value,
    ) -> Result<Value, JsonRpcError> {
        self.call(
            "pluginAgent.execute",
            json!({"leaseId":lease,"toolCallId":call,"toolName":tool,"args":args}),
        )
        .await
    }
    async fn check(&self, lease: &str) -> Result<Value, JsonRpcError> {
        self.call("pluginAgent.check", json!({"leaseId":lease}))
            .await
    }
}

#[tokio::test]
async fn lease_timeout_matches_public_run_budget() {
    let f = Fixture::new();
    let mut input = f.request("long-budget", &[]);
    input["timeoutMs"] = json!(300_000);
    let lease = f.call("pluginAgent.begin", input.clone()).await.unwrap();
    f.call("pluginAgent.end", json!({"leaseId":lease["leaseId"]}))
        .await
        .unwrap();
    for invalid in [0_u64, 300_001] {
        input["timeoutMs"] = json!(invalid);
        assert!(f.call("pluginAgent.begin", input.clone()).await.is_err());
    }
}

#[tokio::test]
async fn real_read_edit_read_is_ephemeral_and_run_local() {
    let f = Fixture::new();
    let lease = f.begin("edit", &["Read", "Edit", "Write"]).await;
    let read = f
        .execute(&lease, "read", "Read", json!({"path":"note.txt"}))
        .await
        .unwrap();
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["toolCallId"], "read");
    let edit = f
        .execute(
            &lease,
            "edit",
            "Edit",
            json!({"path":"note.txt","tag":read["content"]["tag"],"ops":"PUT 1.=1:\n+changed"}),
        )
        .await
        .unwrap();
    assert_eq!(edit["ok"], true, "{edit}");
    assert!(edit["content"]["review"].is_null());
    let reread = f
        .execute(&lease, "again", "Read", json!({"path":"note.txt"}))
        .await
        .unwrap();
    assert!(reread["content"]["content"]
        .as_str()
        .unwrap()
        .contains("changed"));
    assert_eq!(
        std::fs::read_to_string(f.project.path().join("note.txt")).unwrap(),
        "changed\ntwo\n"
    );
    let written = f
        .execute(
            &lease,
            "write",
            "Write",
            json!({"path":"new.txt","content":"fresh\n"}),
        )
        .await
        .unwrap();
    assert_eq!(written["ok"], true, "{written}");
    assert!(written["content"]["review"].is_null());
    assert!(crate::sessions::list_sessions(&f.state.lock().await.db)
        .unwrap()
        .is_empty());
    assert!(f
        .execute(&lease, "read", "Read", json!({"path":"note.txt"}))
        .await
        .is_err());
}

#[tokio::test]
async fn tool_and_grant_admission_is_default_deny() {
    let f = Fixture::new();
    for tool in ["Bash", "exec", "ViewImage", "mcp:test", "plugin:test"] {
        assert!(f
            .call("pluginAgent.begin", f.request(tool, &[tool]))
            .await
            .is_err());
    }
    let mut input = f.request("readonly", &["Write"]);
    input["readOnly"] = json!(true);
    assert!(f.call("pluginAgent.begin", input).await.is_err());
    let mut input = f.request("missing-root", &["Read"]);
    input.as_object_mut().unwrap().remove("root");
    assert!(f.call("pluginAgent.begin", input).await.is_err());
    let mut input = f.request("no-tools", &[]);
    input.as_object_mut().unwrap().remove("root");
    input.as_object_mut().unwrap().remove("tools");
    let empty = f.call("pluginAgent.begin", input).await.unwrap();
    assert_eq!(empty["tools"], json!([]));
    assert!(f
        .execute(
            empty["leaseId"].as_str().unwrap(),
            "escape",
            "Read",
            json!({"path":"note.txt"})
        )
        .await
        .is_err());
    let lease = f.begin("read-only", &["Read"]).await;
    for tool in ["Write", "Edit", "Bash", "exec", "Unknown"] {
        assert!(f
            .execute(
                &lease,
                tool,
                tool,
                json!({"path":"note.txt","content":"bad"})
            )
            .await
            .is_err());
    }
    f.state
        .lock()
        .await
        .plugins
        .revoke_permissions("demo.runner", vec!["agent.run.project.write".into()])
        .unwrap();
    assert!(f
        .call("pluginAgent.begin", f.request("write-denied", &["Write"]))
        .await
        .is_err());
    assert!(f
        .call("pluginAgent.begin", f.request("read-allowed", &["Read"]))
        .await
        .is_ok());
}

#[tokio::test]
async fn scope_roots_and_nested_protected_paths_are_enforced() {
    let f = Fixture::new();
    for scope in [
        json!([]),
        json!(["nested", "."]),
        json!(["note.txt"]),
        json!(["../"]),
    ] {
        let mut input = f.request("invalid-scope", &["Read"]);
        input["paths"] = scope;
        assert!(f.call("pluginAgent.begin", input).await.is_err());
    }
    let mut input = f.request("scoped", &["Read", "Write", "Edit", "Glob", "Grep"]);
    input["paths"] = json!(["nested"]);
    let lease = f.call("pluginAgent.begin", input).await.unwrap()["leaseId"]
        .as_str()
        .unwrap()
        .to_owned();
    for path in [
        "../note.txt".to_owned(),
        f.project
            .path()
            .join("note.txt")
            .to_string_lossy()
            .into_owned(),
        f._data
            .path()
            .join("outside.txt")
            .to_string_lossy()
            .into_owned(),
    ] {
        let result = f
            .execute(&lease, &path, "Write", json!({"path":path,"content":"bad"}))
            .await
            .unwrap();
        assert_eq!(result["ok"], false, "{result}");
    }
    for name in [
        ".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker", "AppData",
    ] {
        let directory = f.project.path().join("nested").join(name);
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("secret.txt"), "private needle\n").unwrap();
        let path = format!("{name}/secret.txt");
        let result = f
            .execute(&lease, &path, "Read", json!({"path":path}))
            .await
            .unwrap();
        assert_eq!(result["ok"], false, "{result}");
        let mut input = f.request(name, &["Read"]);
        input["paths"] = json!([format!("nested/{name}")]);
        assert!(f.call("pluginAgent.begin", input).await.is_err());
    }
    for name in [".env", "credentials.json", "private.pem"] {
        std::fs::write(
            f.project.path().join("nested").join(name),
            "private needle\n",
        )
        .unwrap();
    }
    std::fs::write(
        f.project.path().join("nested/visible.txt"),
        "public needle\n",
    )
    .unwrap();
    for (tool, args) in [
        ("Glob", json!({"pattern":"**/*","path":"."})),
        (
            "Grep",
            json!({"pattern":"needle","path":".","outputMode":"content"}),
        ),
    ] {
        let result = f.execute(&lease, tool, tool, args).await.unwrap();
        assert_eq!(result["ok"], true, "{result}");
        let text = result["content"].to_string();
        assert!(text.contains("visible.txt"), "{text}");
        assert!(
            !text.contains("private")
                && !text.contains("secret.txt")
                && !text.contains("credentials.json"),
            "{text}"
        );
    }
    let read = f
        .execute(&lease, "mv-read", "Read", json!({"path":"visible.txt"}))
        .await
        .unwrap();
    let result = f
        .execute(
            &lease,
            "mv",
            "Edit",
            json!({"path":"visible.txt","tag":read["content"]["tag"],"ops":"MV ../escaped.txt"}),
        )
        .await
        .unwrap();
    assert_eq!(result["ok"], false);
    assert!(!f.project.path().join("escaped.txt").exists());
}

#[tokio::test]
async fn live_revocation_end_expiry_and_workspace_switch_fail_closed() {
    let f = Fixture::new();
    let lease = f.begin("disabled", &["Read"]).await;
    f.state
        .lock()
        .await
        .plugins
        .set_enabled("demo.runner", false)
        .unwrap();
    assert!(f.check(&lease).await.is_err());
    f.state
        .lock()
        .await
        .plugins
        .set_enabled("demo.runner", true)
        .unwrap();
    assert!(f.check(&lease).await.is_err());
    let lease = f.begin("revoked", &["Read"]).await;
    f.state
        .lock()
        .await
        .plugins
        .revoke_permissions("demo.runner", vec!["agent.run.project".into()])
        .unwrap();
    assert!(f
        .execute(&lease, "revoked", "Read", json!({"path":"note.txt"}))
        .await
        .is_err());
    f.state
        .lock()
        .await
        .plugins
        .grant_permissions("demo.runner", vec!["agent.run.project".into()])
        .unwrap();
    let lease = f.begin("manifest", &["Read"]).await;
    let manifest = f.plugin.join("manifest.json");
    let original = std::fs::read(&manifest).unwrap();
    let mut changed: Value = serde_json::from_slice(&original).unwrap();
    changed["permissions"] = json!(["agent.run"]);
    std::fs::write(&manifest, changed.to_string()).unwrap();
    assert!(f.check(&lease).await.is_err());
    std::fs::write(&manifest, original).unwrap();
    let lease = f.begin("ended", &["Read"]).await;
    f.call("pluginAgent.end", json!({"leaseId":lease}))
        .await
        .unwrap();
    assert!(f.check(&lease).await.is_err());
    assert!(f
        .execute(&lease, "late", "Read", json!({"path":"note.txt"}))
        .await
        .is_err());
    let mut input = f.request("expired", &["Read"]);
    input["timeoutMs"] = json!(50);
    let lease = f.call("pluginAgent.begin", input).await.unwrap()["leaseId"]
        .as_str()
        .unwrap()
        .to_owned();
    let expires = f
        .state
        .lock()
        .await
        .plugin_agent
        .get(&lease)
        .unwrap()
        .expires;
    tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
    assert!(f.check(&lease).await.is_err());
    assert!(f.state.lock().await.plugin_agent.get(&lease).is_none());
    let lease = f.begin("switched", &["Read"]).await;
    f.state.lock().await.workspace.clear();
    assert!(f.check(&lease).await.is_err());
}

#[tokio::test]
async fn parallel_runs_do_not_share_read_edit_authority() {
    let f = Fixture::new();
    let a = f.begin("a", &["Read", "Edit"]).await;
    let b = f.begin("b", &["Read", "Edit"]).await;
    let (read_a, read_b) = tokio::join!(
        f.execute(&a, "read", "Read", json!({"path":"note.txt"})),
        f.execute(&b, "read", "Read", json!({"path":"missing.txt"}))
    );
    let read_a = read_a.unwrap();
    assert_eq!(read_a["ok"], true);
    assert_eq!(read_b.unwrap()["ok"], false);
    let edit = json!({"path":"note.txt","tag":read_a["content"]["tag"],"ops":"PUT 1.=1:\n+wrong"});
    let result = f.execute(&b, "unseen", "Edit", edit.clone()).await.unwrap();
    assert_eq!(result["ok"], false, "{result}");
    let result = f.execute(&a, "seen", "Edit", edit).await.unwrap();
    assert_eq!(result["ok"], true, "{result}");
    f.call("pluginAgent.end", json!({"leaseId":a}))
        .await
        .unwrap();
    assert_eq!(f.check(&b).await.unwrap()["ok"], true);
}

#[tokio::test]
async fn lease_capacity_is_bounded_and_explicit_grants_are_required() {
    let f = Fixture::new();
    let mut leases = Vec::new();
    for i in 0..4 {
        leases.push(f.begin(&format!("run-{i}"), &[]).await);
    }
    assert!(f
        .call("pluginAgent.begin", f.request("fifth", &[]))
        .await
        .is_err());
    f.call("pluginAgent.end", json!({"leaseId":leases[0]}))
        .await
        .unwrap();
    assert!(f
        .call("pluginAgent.begin", f.request("replacement", &[]))
        .await
        .is_ok());
    assert!(f
        .state
        .lock()
        .await
        .plugins
        .load_dev_with_grants(f.plugin.to_str().unwrap(), None)
        .is_err());
}

#[tokio::test]
async fn symlink_or_junction_is_not_a_root_or_walk_entry() {
    let f = Fixture::new();
    let target = f.project.path().join("target");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("private.txt"), "private needle\n").unwrap();
    let link = f.project.path().join("nested/link");
    make_link(&target, &link);
    let mut input = f.request("linked-root", &["Read"]);
    input["paths"] = json!(["nested/link"]);
    assert!(f.call("pluginAgent.begin", input).await.is_err());
    let lease = f.begin("linked", &["Read", "Glob", "Grep"]).await;
    let read = f
        .execute(
            &lease,
            "link-read",
            "Read",
            json!({"path":"nested/link/private.txt"}),
        )
        .await
        .unwrap();
    assert_eq!(read["ok"], false);
    for (tool, args) in [
        ("Glob", json!({"path":"nested","pattern":"**/*"})),
        ("Grep", json!({"path":"nested","pattern":"needle"})),
    ] {
        let result = f.execute(&lease, tool, tool, args).await.unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert!(
            !result["content"].to_string().contains("private.txt"),
            "{result}"
        );
    }
    #[cfg(windows)]
    std::fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    std::fs::remove_file(&link).unwrap();
    assert!(!link.try_exists().unwrap());
    assert!(target.join("private.txt").is_file());
}

#[cfg(windows)]
fn make_link(target: &Path, link: &Path) {
    let output = std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(link.to_string_lossy().replace('/', "\\"))
        .arg(target.to_string_lossy().replace('/', "\\"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
#[cfg(unix)]
fn make_link(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[tokio::test]
async fn captured_workspace_must_match_and_be_registered() {
    let f = Fixture::new();
    let mut input = f.request("mismatch", &["Read"]);
    input["root"] = json!(f.project.path().join("nested"));
    assert!(f.call("pluginAgent.begin", input).await.is_err());
    // Being current is not sufficient: only registered projects can grant authority.
    f.state
        .lock()
        .await
        .workspace
        .set(f.project.path().join("nested"));
    let mut input = f.request("unregistered", &["Read"]);
    input["root"] = json!(f.project.path().join("nested"));
    assert!(f.call("pluginAgent.begin", input).await.is_err());
    f.state.lock().await.workspace.set(f.project.path());
    let lease = f.begin("captured", &["Read", "Write"]).await;
    f.state
        .lock()
        .await
        .workspace
        .set(f.project.path().join("nested"));
    assert!(f
        .execute(
            &lease,
            "late",
            "Write",
            json!({"path":"retargeted.txt","content":"bad"})
        )
        .await
        .is_err());
    assert!(!f.project.path().join("nested/retargeted.txt").exists());
    f.state.lock().await.workspace.set(f.project.path());
    assert!(f.check(&lease).await.is_err());
}

#[test]
fn dropped_caller_keeps_worker_permit_until_cancelled_worker_exits() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        for stop in ["end", "revoke", "expire"] {
            let f = Fixture::new();
            let mut input = f.request("blocked-worker", &["Write"]);
            if stop == "expire" {
                input["timeoutMs"] = json!(1000);
            }
            let lease = f.call("pluginAgent.begin", input).await.unwrap()["leaseId"]
                .as_str()
                .unwrap()
                .to_owned();
            let (release, gate) = std::sync::mpsc::channel();
            let (started, ready) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = started.send(());
                gate.recv().unwrap();
            });
            ready.await.unwrap();
            let mut caller = Box::pin(f.execute(
                &lease,
                "blocked",
                "Write",
                json!({"path":"should-not-exist.txt","content":"bad"}),
            ));
            // Poll on this uncontended current-thread runtime until the native worker is queued.
            std::future::poll_fn(|cx| {
                assert!(std::future::Future::poll(caller.as_mut(), cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            assert_eq!(f.state.lock().await.tool_budget.snapshot().active, 1);
            drop(caller);
            assert_eq!(f.state.lock().await.tool_budget.snapshot().active, 1);
            match stop {
                "end" => {
                    f.call("pluginAgent.end", json!({"leaseId":lease}))
                        .await
                        .unwrap();
                }
                "revoke" => {
                    f.state
                        .lock()
                        .await
                        .plugins
                        .revoke_permissions("demo.runner", vec!["agent.run.project.write".into()])
                        .unwrap();
                }
                "expire" => {
                    let expires = f
                        .state
                        .lock()
                        .await
                        .plugin_agent
                        .get(&lease)
                        .unwrap()
                        .expires;
                    tokio::time::sleep_until(tokio::time::Instant::from_std(expires)).await;
                }
                _ => unreachable!(),
            }
            assert_eq!(f.state.lock().await.tool_budget.snapshot().active, 1);
            release.send(()).unwrap();
            blocker.await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    if f.state.lock().await.tool_budget.snapshot().active == 0 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(!f.project.path().join("should-not-exist.txt").exists());
            assert!(f.check(&lease).await.is_err());
        }
    });
}
