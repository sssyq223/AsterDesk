//! Exercise the production hidden runner, not the unit-test direct-shell path.
#![cfg(windows)]
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout, Command};

struct Rpc {
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    next: u64,
}
impl Rpc {
    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = self.next;
        let line = format!(
            "{}\n",
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
        );
        self.input.write_all(line.as_bytes()).await.unwrap();
        self.input.flush().await.unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let line = self
                    .output
                    .next_line()
                    .await
                    .unwrap()
                    .expect("host response");
                let value: Value = serde_json::from_str(&line).unwrap();
                if value["id"] == id {
                    assert!(value.get("error").is_none(), "{value}");
                    return value["result"].clone();
                }
            }
        })
        .await
        .unwrap()
    }
    async fn process(&mut self, session: &str, call: &str, args: Value) -> Value {
        self.call(
            "tools.execute",
            json!({"sessionId":session,"toolCallId":call,"toolName":"Process",
            "mode":"agent","args":args,"expectedCommandShellId":"windows-powershell",
            "expectedCommandShellDialect":"powershell"}),
        )
        .await
    }
    async fn start_listener(&mut self, session: &str, call: &str) -> (String, u16) {
        let result = self.process(session,call,json!({"action":"start","command":
            "$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0); $l.Start(); Write-Output ('PORT='+$l.LocalEndpoint.Port); Start-Sleep -Seconds 60"})).await;
        assert_eq!(result["ok"], true, "{result}");
        let id = result["content"]["processId"].as_str().unwrap().to_string();
        assert_eq!(result["content"]["readiness"], "not_checked");
        let port = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let logs = self
                    .process(session, "logs", json!({"action":"logs","processId":id}))
                    .await;
                if let Some(port) = logs["content"]["stdout"]
                    .as_str()
                    .and_then(|s| s.split("PORT=").nth(1))
                {
                    return port.trim().parse::<u16>().unwrap();
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok());
        (id, port)
    }
}

#[tokio::test]
async fn process_host_listener_survives_rpc_completion_and_dies_on_explicit_stop_or_host_exit() {
    let dir = tempfile::tempdir().unwrap();
    let mut host = Command::new(env!("CARGO_BIN_EXE_asterdesk-host-core"))
        .env("ASTERDESK_DATA_DIR", dir.path())
        .creation_flags(0x0800_0000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut rpc = Rpc {
        input: host.stdin.take().unwrap(),
        output: BufReader::new(host.stdout.take().unwrap()).lines(),
        next: 0,
    };
    rpc.call("app.handshake", json!({"protocolVersion":11}))
        .await;
    let session = rpc
        .call(
            "session.create",
            json!({"title":"Isolated Process smoke","mode":"agent","projectPath":dir.path()}),
        )
        .await;
    let session = session["session"]["id"].as_str().unwrap();
    rpc.call(
        "session.configure",
        json!({"id":session,"mode":"agent","permissionMode":"auto"}),
    )
    .await;
    // Real hidden runner -> terminal outbox -> scoped acknowledgement. Neither
    // app profile nor a running user's host is touched by this isolated test.
    for (purpose, exit) in [("task", 0), ("task", 9), ("service", 0)] {
        let started = rpc.process(session, &format!("finite-{purpose}-{exit}"),
            json!({"action":"start","purpose":purpose,"command":format!("Write-Output DONE; exit {exit}")})).await;
        assert_eq!(started["ok"], true, "{started}");
        let id = started["content"]["processId"].clone();
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let status = rpc
                    .process(
                        session,
                        "inspect-finite",
                        json!({"action":"status","processId":id}),
                    )
                    .await;
                if ["exited", "failed"]
                    .contains(&status["content"]["status"].as_str().unwrap_or_default())
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .unwrap();
        let pending = rpc.call("process.pendingCompletions", json!({})).await;
        if purpose == "service" {
            assert_eq!(pending["completions"], json!([]));
        } else {
            assert_eq!(pending["completions"].as_array().unwrap().len(), 1);
            assert_eq!(pending["completions"][0]["sessionId"], session);
            assert_eq!(pending["completions"][0]["process"]["exitCode"], exit);
            let wrong = rpc
                .call(
                    "process.ackCompletion",
                    json!({"sessionId":"other","processId":id}),
                )
                .await;
            assert_eq!(wrong["acknowledged"], false);
            assert_eq!(
                pending,
                rpc.call("process.pendingCompletions", json!({})).await
            );
            let ack = rpc
                .call(
                    "process.ackCompletion",
                    json!({"sessionId":session,"processId":id}),
                )
                .await;
            assert_eq!(ack["acknowledged"], true);
            assert_eq!(
                rpc.call("process.pendingCompletions", json!({})).await["completions"],
                json!([])
            );
        }
    }
    let (id, port) = rpc.start_listener(session, "start-1").await;
    rpc.call(
        "tools.abort",
        json!({"sessionId":session,"toolCallId":"start-1"}),
    )
    .await;
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_ok());
    let stopped = rpc
        .process(session, "stop", json!({"action":"stop","processId":id}))
        .await;
    assert_eq!(stopped["content"]["status"], "stopped");
    assert_eq!(
        rpc.call("process.pendingCompletions", json!({})).await["completions"],
        json!([])
    );
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_err());
    let (_, port) = rpc.start_listener(session, "start-2").await;
    drop(rpc); // EOF is normal host shutdown, with no explicit Process.stop.
    tokio::time::timeout(Duration::from_secs(10), host.wait())
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("host exit must release its listener descendants");
}
