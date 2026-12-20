#[cfg(test)]
mod process_tests;
use std::io::{self, BufRead, BufReader as StdBufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Mutex};

mod admission;
#[cfg(test)]
mod admission_tests;
#[cfg(test)]
mod exec_read_tests;
mod exec_reads;
mod project_remove;
#[cfg(test)]
mod project_remove_tests;
mod session_links;
mod sidebar_preferences;
#[cfg(test)]
mod view_image_tests;

use crate::agent_capabilities::CapabilityLevel;
use crate::artifacts;
use crate::audit;
use crate::notifications;
use crate::permissions::{PermissionDecision, PermissionEvaluationParams, PermissionManager};
use crate::plans;
use crate::plugin_sessions;
use crate::plugin_usage;
use crate::providers::{self, DiscoveredModelInput, ProviderCreateInput, ProviderUpdateInput};
use crate::review;
use crate::scheduled;
use crate::scratch;
use crate::sessions::{self, UiMessage};
use crate::state::{AppState, HOST_VERSION, PROTOCOL_VERSION};
use crate::tools::{self, ToolsExecuteParams};
use crate::transcripts::CompactionRecord;
use crate::turn_queue;
use crate::workspace;

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcNotification {
    jsonrpc: &'static str,
    method: String,
    params: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheModelsParams {
    provider_id: String,
    models: Vec<DiscoveredModelInput>,
}

#[derive(Debug)]
enum StdinEvent {
    Line(String),
    Oversize { id: Value },
    Error(String),
}

/// Best-effort JSON-RPC id from a possibly truncated NDJSON prefix.
///
/// Electron matches host replies by id. A `LIMIT_EXCEEDED` reply with a null
/// id is treated as a notification and the caller waits out the 130 s deadline.
fn peek_jsonrpc_id(prefix: &str) -> Value {
    let window = prefix.get(..prefix.len().min(2048)).unwrap_or(prefix);
    if let Ok(value) = serde_json::from_str::<Value>(window) {
        return value.get("id").cloned().unwrap_or(Value::Null);
    }
    let bytes = window.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if &bytes[i..i + 4] != b"\"id\"" {
            i += 1;
            continue;
        }
        let mut j = i + 4;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() || bytes[j] != b':' {
            i += 1;
            continue;
        }
        j += 1;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j >= bytes.len() {
            return Value::Null;
        }
        if bytes[j] == b'"' {
            j += 1;
            let start = j;
            while j < bytes.len() {
                if bytes[j] == b'\\' {
                    j = (j + 2).min(bytes.len());
                    continue;
                }
                if bytes[j] == b'"' {
                    return std::str::from_utf8(&bytes[start..j])
                        .map(|text| Value::String(text.to_string()))
                        .unwrap_or(Value::Null);
                }
                j += 1;
            }
            return Value::Null;
        }
        if bytes.get(j..j + 4) == Some(&b"null"[..]) {
            return Value::Null;
        }
        let start = j;
        if bytes[j] == b'-' {
            j += 1;
        }
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j > start {
            if let Ok(text) = std::str::from_utf8(&bytes[start..j]) {
                if let Ok(n) = text.parse::<i64>() {
                    return json!(n);
                }
            }
        }
        return Value::Null;
    }
    Value::Null
}

const STDOUT_WRITER_SHUTDOWN: Duration = Duration::from_secs(5);

fn rpc_activity_label(method: &str, params: &Value) -> Option<&'static str> {
    if method != "tools.execute" {
        return None;
    }
    Some(match params.get("toolName").and_then(Value::as_str) {
        Some("Bash") => "Bash",
        Some("Read") => "Read",
        Some("ReadContext") => "ReadContext",
        Some("Glob") => "Glob",
        Some("Grep") => "Grep",
        Some("Write") => "Write",
        Some("Edit") => "Edit",
        Some("ViewImage") => "ViewImage",
        Some("Process") => "Process",
        Some(name) if name.starts_with("mcp_") => "mcp",
        Some(name) if name.starts_with("plugin_") => "plugin",
        Some(_) => "other",
        None => "unknown",
    })
}

/// Tokio's stdio adapter delegates every read/write to the blocking pool. If
/// the OS temporarily refuses another worker thread, Tokio panics instead of
/// returning an error. The host's control pipe must not share that failure
/// mode, so it uses two fixed, explicitly named threads instead.
fn is_transient_io_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
    ) || matches!(error.raw_os_error(), Some(11) | Some(35))
}

/// Largest single NDJSON request line the host accepts. A Write payload of a
/// few megabytes fits comfortably; anything past this is a framing fault, not
/// a request, and must not be buffered into memory line by line.
const MAX_STDIN_LINE_BYTES: u64 = 64 * 1024 * 1024;

fn spawn_stdin_reader(tx: mpsc::UnboundedSender<StdinEvent>) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("pi-host-stdin".into())
        .spawn(move || {
            let stdin = io::stdin();
            let mut reader = StdBufReader::new(stdin.lock());
            let mut line = String::new();

            loop {
                let read = (&mut reader)
                    .take(MAX_STDIN_LINE_BYTES + 1)
                    .read_line(&mut line);
                match read {
                    Ok(0) => break,
                    Ok(_) if line.len() as u64 > MAX_STDIN_LINE_BYTES => {
                        // Drain the rest of this NDJSON record so a too-large
                        // replaceMessages cannot kill the control pipe. The
                        // serve loop answers LIMIT_EXCEEDED and keeps running.
                        if !line.ends_with('\n') {
                            let mut discard = [0u8; 8192];
                            loop {
                                match reader.read(&mut discard) {
                                    Ok(0) => break,
                                    Ok(n) if discard[..n].contains(&b'\n') => break,
                                    Ok(_) => {}
                                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                                        continue;
                                    }
                                    Err(error) if is_transient_io_error(&error) => {
                                        thread::sleep(Duration::from_millis(10));
                                    }
                                    Err(error) => {
                                        let _ = tx.send(StdinEvent::Error(error.to_string()));
                                        return;
                                    }
                                }
                            }
                        }
                        let id = peek_jsonrpc_id(&line);
                        line.clear();
                        if tx.send(StdinEvent::Oversize { id }).is_err() {
                            break;
                        }
                    }

                    Ok(_) => {
                        if tx
                            .send(StdinEvent::Line(std::mem::take(&mut line)))
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) if is_transient_io_error(&error) => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => {
                        let _ = tx.send(StdinEvent::Error(error.to_string()));
                        break;
                    }
                }
            }
        })
}

fn write_stdout_message(writer: &mut impl Write, message: &str) -> io::Result<()> {
    let bytes = message.as_bytes();
    let mut offset = 0;

    while offset < bytes.len() {
        match writer.write(&bytes[offset..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "stdout writer made no progress",
                ));
            }
            Ok(written) => offset += written,
            Err(error) if is_transient_io_error(&error) => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(error),
        }
    }

    loop {
        match writer.flush() {
            Ok(()) => return Ok(()),
            Err(error) if is_transient_io_error(&error) => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(error),
        }
    }
}

fn spawn_stdout_writer(
    mut rx: mpsc::UnboundedReceiver<String>,
    done_tx: oneshot::Sender<Option<String>>,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("pi-host-stdout".into())
        .spawn(move || {
            let stdout = io::stdout();
            let mut writer = stdout.lock();
            let mut writer_error = None;

            while let Some(message) = rx.blocking_recv() {
                if let Err(error) = write_stdout_message(&mut writer, &message) {
                    writer_error = Some(error.to_string());
                    break;
                }
            }

            let _ = done_tx.send(writer_error);
        })
}

pub async fn serve(state: Arc<Mutex<AppState>>) -> Result<()> {
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    let request_slots = admission::RpcAdmission::new();
    let mut request_tasks = tokio::task::JoinSet::new();

    // Keep stdio off Tokio's blocking pool. Under process/thread pressure,
    // Tokio's stdio adapter can panic while trying to create a worker thread;
    // these two dedicated threads instead report startup errors or stop on a
    // closed pipe without taking down the async request dispatcher.
    let (writer_done_tx, mut writer_done_rx) = oneshot::channel::<Option<String>>();
    let _writer = spawn_stdout_writer(rx, writer_done_tx)
        .map_err(|error| anyhow!("host stdout writer unavailable: {error}"))?;
    // Electron's RegisterHotKey cannot claim Windows' Alt+Space system-menu
    // chord. Keep the native fallback beside the host transport so it remains
    // active even when AsterDesk is unfocused.
    crate::keyboard::start(tx.clone());
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StdinEvent>();
    let _stdin_reader = match spawn_stdin_reader(input_tx) {
        Ok(handle) => handle,
        Err(error) => {
            drop(tx);
            let _ = writer_done_rx.await;
            return Err(anyhow!("host stdin reader unavailable: {error}"));
        }
    };

    let mut input_error = None;
    let mut writer_done = false;
    'serve: loop {
        tokio::select! {
            event = input_rx.recv() => {
                let Some(event) = event else {
                    break 'serve;
                };
                let line = match event {
                    StdinEvent::Line(line) => line,
                    StdinEvent::Oversize { id } => {
                        let response = JsonRpcResponse {
                            jsonrpc: "2.0",
                            id,
                            result: None,
                            error: Some(rpc_err(
                                1002,
                                "request line exceeds 64 MiB",
                                "LIMIT_EXCEEDED",
                            )),
                        };
                        if let Ok(raw) = serde_json::to_string(&response) {
                            let _ = tx.send(format!("{raw}\n"));
                        }
                        continue 'serve;
                    }
                    StdinEvent::Error(error) => {
                        input_error = Some(format!("host stdin read failed: {error}"));
                        break 'serve;
                    }
                };

                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue 'serve;
                }

                let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
                    Ok(r) => r,
                    Err(e) => {
                        let resp = JsonRpcResponse {
                            jsonrpc: "2.0",
                            id: Value::Null,
                            result: None,
                            error: Some(JsonRpcError {
                                code: -32700,
                                message: format!("parse error: {e}"),
                                data: None,
                            }),
                        };
                        let _ = tx.send(format!("{}\n", serde_json::to_string(&resp)?));
                        continue 'serve;
                    }
                };

                if req.id.is_none() {
                    continue 'serve;
                }

                let id = req.id.clone().unwrap_or(Value::Null);
                let method = req.method.clone();
                let params = req.params.unwrap_or(json!({}));
                let state = state.clone();
                let tx = tx.clone();
                let permit = match request_slots
                    .try_acquire_for(&method, rpc_activity_label(&method, &params))
                {
                    Ok(permit) => permit,
                    Err(_) => {
                        let active_methods = request_slots.active_summary();
                        let active_requests = active_methods.iter().map(|entry| entry.count).sum::<usize>();
                        tracing::warn!(
                            method = %admission::bounded_rpc_method_label(&method),
                            active_requests,
                            active_methods = ?active_methods,
                            "RPC request rejected because host capacity is exhausted"
                        );
                        let response = JsonRpcResponse {
                            jsonrpc: "2.0",
                            id,
                            result: None,
                            error: Some(rpc_err(
                                -32029,
                                "host RPC capacity is exhausted",
                                "HOST_OVERLOADED",
                            )),
                        };
                        if let Ok(raw) = serde_json::to_string(&response) {
                            let _ = tx.send(format!("{raw}\n"));
                        }
                        continue 'serve;
                    }
                };

                request_tasks.spawn(async move {
                    let _permit = permit;
                    let out = match handle_request(state, &method, params, tx.clone()).await {
                        Ok(result) => JsonRpcResponse {
                            jsonrpc: "2.0",
                            id,
                            result: Some(result),
                            error: None,
                        },
                        Err(err) => JsonRpcResponse {
                            jsonrpc: "2.0",
                            id,
                            result: None,
                            error: Some(err),
                        },
                    };
                    if let Ok(raw) = serde_json::to_string(&out) {
                        let _ = tx.send(format!("{raw}\n"));
                    }
                });
            }
            result = &mut writer_done_rx => {
                writer_done = true;
                input_error = match result {
                    Ok(Some(error)) => Some(format!("host stdout write failed: {error}")),
                    Ok(None) => Some("host stdout writer stopped".to_string()),
                    Err(_) => Some("host stdout writer status unavailable".to_string()),
                };
                break 'serve;
            }
            completed = request_tasks.join_next(), if !request_tasks.is_empty() => {
                if let Some(Err(error)) = completed {
                    tracing::warn!(error = %error, "RPC request task failed");
                }
            }
        }
    }

    {
        let mut st = state.lock().await;
        st.shutdown();
    }
    while let Some(result) = request_tasks.join_next().await {
        if let Err(error) = result {
            tracing::warn!(error = %error, "RPC request task failed during shutdown");
        }
    }
    drop(tx);
    if !writer_done {
        input_error = match tokio::time::timeout(STDOUT_WRITER_SHUTDOWN, writer_done_rx).await {
            Ok(Ok(Some(error))) => Some(format!("host stdout write failed: {error}")),
            Ok(Ok(None)) => input_error,
            Ok(Err(_)) => Some("host stdout writer status unavailable".to_string()),
            Err(_) => {
                tracing::warn!("host stdout writer did not stop after stdin closed");
                input_error.or_else(|| {
                    Some("host stdout writer did not stop after stdin closed".to_string())
                })
            }
        };
    }
    input_error
        .map(|error| Err(anyhow!("{error}")))
        .unwrap_or(Ok(()))
}

fn rpc_err(code: i64, message: impl Into<String>, error_code: &str) -> JsonRpcError {
    JsonRpcError {
        code,
        message: message.into(),
        data: Some(json!({ "errorCode": error_code })),
    }
}

fn provider_rpc_err(error: impl ToString) -> JsonRpcError {
    let message = error.to_string();
    if message.starts_with("MODEL_ALIAS_TOO_LONG:") {
        return rpc_err(1002, message, "MODEL_ALIAS_TOO_LONG");
    }
    rpc_err(1000, message, "INTERNAL")
}

fn session_collaboration_rpc_err(error: impl ToString) -> JsonRpcError {
    let message = error.to_string();
    let code = message.split(':').next().unwrap_or("INTERNAL").trim();
    let rpc_code = match code {
        "INVALID_ARGUMENT" | "INVALID_PARAMS" | "LIMIT_EXCEEDED" => 1002,
        "PERMISSION_DENIED" => 1003,
        "NOT_FOUND" => 1007,
        "CONFLICT" | "IDEMPOTENCY_CONFLICT" | "AGENT_BUSY" => 1008,
        _ => return rpc_err(1000, message, "INTERNAL"),
    };
    rpc_err(rpc_code, message.clone(), code)
}

fn plugin_session_rpc_err(error: impl ToString) -> JsonRpcError {
    let message = error.to_string();
    let code = message
        .split_once(':')
        .map(|(code, _)| code.to_string())
        .unwrap_or_else(|| "INTERNAL".to_string());
    let rpc_code = match code.as_str() {
        "INVALID_PARAMS" | "LIMIT_EXCEEDED" => 1002,
        "NOT_FOUND" => 1007,
        "CONFLICT" => 1008,
        "RATE_LIMITED" => 1006,
        _ => 1000,
    };
    rpc_err(rpc_code, message, &code)
}

/// Parse the optional session thinking selector at the RPC boundary.  A
/// Missing/null keeps the existing switch; malformed values never enable it.
fn fast_mode_param(params: &Value) -> Result<Option<bool>, JsonRpcError> {
    match params.get("fastMode") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(rpc_err(
            1002,
            "fastMode must be a boolean",
            "INVALID_PARAMS",
        )),
    }
}

/// Present thinking levels must be strings from the host allowlist.
fn thinking_level_param(params: &Value) -> Result<Option<String>, JsonRpcError> {
    let Some(value) = params.get("thinkingLevel") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(level) = value.as_str() else {
        return Err(rpc_err(
            1002,
            "thinkingLevel must be a string",
            "INVALID_PARAMS",
        ));
    };
    if !sessions::is_valid_thinking_level(level) {
        return Err(rpc_err(
            1002,
            format!(
                "thinkingLevel must be one of {}",
                sessions::THINKING_LEVELS.join(", ")
            ),
            "INVALID_PARAMS",
        ));
    }
    Ok(Some(level.to_string()))
}

/// Shared UI response-window contract for session.get and session.fork.
const SESSION_READ_OPTION_KEYS: &[&str] = &[
    "messageBefore",
    "messageAround",
    "messageLimit",
    "conversationLimit",
    "contentLimit",
    "toolContentLimit",
    "historyByteBudget",
    "historyRecordBudget",
    "foldedToolDetails",
    "strictHistory",
];

fn session_read_options(params: &Value) -> Result<sessions::SessionReadOptions, JsonRpcError> {
    // Preserve legacy null-as-omitted semantics only for these four fields.
    // All other present history options already reject null below.
    for key in [
        "messageBefore",
        "messageLimit",
        "messageAround",
        "contentLimit",
    ] {
        let Some(value) = params.get(key).filter(|value| !value.is_null()) else {
            continue;
        };
        let valid_type = match key {
            "messageAround" => value.is_string(),
            "contentLimit" => value.as_u64().is_some(),
            _ => value.as_i64().is_some(),
        };
        if !valid_type {
            return Err(rpc_err(
                1002,
                format!("{key} has an invalid type or integer range"),
                "INVALID_PARAMS",
            ));
        }
    }
    let message_before = params.get("messageBefore").and_then(|v| v.as_i64());
    let message_around = params
        .get("messageAround")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let message_limit = params.get("messageLimit").and_then(|v| v.as_i64());
    let conversation_limit = params.get("conversationLimit").and_then(|v| v.as_i64());
    // `strictHistory` is an explicit opt-in boolean: a present null or a
    // non-boolean must never silently change the response shape.
    let strict_history = match params.get("strictHistory") {
        None => false,
        Some(value) => value
            .as_bool()
            .ok_or_else(|| rpc_err(1002, "strictHistory must be boolean", "INVALID_PARAMS"))?,
    };
    if params.get("conversationLimit").is_some()
        && (conversation_limit.is_none_or(|value| value <= 0 || value > 50)
            || message_limit.is_some()
            || message_around.is_some()
            || strict_history)
    {
        return Err(rpc_err(
            1002,
            "conversationLimit must be 1..50 and cannot combine with messageLimit/messageAround/strictHistory",
            "INVALID_PARAMS",
        ));
    }
    if strict_history
        && message_limit
            .is_none_or(|limit| limit <= 0 || limit > sessions::STRICT_HISTORY_MAX_MESSAGE_LIMIT)
    {
        return Err(rpc_err(
            1002,
            "strictHistory requires messageLimit 1..200",
            "INVALID_PARAMS",
        ));
    }
    let read_history_budget = |key: &str| -> Result<Option<u64>, JsonRpcError> {
        let Some(value) = params.get(key) else {
            return Ok(None);
        };
        // A strict page carries its own serialized-byte budget, so there the
        // budget is valid together with messageLimit/messageAround. Conversation
        // pages keep their original precondition.
        if !strict_history
            && (conversation_limit.is_none()
                || params.get("messageLimit").is_some()
                || params.get("messageAround").is_some())
        {
            return Err(rpc_err(
                1002,
                "history budgets require conversationLimit and exclude messageLimit/messageAround",
                "INVALID_PARAMS",
            ));
        }
        value
            .as_u64()
            .filter(|budget| *budget > 0)
            .map(Some)
            .ok_or_else(|| {
                rpc_err(
                    1002,
                    format!("{key} must be a positive unsigned 64-bit integer"),
                    "INVALID_PARAMS",
                )
            })
    };
    let history_byte_budget = read_history_budget("historyByteBudget")?;
    let history_record_budget = read_history_budget("historyRecordBudget")?;
    if message_before.is_some_and(|value| value < 0)
        || message_limit.is_some_and(|value| value <= 0)
        || (message_around.is_some() && (message_before.is_some() || message_limit.is_none()))
    {
        return Err(rpc_err(
            1002,
            "session read window must use non-negative messageBefore and positive messageLimit",
            "INVALID_PARAMS",
        ));
    }
    let content_limit = params
        .get("contentLimit")
        .and_then(|v| v.as_u64())
        .map(|limit| limit.min(256 * 1024) as usize);
    if params
        .get("contentLimit")
        .and_then(|value| value.as_u64())
        .is_some_and(|value| value == 0)
    {
        return Err(rpc_err(
            1002,
            "session contentLimit must be positive",
            "INVALID_PARAMS",
        ));
    }
    let tool_content_limit = params
        .get("toolContentLimit")
        .map(|value| {
            value
                .as_u64()
                .filter(|limit| *limit > 0)
                .map(|limit| limit.min(256 * 1024) as usize)
                .ok_or_else(|| {
                    rpc_err(
                        1002,
                        "toolContentLimit must be a positive integer",
                        "INVALID_PARAMS",
                    )
                })
        })
        .transpose()?;
    let folded_tool_details = params
        .get("foldedToolDetails")
        .map(|value| {
            value
                .as_bool()
                .ok_or_else(|| rpc_err(1002, "foldedToolDetails must be boolean", "INVALID_PARAMS"))
        })
        .transpose()?
        .unwrap_or(false);
    if folded_tool_details && (conversation_limit.is_none() || tool_content_limit.is_none()) {
        return Err(rpc_err(
            1002,
            "foldedToolDetails requires a bounded conversation page",
            "INVALID_PARAMS",
        ));
    }
    Ok(sessions::SessionReadOptions {
        message_around,
        message_before,
        message_limit,
        conversation_limit,
        history_byte_budget,
        history_record_budget,
        content_limit,
        tool_content_limit,
        folded_tool_details,
        strict_history,
    })
}

/// Parse the optional parent session used for permission inheritance. The
/// caller supplies an existing session id, never an arbitrary permission mode;
/// the host resolves the persisted mode while holding its state lock.
fn permission_parent_param(params: &Value) -> Result<Option<String>, JsonRpcError> {
    let Some(value) = params.get("inheritPermissionFromSessionId") else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(parent_id) = value.as_str() else {
        return Err(rpc_err(
            1002,
            "inheritPermissionFromSessionId must be a string",
            "INVALID_PARAMS",
        ));
    };
    if parent_id.trim().is_empty() {
        return Err(rpc_err(
            1002,
            "inheritPermissionFromSessionId must not be empty",
            "INVALID_PARAMS",
        ));
    }
    Ok(Some(parent_id.to_string()))
}

/// Drop the per-session files and caches that live outside SQLite. Shared by
/// `session.delete` and `projects.remove` so removing a project cleans up
/// exactly the same side data as deleting one session.
fn drop_session_side_data(st: &AppState, id: &str) {
    st.scratch_cleanup.remove_session_dir(id);
    review::remove_session(&st.data_dir, id);
    st.hashline.drop_session(id);
}

const DEFAULT_LARGE_PASTE_THRESHOLD: i64 = 600;
const MIN_LARGE_PASTE_THRESHOLD: i64 = 1;
const MAX_LARGE_PASTE_THRESHOLD: i64 = 1_000_000;
/// Upper bound for one stored prompt-enhancement template, in characters.
/// Mirrored by `PROMPT_ENHANCEMENT_TEMPLATE_MAX_LENGTH` in
/// `packages/shared/src/prompt-enhancement.ts`; keep the two in step.
const MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS: usize = 8000;
/// The placeholder a usable user template must carry.
const PROMPT_ENHANCEMENT_DRAFT_VARIABLE: &str = "{{draft}}";

/// A template override is either absent, blank (meaning "use the default"), or
/// a non-blank string within the length bound; a user template must also carry
/// the draft variable, or the draft never reaches the model.
fn prompt_enhancement_template_error(field: &str, value: &Value) -> Option<String> {
    let Some(text) = value.as_str() else {
        return Some(format!("{field} must be a string"));
    };
    if text.trim().is_empty() {
        return None;
    }
    if text.chars().count() > MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS {
        return Some(format!(
            "{field} must not exceed {MAX_PROMPT_ENHANCEMENT_TEMPLATE_CHARS} characters"
        ));
    }
    if field == "promptEnhancementUserTemplate" && !text.contains(PROMPT_ENHANCEMENT_DRAFT_VARIABLE)
    {
        return Some(format!(
            "promptEnhancementUserTemplate must contain {PROMPT_ENHANCEMENT_DRAFT_VARIABLE}"
        ));
    }
    None
}

fn normalize_settings_value(mut value: Value) -> Value {
    if let Some(object) = value.as_object_mut() {
        object.remove("planApprovalPermissionMode");
        if !object.get("allowSubagents").is_some_and(Value::is_boolean) {
            object.insert("allowSubagents".into(), Value::Bool(true));
        }
        if object.get("defaultMode").and_then(Value::as_str) == Some("chat") {
            object.insert("defaultMode".into(), Value::String("plan".into()));
        }
        let valid_command_shell = object
            .get("defaultCommandShell")
            .and_then(Value::as_str)
            .is_some_and(tools::shell::is_known_shell_id);
        if !valid_command_shell {
            object.insert(
                "defaultCommandShell".into(),
                Value::String(tools::shell::default_shell_id().into()),
            );
        }
        let valid_large_paste_threshold = object
            .get("largePasteThreshold")
            .and_then(Value::as_i64)
            .is_some_and(|threshold| {
                (MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold)
            });
        if !valid_large_paste_threshold {
            object.insert(
                "largePasteThreshold".into(),
                Value::Number(DEFAULT_LARGE_PASTE_THRESHOLD.into()),
            );
        }
        // A blank override means "use the built-in default", and an unusable
        // one (wrong type, oversized, or a user template without the draft
        // variable) falls back to the default too, rather than leaving a
        // prompt that would silently drop the user's draft.
        // The system prompt is part of the feature contract, not a preference:
        // an override written by an older build is dropped so the store cannot
        // hold a value that would never be read.
        object.remove("promptEnhancementSystemPrompt");
        let template_field = "promptEnhancementUserTemplate";
        let unusable_template = match object.get(template_field) {
            None => false,
            Some(value) => match prompt_enhancement_template_error(template_field, value) {
                Some(_) => true,
                None => value.as_str().is_some_and(|text| text.trim().is_empty()),
            },
        };
        if unusable_template {
            object.remove(template_field);
        }
    }
    value
}

fn merge_settings_value(stored: Option<Value>, incoming: Value) -> Value {
    let Value::Object(incoming) = incoming else {
        return incoming;
    };
    let mut merged = match stored {
        Some(Value::Object(object)) => object,
        _ => serde_json::Map::new(),
    };
    merged.extend(incoming);
    Value::Object(merged)
}

fn effective_command_shell_id(settings: Option<&Value>) -> Option<String> {
    let configured = settings
        .and_then(|value| value.get("defaultCommandShell"))
        .and_then(Value::as_str);
    tools::shell::catalog(configured)
        .effective
        .map(|shell| shell.id)
}

fn validate_settings_value(value: &Value) -> Result<(), JsonRpcError> {
    if value
        .get("assistantTimeAwareness")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "assistantTimeAwareness must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(name) = value.get("assistantName") {
        if !name.as_str().is_some_and(|text| {
            text.encode_utf16().count() <= 40 && !text.chars().any(char::is_control)
        }) {
            return Err(rpc_err(
                1002,
                "assistantName must be a single line of at most 40 UTF-16 units",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(persona) = value.get("assistantPersona") {
        if !persona
            .as_str()
            .is_some_and(|text| text.encode_utf16().count() <= 8000)
        {
            return Err(rpc_err(
                1002,
                "assistantPersona must be a string of at most 8000 UTF-16 units",
                "INVALID_PARAMS",
            ));
        }
    }
    let Some(object) = value.as_object() else {
        return Ok(());
    };
    if object
        .get("allowSubagents")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "allowSubagents must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(template_value) = object.get("promptEnhancementUserTemplate") {
        if let Some(message) =
            prompt_enhancement_template_error("promptEnhancementUserTemplate", template_value)
        {
            return Err(rpc_err(1002, message, "INVALID_PARAMS"));
        }
    }
    if let Some(threshold_value) = object.get("largePasteThreshold") {
        let Some(threshold) = threshold_value.as_i64() else {
            return Err(rpc_err(
                1002,
                "largePasteThreshold must be an integer",
                "INVALID_PARAMS",
            ));
        };
        if !(MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold) {
            return Err(rpc_err(
                1002,
                format!(
                    "largePasteThreshold must be between {MIN_LARGE_PASTE_THRESHOLD} and {MAX_LARGE_PASTE_THRESHOLD}"
                ),
                "INVALID_PARAMS",
            ));
        }
    }
    if let Err(message) = crate::network_proxy::validate_network_proxy(value) {
        return Err(rpc_err(1002, message, "INVALID_PARAMS"));
    }
    let Some(shell_value) = object.get("defaultCommandShell") else {
        return Ok(());
    };
    let Some(shell_id) = shell_value.as_str() else {
        return Err(rpc_err(
            1002,
            "defaultCommandShell must be a supported command shell ID",
            "COMMAND_SHELL_INVALID",
        ));
    };
    if !tools::shell::is_known_shell_id(shell_id) {
        return Err(rpc_err(
            1002,
            format!("unknown command shell ID '{shell_id}'"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    let catalog = tools::shell::catalog(None);
    if !catalog
        .choices
        .iter()
        .any(|choice| choice.id == shell_id && choice.available)
    {
        return Err(rpc_err(
            1002,
            format!("command shell ID '{shell_id}' is unavailable on this platform"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    Ok(())
}

fn gate_default_command_shell_setting(state: &AppState) -> Result<(), JsonRpcError> {
    plans::expire_pending_approvals(&state.db)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    let blocked: bool = state
        .db
        .conn()
        .query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM turns WHERE status = 'running'
             ) OR EXISTS(
                 SELECT 1 FROM plan_approvals WHERE status = 'pending'
             ) OR EXISTS(
                 SELECT 1 FROM plan_approvals
                 WHERE execution_state IN ('queued', 'running')
             )",
            [],
            |row| row.get(0),
        )
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
    if blocked {
        return Err(rpc_err(
            1008,
            "defaultCommandShell can only change while all sessions are idle",
            "PLAN_CONFIGURATION_BLOCKED",
        ));
    }
    Ok(())
}

fn command_shell_catalog(state: &AppState) -> Result<tools::shell::ShellCatalog, JsonRpcError> {
    let settings = state
        .db
        .get_setting("app")
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        .unwrap_or_else(|| json!({}));
    let configured_id = settings.get("defaultCommandShell").and_then(Value::as_str);
    Ok(tools::shell::catalog(configured_id))
}

fn pending_team_edit(
    db: &crate::db::Database,
    p: &ToolsExecuteParams,
    mode: &str,
    started: std::time::Instant,
) -> Result<Option<Value>, JsonRpcError> {
    if mode != "agent"
        || !matches!(p.tool_name.as_str(), "Write" | "Edit")
        || !crate::team_conversations::awaiting_feedback(db, &p.session_id)
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
    {
        return Ok(None);
    }
    let code = "TEAM_FEEDBACK_PENDING";
    Ok(Some(json!({
        "toolCallId": p.tool_call_id,
        "ok": false,
        "isError": true,
        "content": {
            "code": code,
            "error": "Team feedback is pending. Continue read-only analysis or wait for the invited members. Review their results before making authorized changes. Do not switch tools to edit."
        },
        "durationMs": started.elapsed().as_millis() as u64,
        "errorCode": code
    })))
}

fn shell_failure_result(
    p: &ToolsExecuteParams,
    error_code: &str,
    message: impl Into<String>,
    command_shell_id: Option<String>,
    started: std::time::Instant,
) -> tools::ToolsExecuteResult {
    let message = message.into();
    let mut content = json!({ "error": message, "code": error_code });
    if let Some(shell_id) = command_shell_id.as_deref() {
        content["commandShellId"] = json!(shell_id);
    }
    tools::ToolsExecuteResult {
        tool_call_id: p.tool_call_id.clone(),
        ok: false,
        is_error: Some(true),
        content,
        duration_ms: started.elapsed().as_millis() as u64,
        denied: None,
        error_code: Some(error_code.to_string()),
        command_shell_id,
    }
}

fn shell_changed_result(
    p: &ToolsExecuteParams,
    expected_shell_id: &str,
    expected_shell_dialect: Option<&str>,
    current_shell_id: Option<String>,
    current_shell_dialect: Option<&str>,
    started: std::time::Instant,
) -> tools::ToolsExecuteResult {
    let current = current_shell_id
        .clone()
        .unwrap_or_else(|| "none".to_string());
    let mut result = shell_failure_result(
        p,
        "COMMAND_SHELL_CHANGED",
        format!(
            "command shell changed: expected '{expected_shell_id}', current effective shell is '{current}'"
        ),
        current_shell_id,
        started,
    );
    let mut content = json!({
        "error": result.content["error"],
        "code": "COMMAND_SHELL_CHANGED",
        "expectedCommandShellId": expected_shell_id,
        "commandShellId": current,
    });
    if let Some(expected_shell_dialect) = expected_shell_dialect {
        content["expectedCommandShellDialect"] = json!(expected_shell_dialect);
    }
    if let Some(current_shell_dialect) = current_shell_dialect {
        content["commandShellDialect"] = json!(current_shell_dialect);
    }
    result.content = content;
    result
}

fn plan_rpc_err(error: impl ToString) -> JsonRpcError {
    let message = error.to_string();
    let error_code = message
        .split_whitespace()
        .next()
        .filter(|code| code.starts_with("PLAN_") || code.starts_with("GOAL_"))
        .unwrap_or("PLAN_INTERNAL")
        .to_string();
    rpc_err(1015, message, &error_code)
}

fn resolve_tool_workspace(
    state: &AppState,
    session_id: &str,
) -> Result<Option<String>, JsonRpcError> {
    match sessions::get_session(&state.db, session_id) {
        Ok(Some(detail)) => {
            if let Some(project_path) = detail.summary.project_path {
                return Ok(Some(project_path));
            }
            let scratch = scratch::session_dir(&state.data_dir, session_id)
                .ok_or_else(|| rpc_err(1000, "temporary session has an invalid id", "INTERNAL"))?;
            std::fs::create_dir_all(&scratch)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            Ok(Some(scratch.to_string_lossy().into_owned()))
        }
        // A tool request must name a persisted session: an unknown id never
        // inherits the mutable global workspace.
        Ok(None) => Err(rpc_err(1007, "session not found", "SESSION_NOT_FOUND")),
        Err(error) => Err(rpc_err(1000, error.to_string(), "INTERNAL")),
    }
}

/// Select a registered logical-project root for an absolute tool path.
///
/// The active workspace remains the session's primary root by default. A path
/// inside another root of the same host-owned project group may use that root
/// as its containment base; arbitrary external paths still follow the normal
/// permission flow and never become group roots implicitly.
fn resolve_tool_workspace_for_call(
    state: &AppState,
    session_id: &str,
    args: &Value,
) -> Result<Option<String>, JsonRpcError> {
    let primary = resolve_tool_workspace(state, session_id)?;
    let Some(primary_path) = primary.as_deref() else {
        return Ok(primary);
    };
    let Some(raw_path) = args.get("path").and_then(Value::as_str) else {
        return Ok(primary);
    };
    if !Path::new(raw_path).is_absolute() {
        return Ok(primary);
    }
    let group = state
        .db
        .project_group_for_path(primary_path)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
    // Resolve the spelling before containment. macOS can expose the same
    // directory as `/var` and `/private/var`, while the database stores the
    // canonical spelling. Non-existent leaves are still supported by the
    // workspace resolver's existing-ancestor behavior.
    let comparable_path = workspace::resolve_external_path(Path::new(primary_path), raw_path)
        .unwrap_or_else(|_| PathBuf::from(raw_path));
    if let Some(group) = group {
        if let Some(root) = group.roots.iter().find(|root| {
            workspace::lexically_inside(Path::new(&root.path), &comparable_path.to_string_lossy())
        }) {
            return Ok(Some(root.path.clone()));
        }
    }
    Ok(primary)
}

/// Read/search tools are low risk inside their normal roots, but an explicit
/// path outside both roots is a separate capability. The check is deliberately
/// based on the same resolver used for execution so `..` and symlink escapes
/// cannot avoid the permission card. Scratch paths are recognized lexically
/// before the lazy scratch directory exists.
fn requires_external_path_permission(
    workspace_path: Option<&str>,
    scratch_path: Option<&Path>,
    tool_name: &str,
    args: &Value,
    data_dir: &Path,
) -> bool {
    if tool_name == "ViewImage" {
        return tools::view_image::requires_external_permission(
            workspace_path.map(Path::new),
            scratch_path,
            data_dir,
            args,
        );
    }
    if !matches!(tool_name, "Read" | "Glob" | "Grep" | "Write" | "Edit") {
        return false;
    }
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        return false;
    };
    if scratch_path.is_some_and(|root| workspace::lexically_inside(root, path)) {
        return false;
    }
    let Some(workspace_path) = workspace_path else {
        return false;
    };
    matches!(
        workspace::resolve_tool_path(Path::new(workspace_path), scratch_path, path),
        Err(error) if error == "PATH_OUTSIDE_WORKSPACE"
    )
}

/// Store Plan/Goal artifacts in the session's own durable workspace.
///
/// Project sessions use their persisted project root. Projectless sessions
/// use the same isolated scratch root as their file tools, so a contract can
/// still be reviewed and approved without borrowing the renderer's mutable
/// global workspace. The active permission mode continues to govern explicit
/// paths outside that root; `auto` therefore retains full-computer access.
fn resolve_plan_workspace(state: &AppState, session_id: &str) -> Result<PathBuf, JsonRpcError> {
    match sessions::get_session(&state.db, session_id) {
        Ok(Some(detail)) => {
            if let Some(project_path) = detail.summary.project_path {
                return Ok(PathBuf::from(project_path));
            }
            let scratch = scratch::session_dir(&state.data_dir, session_id)
                .ok_or_else(|| plan_rpc_err("PLAN_WORKSPACE_REQUIRED"))?;
            std::fs::create_dir_all(&scratch)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            Ok(scratch)
        }
        Ok(None) => Err(plan_rpc_err("PLAN_SESSION_NOT_FOUND")),
        Err(error) => Err(rpc_err(1000, error.to_string(), "INTERNAL")),
    }
}

fn resolve_plan_workspace_if_available(
    state: &AppState,
    session_id: &str,
) -> Result<Option<PathBuf>, JsonRpcError> {
    resolve_plan_workspace(state, session_id).map(Some)
}

/// Push one notification line to the caller's stream.
fn send_notification(tx: &mpsc::UnboundedSender<String>, method: &str, params: Value) {
    let note = JsonRpcNotification {
        jsonrpc: "2.0",
        method: method.to_string(),
        params,
    };
    if let Ok(raw) = serde_json::to_string(&note) {
        let _ = tx.send(format!("{raw}\n"));
    }
}

async fn emit_notification(tx: &mpsc::UnboundedSender<String>, method: &str, params: Value) {
    send_notification(tx, method, params);
}

/// Reports install progress to the renderer, and reads the cancel flag.
///
/// Throttled on purpose: an install reports every chunk of bytes it sees, and
/// an interface needs a few of those per second rather than thousands. A phase
/// change and the terminal report always go through, so a dialog never misses
/// the transition it is displaying.
struct RpcInstallObserver {
    tx: mpsc::UnboundedSender<String>,
    cancel: crate::plugins::CancelToken,
    last: Option<std::time::Instant>,
    last_phase: Option<crate::plugins::InstallPhase>,
}

impl crate::plugins::InstallObserver for RpcInstallObserver {
    fn progress(&mut self, event: crate::plugins::InstallProgress) {
        const MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);
        let phase_changed = self.last_phase != Some(event.phase);
        let terminal = event.error.is_some();
        let due = self
            .last
            .map(|at| at.elapsed() >= MIN_INTERVAL)
            .unwrap_or(true);
        if !phase_changed && !terminal && !due {
            return;
        }
        self.last = Some(std::time::Instant::now());
        self.last_phase = Some(event.phase);
        let tried: Vec<Value> = event
            .tried
            .iter()
            .map(|mirror| {
                json!({
                    "source": mirror.source,
                    "url": mirror.url,
                    "error": mirror.error,
                })
            })
            .collect();
        send_notification(
            &self.tx,
            "plugin.installProgress",
            json!({
                "pluginId": event.plugin_id,
                "version": event.version,
                "phase": event.phase.as_str(),
                "source": event.source,
                "attempt": event.attempt,
                "attempts": event.attempts,
                "receivedBytes": event.received_bytes,
                "totalBytes": event.total_bytes,
                "tried": tried,
                "error": event.error,
            }),
        );
    }

    fn cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }
}

async fn wait_for_bash_cancellation(
    receiver: &mut Option<tokio::sync::watch::Receiver<bool>>,
) -> bool {
    let Some(receiver) = receiver.as_mut() else {
        return std::future::pending::<bool>().await;
    };
    if *receiver.borrow() {
        return true;
    }
    loop {
        if receiver.changed().await.is_err() {
            return std::future::pending::<bool>().await;
        }
        if *receiver.borrow() {
            return true;
        }
    }
}

fn bash_cancellation_requested(receiver: &Option<tokio::sync::watch::Receiver<bool>>) -> bool {
    receiver.as_ref().is_some_and(|receiver| *receiver.borrow())
}

async fn clear_bash_cancellation(state: &Arc<Mutex<AppState>>, p: &ToolsExecuteParams) {
    if !matches!(p.tool_name.as_str(), "Bash" | "ViewImage")
        && !(p.tool_name == "Process" && p.args["action"] == "start")
    {
        return;
    }
    let mut st = state.lock().await;
    st.clear_bash_cancellation(&p.session_id, &p.tool_call_id);
}

async fn cancel_pending_permission(state: &Arc<Mutex<AppState>>, p: &ToolsExecuteParams) -> bool {
    let mut st = state.lock().await;
    st.cancel_pending_permission(&p.session_id, &p.tool_call_id)
}

/// Dispatch a `plugin_*` tool to the desktop runner (Electron main), which
/// executes the plugin JS and answers via `plugins.resolveExecution`.
async fn execute_plugin_tool(
    state: &Arc<Mutex<AppState>>,
    tx: &mpsc::UnboundedSender<String>,
    p: &ToolsExecuteParams,
    timeout_ms: u64,
    session_mode: &str,
) -> tools::ToolsExecuteResult {
    let started = std::time::Instant::now();
    let execution_id = uuid::Uuid::new_v4().to_string();
    let (otx, orx) = tokio::sync::oneshot::channel::<Value>();
    {
        let mut st = state.lock().await;
        st.plugin_execs.insert(execution_id.clone(), otx);
    }
    emit_notification(
        tx,
        "plugins.execute",
        json!({
            "executionId": execution_id,
            "sessionId": p.session_id,
            "turnId": p.turn_id,
            "toolCallId": p.tool_call_id,
            "toolName": p.tool_name,
            "args": p.args,
            // Durable session mode, not the sidecar-supplied field: ADR 0052
            // forbids a conflicting sidecar mode from authorizing a tool
            // (ADR 0211).
            "mode": session_mode,
            "planSafeActions": p.plan_safe_actions,
        }),
    )
    .await;

    let outcome = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), orx).await;
    let duration_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(Ok(resp)) => {
            let ok = resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            let content = resp.get("content").cloned().unwrap_or(Value::Null);
            let error_code = resp
                .get("errorCode")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            tools::ToolsExecuteResult {
                tool_call_id: p.tool_call_id.clone(),
                ok,
                is_error: if ok { None } else { Some(true) },
                content,
                duration_ms,
                denied: None,
                error_code: if ok {
                    None
                } else {
                    Some(error_code.unwrap_or_else(|| "TOOL_FAILED".into()))
                },
                command_shell_id: None,
            }
        }
        _ => {
            let mut st = state.lock().await;
            st.plugin_execs.remove(&execution_id);
            tools::ToolsExecuteResult {
                tool_call_id: p.tool_call_id.clone(),
                ok: false,
                is_error: Some(true),
                content: json!({
                    "error": "plugin tool dispatch timed out or no desktop runner is attached",
                    "code": "TOOL_TIMEOUT"
                }),
                duration_ms,
                denied: None,
                error_code: Some("TOOL_TIMEOUT".into()),
                command_shell_id: None,
            }
        }
    }
}

fn plugin_err(err: impl ToString) -> JsonRpcError {
    let msg = err.to_string();
    if msg.contains("PLUGIN_INVALID") {
        rpc_err(1009, msg, "PLUGIN_INVALID")
    } else if msg.contains("PLUGIN_LOAD_FAILED") {
        rpc_err(1010, msg, "PLUGIN_LOAD_FAILED")
    } else if msg.contains("PLUGIN_INTEGRITY") {
        rpc_err(1012, msg, "PLUGIN_INTEGRITY")
    } else if msg.contains("PLUGIN_PERMISSION_DENIED") {
        rpc_err(1013, msg, "PLUGIN_PERMISSION_DENIED")
    } else if msg.contains("PLUGIN_NOT_FOUND") {
        rpc_err(1003, msg, "NOT_FOUND")
    } else if msg.contains("PLUGIN_CANCELLED") {
        // The user's own action rather than a failure: the surface closes the
        // dialog quietly instead of reporting an error.
        rpc_err(1019, msg, "PLUGIN_CANCELLED")
    } else if msg.contains("PLUGIN_MARKET_NOT_PUBLISHED") {
        // The platform has the version and is not offering it yet: a state to
        // report, not a bug to sweep into INTERNAL.
        rpc_err(1020, msg, "PLUGIN_MARKET_NOT_PUBLISHED")
    } else if msg.contains("PLUGIN_MARKET_ARCHIVED") {
        rpc_err(1021, msg, "PLUGIN_MARKET_ARCHIVED")
    } else if msg.contains("PLUGIN_MARKET_NOT_FOUND") {
        rpc_err(1022, msg, "PLUGIN_MARKET_NOT_FOUND")
    } else if msg.contains("PLUGIN_MARKET_RATE_LIMITED") {
        rpc_err(1023, msg, "PLUGIN_MARKET_RATE_LIMITED")
    } else if msg.contains("PLUGIN_MARKET_NO_SOURCE") {
        rpc_err(1024, msg, "PLUGIN_MARKET_NO_SOURCE")
    } else if msg.contains("PLUGIN_NETWORK") {
        rpc_err(1014, msg, "PLUGIN_NETWORK")
    } else {
        rpc_err(1000, msg, "INTERNAL")
    }
}

/// Capability query failures have their own code so callers can distinguish
/// a missing project context from a malformed MCP or skill document.
fn capability_err(message: impl Into<String>) -> JsonRpcError {
    rpc_err(1018, message, "CAPABILITY_INVALID")
}

/// Validation failures from the user-owned MCP registry are the user's typo,
/// not an internal fault, so they get a distinct code the UI can show inline.
fn scope_err(err: impl ToString) -> JsonRpcError {
    let msg = err.to_string();
    if msg.contains("CAPABILITY_INVALID") {
        capability_err(msg)
    } else if msg.contains("MCP_INVALID") {
        rpc_err(1015, msg, "MCP_INVALID")
    } else {
        rpc_err(1000, msg, "INTERNAL")
    }
}

fn skill_err(err: impl ToString) -> JsonRpcError {
    let msg = err.to_string();
    if msg.contains("CAPABILITY_INVALID") {
        capability_err(msg)
    } else if msg.contains("SKILL_INVALID") {
        rpc_err(1016, msg, "SKILL_INVALID")
    } else {
        rpc_err(1000, msg, "INTERNAL")
    }
}

/// Read the create/import/update payload for a user skill. Absent fields stay
/// absent so `update` can distinguish "unchanged" from "cleared".
fn parse_skill_input(params: &Value) -> Result<crate::user_skills::UserSkillInput, JsonRpcError> {
    let raw = params
        .get("skill")
        .cloned()
        .unwrap_or_else(|| params.clone());
    serde_json::from_value(raw).map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))
}

fn subagent_err(err: impl ToString) -> JsonRpcError {
    let msg = err.to_string();
    if msg.contains("SUBAGENT_INVALID") {
        rpc_err(1017, msg, "SUBAGENT_INVALID")
    } else {
        rpc_err(1000, msg, "INTERNAL")
    }
}

/// Read the create/update payload for a user subagent. Absent fields stay absent
/// so `update` can distinguish "unchanged" from "cleared".
fn parse_subagent_input(
    params: &Value,
) -> Result<crate::user_subagents::UserSubagentInput, JsonRpcError> {
    let raw = params
        .get("subagent")
        .cloned()
        .unwrap_or_else(|| params.clone());
    serde_json::from_value(raw).map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))
}

fn require_id(params: &Value) -> Result<String, JsonRpcError> {
    params
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))
}

/// Read an `ActivationScope` from request params, accepting either a nested
/// `scope` object or the flat `mode`/`projects` pair the renderer sends.
fn parse_scope(params: &Value) -> Result<crate::activation::ActivationScope, JsonRpcError> {
    let raw = match params.get("scope") {
        Some(scope) => scope.clone(),
        None => json!({
            "mode": params.get("mode").cloned().unwrap_or(json!("global")),
            "projects": params.get("projects").cloned().unwrap_or(json!([])),
        }),
    };
    serde_json::from_value(raw).map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))
}

fn parse_capability_query(
    params: &Value,
) -> Result<(CapabilityLevel, Option<String>), JsonRpcError> {
    let level = CapabilityLevel::parse(params.get("level").and_then(Value::as_str))
        .map_err(|error| capability_err(error.to_string()))?;
    let project_path = params
        .get("projectPath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    if level == CapabilityLevel::Project && project_path.is_none() {
        return Err(capability_err(
            "projectPath required for project capability queries",
        ));
    }
    Ok((level, project_path))
}

/// Read one end of a move from a nested `{ level, projectPath }` object.
///
/// A move names two directories at once, so unlike the single-level queries it
/// reads a named key instead of the flat params, and the two ends can never be
/// confused for each other. `level` must be present and a string: defaulting a
/// missing or non-string level to `global` would silently write a capability
/// into the wrong directory, so it is rejected as invalid params instead.
fn parse_capability_target(
    params: &Value,
    key: &str,
) -> Result<crate::agent_capabilities::CapabilityTarget, JsonRpcError> {
    let source = params
        .get(key)
        .ok_or_else(|| rpc_err(1002, format!("{key} required"), "INVALID_PARAMS"))?;
    let level = match source.get("level") {
        Some(Value::String(level)) => CapabilityLevel::parse(Some(level))
            .map_err(|error| capability_err(error.to_string()))?,
        _ => {
            return Err(rpc_err(
                1002,
                format!("{key}.level must be 'global' or 'project'"),
                "INVALID_PARAMS",
            ))
        }
    };
    let project_path = source
        .get("projectPath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    crate::agent_capabilities::CapabilityTarget::new(level, project_path.as_deref())
        .map_err(|error| capability_err(error.to_string()))
}

async fn handle_request(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
) -> Result<Value, JsonRpcError> {
    if method != "app.handshake" {
        let st = state.lock().await;
        if !st.handshook {
            return Err(rpc_err(1001, "handshake required", "UNAUTHORIZED"));
        }
        if st.shutting_down {
            return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
        }
    }

    match method {
        method if method.starts_with("session.collaboration.") => {
            let st = state.lock().await;
            // Collaboration is coordination, not direct execution. All sources use
            // the same Agent-mode, permission-ceiling and worker-budget checks.
            crate::session_collaboration::handle(&st.db, method, &params)
                .map_err(session_collaboration_rpc_err)
        }
        "app.handshake" => {
            let client_version = params
                .get("protocolVersion")
                .and_then(|v| v.as_u64())
                .unwrap_or(0) as u32;
            if client_version != PROTOCOL_VERSION {
                return Err(rpc_err(
                    1011,
                    format!("protocol mismatch: client={client_version} host={PROTOCOL_VERSION}"),
                    "PROTOCOL_MISMATCH",
                ));
            }
            let mut st = state.lock().await;
            st.handshook = true;
            // Restore the current workspace from kv → projects.
            if let Ok(Some(pid)) = st.db.kv_get("app", "currentProjectId") {
                let pid = pid
                    .as_i64()
                    .or_else(|| pid.as_str().and_then(|s| s.parse::<i64>().ok()));
                if let Some(pid) = pid {
                    if let Ok(Some(path)) = st.db.project_path(pid) {
                        if !path.is_empty() {
                            st.workspace.set(PathBuf::from(path));
                        }
                    }
                }
            }
            Ok(json!({
                "protocolVersion": PROTOCOL_VERSION,
                "version": HOST_VERSION,
                "capabilities": [
                    "tools", "sessions", "providers", "secrets", "plugins", "permissions",
                    "scheduled", "artifacts", "plans", "search", "turns", "notifications"
                ]
            }))
        }
        "app.health" => {
            let st = state.lock().await;
            let budget = st.tool_budget.snapshot();
            Ok(json!({
                "ok": true,
                "protocolVersion": PROTOCOL_VERSION,
                "version": HOST_VERSION,
                "uptimeMs": st.uptime_ms(),
                "toolBudget": {
                    "active": budget.active,
                    "queued": budget.queued,
                    "total": budget.total,
                    "shell": budget.shell,
                    "reads": budget.reads,
                    "mutations": budget.mutations,
                    "plugins": budget.plugins
                }
            }))
        }
        "keyboard.setGlobalShortcut" => {
            let binding = params
                .get("binding")
                .and_then(|value| value.as_str())
                .unwrap_or_default();
            let enabled = crate::keyboard::uses_windows_fallback(binding);
            crate::keyboard::set_enabled(enabled);
            Ok(json!({ "enabled": enabled }))
        }
        "app.getVersion" => Ok(json!({
            "name": "asterdesk-host-core",
            "version": HOST_VERSION,
            "protocolVersion": PROTOCOL_VERSION
        })),

        "workspace.get" => {
            let st = state.lock().await;
            Ok(json!({ "workspace": st.workspace.get() }))
        }
        "projects.list" => {
            let st = state.lock().await;
            let projects = st
                .db
                .list_projects()
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "projects": projects }))
        }
        "project.groups.list" => {
            let st = state.lock().await;
            let groups = st
                .db
                .list_project_groups()
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "groups": groups }))
        }
        "project.group.create" => {
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
            let folders = params
                .get("folders")
                .and_then(Value::as_array)
                .ok_or_else(|| rpc_err(1002, "folders required", "INVALID_PARAMS"))?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>();
            let st = state.lock().await;
            let group = st
                .db
                .create_project_group(name, &folders)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "group": group }))
        }
        "project.group.update" => {
            let group_id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
            let folders = params
                .get("folders")
                .and_then(Value::as_array)
                .ok_or_else(|| rpc_err(1002, "folders required", "INVALID_PARAMS"))?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>();
            let st = state.lock().await;
            let group = st
                .db
                .update_project_group(group_id, name, &folders)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "group": group }))
        }
        "project.group.rename" => {
            let id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let group = st
                .db
                .rename_project_group(id, name)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "group": group }))
        }
        "project.group.memory.get" => {
            let id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let memory = st
                .db
                .get_project_group_memory(id)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "memory": memory }))
        }
        "project.group.memory.set" => {
            let id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let entries = params
                .get("entries")
                .ok_or_else(|| rpc_err(1002, "entries required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let memory = st
                .db
                .set_project_group_memory(id, entries)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "memory": memory }))
        }
        "project.group.instructions.get" => {
            let id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let content = st
                .db
                .get_project_group_instructions(id)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "content": content }))
        }
        "project.group.instructions.set" => {
            let id = params
                .get("groupId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "groupId required", "INVALID_PARAMS"))?;
            let content = params
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "content required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let content = st
                .db
                .set_project_group_instructions(id, content)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "content": content }))
        }
        "project.group.context" => {
            let path = params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let context = st
                .db
                .project_group_context_for_path(path)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "context": context }))
        }
        "projects.create" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let id = st
                .db
                .ensure_project(path, false)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let project = st
                .db
                .get_project(id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1000, "project disappeared after creation", "INTERNAL"))?;
            Ok(json!({ "project": project }))
        }

        "projects.remove" => {
            let st = state.lock().await;
            project_remove::remove(&st, &params)
        }
        "project.memory.get" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let memory = st
                .db
                .get_project_memory(path)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "memory": memory }))
        }
        "project.memory.set" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            if let Some(entries) = params.get("entries") {
                let memory = st
                    .db
                    .set_project_memory_entries(path, entries)
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
                return Ok(json!({ "memory": memory }));
            }
            let content = params
                .get("content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "content required", "INVALID_PARAMS"))?;
            let memory = st
                .db
                .set_project_memory(path, content)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "memory": memory }))
        }
        "workspace.set" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            st.hashline.drop_all();
            let ws = st.workspace.set(PathBuf::from(path));
            let pid = st
                .db
                .ensure_project(&ws.path, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            st.db
                .kv_set("app", "currentProjectId", &json!(pid))
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "workspace": ws }))
        }
        "workspace.clear" => {
            let mut st = state.lock().await;
            st.hashline.drop_all();
            st.workspace.clear();
            st.db
                .kv_delete("app", "currentProjectId")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "review.rollback" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let snapshot_id = params
                .get("snapshotId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "snapshotId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let workspace_root = resolve_tool_workspace(&st, session_id)?;
            let outcome = review::rollback_change(
                &st.data_dir,
                session_id,
                snapshot_id,
                workspace_root.as_deref().map(std::path::Path::new),
            )
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            if matches!(outcome.status, "rolledBack" | "alreadyRolledBack") {
                if let Some(root) = workspace_root.as_deref() {
                    let resolved = std::path::Path::new(root).join(&outcome.path);
                    st.hashline.invalidate_path(
                        session_id,
                        &crate::tools::hashline::canonical_key(&resolved),
                    );
                }
                sessions::update_tool_review_state(
                    &st.db,
                    session_id,
                    &outcome.message_id,
                    snapshot_id,
                    "rolledBack",
                )
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            }
            Ok(serde_json::to_value(outcome)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?)
        }

        "sidebarPreferences.load" => {
            let st = state.lock().await;
            let preferences = sidebar_preferences::load(&st.db, params["legacy"].clone())?;
            Ok(
                json!({ "dataDirectory": st.data_dir.to_string_lossy(), "preferences": preferences }),
            )
        }
        "sidebarPreferences.save" => {
            let st = state.lock().await;
            sidebar_preferences::save(&st.db, params["patch"].clone())
        }
        "settings.get" => {
            let st = state.lock().await;
            let stored = st
                .db
                .get_setting("app")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(normalize_settings_value(stored.unwrap_or_else(|| {
                json!({
                    "defaultMode": "agent",
                    "allowSubagents": true,
                    "defaultCommandShell": tools::shell::default_shell_id(),
                    "theme": "dark",
                    "enterToSend": true,
                    "largePasteThreshold": DEFAULT_LARGE_PASTE_THRESHOLD,
                    "contextCompaction": {
                        "enabled": true,
                        "reserveTokens": 16384,
                        "keepRecentTokens": 20000
                    },
                    "onboardingDismissed": false
                })
            })))
        }
        "settings.set" => {
            validate_settings_value(&params)?;
            let mut st = state.lock().await;
            let stored = st
                .db
                .get_setting("app")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let incoming_shell = params.get("defaultCommandShell").and_then(Value::as_str);
            let current_effective_shell = effective_command_shell_id(stored.as_ref());
            if incoming_shell.is_some_and(|shell| current_effective_shell.as_deref() != Some(shell))
            {
                gate_default_command_shell_setting(&st)?;
            }
            let settings = normalize_settings_value(merge_settings_value(stored, params));
            st.db
                .set_setting("app", &settings)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            // Re-pin the marketplace channel in memory. Fetching here would hold
            // the state lock behind a remote timeout, so the renderer triggers
            // `market.refresh` after switching channels.
            let (channel, custom_url) =
                crate::plugins::market_channel_from_settings(Some(&settings));
            st.plugins.set_market_channel(channel, custom_url);
            // A concrete app language pins the plugin display locale here, so a
            // shell that only writes settings still gets localized plugin rows.
            // `auto` is resolved by the shell and pushed through
            // `plugins.setLocale`.
            if let Some(language) = settings.get("language").and_then(Value::as_str) {
                if language != "auto" {
                    st.plugins.set_locale(language);
                }
            }
            crate::network_proxy::apply_from_settings(Some(&settings));
            Ok(json!({ "ok": true }))
        }

        "commandShells.list" => {
            let st = state.lock().await;
            let catalog = command_shell_catalog(&st)?;
            serde_json::to_value(catalog).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }

        "secrets.set" => {
            let secret_ref = params
                .get("secretRef")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "secretRef required", "INVALID_PARAMS"))?;
            let value = params
                .get("value")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "value required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let backend = st
                .secrets
                .set(secret_ref, value)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "backend": backend }))
        }
        "secrets.delete" => {
            let secret_ref = params
                .get("secretRef")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "secretRef required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            st.secrets
                .delete(secret_ref)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "secrets.has" => {
            let secret_ref = params
                .get("secretRef")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "secretRef required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            Ok(json!({ "has": st.secrets.has(secret_ref) }))
        }
        "secrets.getForRuntime" => {
            let secret_ref = params
                .get("secretRef")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "secretRef required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let value = st
                .secrets
                .get(secret_ref)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "value": value }))
        }

        "providers.list" => {
            let include_disabled = params
                .get("includeDisabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let st = state.lock().await;
            let list = providers::list_providers(&st.db, &st.secrets, include_disabled)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "providers": list }))
        }
        "providers.reorder" => {
            let input: providers::ProviderReorderInput = serde_json::from_value(params)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let moved = providers::reorder_providers(&st.db, &st.secrets, input)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            if !moved {
                return Err(rpc_err(
                    1002,
                    "provider or reorder target not found",
                    "INVALID_PARAMS",
                ));
            }
            Ok(json!({ "ok": true }))
        }
        "providers.create" => {
            let input: ProviderCreateInput = serde_json::from_value(params)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let provider =
                providers::create_provider(&st.db, &st.secrets, input).map_err(provider_rpc_err)?;
            Ok(json!({ "provider": provider }))
        }
        "providers.update" => {
            let input: ProviderUpdateInput = serde_json::from_value(params)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let provider =
                providers::update_provider(&st.db, &st.secrets, input).map_err(provider_rpc_err)?;
            Ok(json!({ "provider": provider }))
        }
        "providers.delete" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = providers::delete_provider(&st.db, &st.secrets, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "providers.get" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let provider = providers::get_provider(&st.db, &st.secrets, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "provider": provider }))
        }
        "providers.getSecret" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let value = providers::get_secret_for_provider(&st.db, &st.secrets, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "value": value }))
        }
        // The credential of a plugin-declared provider. `providers.update`
        // refuses that row, so this is the one path that writes the key the
        // declaration asks for without touching the declaration's own fields.
        "providers.setSecret" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let secret_value = params.get("secretValue").and_then(|v| v.as_str());
            let st = state.lock().await;
            let provider = providers::set_provider_secret(&st.db, &st.secrets, id, secret_value)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "provider": provider }))
        }
        "providers.listModels" => {
            let provider_id = params.get("providerId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let models = providers::list_models(&st.db, provider_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "models": models }))
        }
        "providers.cacheModels" => {
            let input: CacheModelsParams = serde_json::from_value(params)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let cached =
                providers::cache_discovered_models(&st.db, &input.provider_id, &input.models)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let models = providers::list_models(&st.db, Some(&input.provider_id))
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "cached": cached, "models": models }))
        }
        "providers.testConnection" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let provider = providers::get_provider(&st.db, &st.secrets, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1007, "provider not found", "NOT_FOUND"))?;
            Ok(json!({
                "ok": provider.has_secret || provider.auth_kind == "none",
                "provider": provider
            }))
        }

        "team.create" => {
            let st = state.lock().await;
            let team = crate::team_conversations::create(
                &st.db,
                crate::team_conversations::CreateInput {
                    title: params
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    project_path: params
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    provider_id: params
                        .get("providerId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    model_id: params
                        .get("modelId")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                },
            )
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "team": team }))
        }
        "team.list" => {
            let st = state.lock().await;
            let teams =
                crate::team_conversations::list(&st.db).map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "teams": teams }))
        }
        "team.get" => {
            let team_id = params
                .get("teamId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "teamId required", "INVALID_PARAMS"))?;
            let after_seq = params.get("afterSeq").and_then(Value::as_i64);
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value as usize);
            let st = state.lock().await;
            let team = crate::team_conversations::get(&st.db, team_id, after_seq, limit)
                .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "team": team }))
        }
        "team.member.add" => {
            let team_id = params
                .get("teamId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "teamId required", "INVALID_PARAMS"))?;
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let member = crate::team_conversations::add_member(
                &st.db,
                team_id,
                session_id,
                name,
                params.get("role").and_then(Value::as_str),
                params.get("parentId").and_then(Value::as_str),
            )
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "member": member }))
        }
        "team.execution.begin" | "team.execution.finish" | "team.execution.handoff" => {
            let st = state.lock().await;
            crate::team_conversations::executions::handle(&st.db, method, &params)
                .map_err(session_collaboration_rpc_err)
        }
        "team.plan.read" | "team.plan.publish" => {
            let source = params
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sourceSessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            if method == "team.plan.read" {
                let version = match params.get("version") {
                    None => None,
                    Some(v) => Some(
                        v.as_u64()
                            .filter(|v| *v > 0)
                            .ok_or_else(|| rpc_err(1002, "invalid version", "INVALID_PARAMS"))?,
                    ),
                };
                return (if version.is_none() {
                    crate::team_conversations::plan::read(&st.db, source)
                } else {
                    crate::team_conversations::plan::read_version(&st.db, source, version)
                })
                .map_err(session_collaboration_rpc_err);
            }
            let turn = params
                .get("sourceTurnId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sourceTurnId required", "INVALID_PARAMS"))?;
            let plugin = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let key = params
                .get("idempotencyKey")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "idempotencyKey required", "INVALID_PARAMS"))?;
            let expected = params
                .get("expectedVersion")
                .and_then(Value::as_u64)
                .filter(|v| *v < 9_007_199_254_740_991)
                .ok_or_else(|| rpc_err(1002, "expectedVersion required", "INVALID_PARAMS"))?;
            let plan = serde_json::from_value(params.get("plan").cloned().unwrap_or(Value::Null))
                .map_err(|_| rpc_err(1002, "invalid plan", "INVALID_PARAMS"))?;
            crate::team_conversations::plan::publish_tracked(
                &st.db,
                plugin,
                source,
                turn,
                expected,
                key,
                plan,
                params
                    .get("trackExecution")
                    .map(|value| {
                        value.as_bool().ok_or_else(|| {
                            rpc_err(1002, "trackExecution must be boolean", "INVALID_PARAMS")
                        })
                    })
                    .transpose()?
                    .unwrap_or(false),
            )
            .map_err(session_collaboration_rpc_err)
        }
        "team.member.create" => {
            let source_session_id = params
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceSessionId required", "INVALID_PARAMS"))?;
            let source_turn_id = params
                .get("sourceTurnId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceTurnId required", "INVALID_PARAMS"))?;
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "name required", "INVALID_PARAMS"))?;
            let role = params
                .get("role")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "role required", "INVALID_PARAMS"))?;
            let instructions = params
                .get("instructions")
                .and_then(Value::as_str)
                .unwrap_or("");
            let idempotency_key = params
                .get("idempotencyKey")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "idempotencyKey required", "INVALID_PARAMS"))?;
            let input = crate::team_conversations::MemberCreateInput {
                source_session_id: source_session_id.to_owned(),
                source_turn_id: source_turn_id.to_owned(),
                name: name.to_owned(),
                role: role.to_owned(),
                instructions: instructions.to_owned(),
                model_key: params
                    .get("modelKey")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                idempotency_key: idempotency_key.to_owned(),
            };
            let st = state.lock().await;
            let receipt = crate::team_conversations::create_member(&st.db, plugin_id, input)
                .map_err(session_collaboration_rpc_err)?;
            Ok(
                json!({ "member": receipt.member, "entry": receipt.entry, "dispatch": receipt.dispatch }),
            )
        }
        "team.member.send" => {
            let source_session_id = params
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceSessionId required", "INVALID_PARAMS"))?;
            let source_turn_id = params
                .get("sourceTurnId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceTurnId required", "INVALID_PARAMS"))?;
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let target_member_id = params
                .get("targetMemberId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "targetMemberId required", "INVALID_PARAMS"))?;
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "text required", "INVALID_PARAMS"))?;
            let key = params
                .get("idempotencyKey")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "idempotencyKey required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let (entry, dispatch) = crate::team_conversations::send_member_message(
                &st.db,
                plugin_id,
                source_session_id,
                source_turn_id,
                target_member_id,
                text,
                key,
            )
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "entry": entry, "dispatch": dispatch }))
        }
        "team.member.update" => {
            let team_id = params
                .get("teamId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "teamId required", "INVALID_PARAMS"))?;
            let source_session_id = params
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceSessionId required", "INVALID_PARAMS"))?;
            let member_id = params
                .get("memberId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "memberId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let member = crate::team_conversations::update_member(
                &st.db,
                team_id,
                source_session_id,
                member_id,
                params.get("name").and_then(Value::as_str),
                params.get("role").and_then(Value::as_str),
                params.get("instructions").and_then(Value::as_str),
            )
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "member": member }))
        }
        "team.message.append" => {
            if params.get("kind").is_some() {
                return Err(rpc_err(
                    1002,
                    "Message kind is assigned by the Host",
                    "INVALID_PARAMS",
                ));
            }
            if params.get("speakerKind").is_some() || params.get("speakerMemberId").is_some() {
                return Err(rpc_err(
                    1003,
                    "Renderer cannot assign a team message speaker",
                    "PERMISSION_DENIED",
                ));
            }
            let team_id = params
                .get("teamId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "teamId required", "INVALID_PARAMS"))?;
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "text required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            if let Some(ids) = params.get("targetMemberIds") {
                let recipients: Vec<String> = serde_json::from_value(ids.clone())
                    .map_err(|_| rpc_err(1002, "Invalid member IDs", "INVALID_PARAMS"))?;
                let key = params
                    .get("idempotencyKey")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let entry =
                    crate::team_conversations::address(&st.db, team_id, text, key, &recipients)
                        .map_err(session_collaboration_rpc_err)?;
                return Ok(json!({ "entry": entry }));
            }
            let entry = crate::team_conversations::append_entry(
                &st.db,
                team_id,
                "message",
                "user",
                None,
                text,
                params.get("idempotencyKey").and_then(Value::as_str),
            )
            .map_err(session_collaboration_rpc_err)?;
            Ok(json!({ "entry": entry }))
        }
        "team.summary.publish" => {
            let team_id = params
                .get("teamId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "teamId required", "INVALID_PARAMS"))?;
            let source_session_id = params
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceSessionId required", "INVALID_PARAMS"))?;
            let source_turn_id = params
                .get("sourceTurnId")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sourceTurnId required", "INVALID_PARAMS"))?;
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "text required", "INVALID_PARAMS"))?;
            let plugin_id = params.get("pluginId").and_then(Value::as_str).unwrap_or("");
            let plan = match params.get("plan") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    serde_json::from_value(value.clone())
                        .map_err(|_| rpc_err(1002, "invalid plan", "INVALID_PARAMS"))?,
                ),
            };
            let expected_version = match params.get("expectedVersion") {
                None => None,
                Some(value) => Some(
                    value
                        .as_u64()
                        .filter(|version| *version < 9_007_199_254_740_991)
                        .ok_or_else(|| {
                            rpc_err(1002, "invalid expectedVersion", "INVALID_PARAMS")
                        })?,
                ),
            };
            let st = state.lock().await;
            crate::team_conversations::publish_summary_with_plan(
                &st.db,
                plugin_id,
                team_id,
                source_session_id,
                source_turn_id,
                text,
                plan,
                expected_version,
                params.get("idempotencyKey").and_then(Value::as_str),
            )
            .map_err(session_collaboration_rpc_err)
        }
        "session.list" => {
            let st = state.lock().await;
            let sessions = sessions::list_sessions(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let team_ids = crate::team_conversations::ids(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .into_iter()
                .collect::<std::collections::HashSet<_>>();
            let mut value = serde_json::to_value(sessions)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            if let Some(items) = value.as_array_mut() {
                for item in items {
                    if item
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| team_ids.contains(id))
                    {
                        item["kind"] = json!("team");
                    }
                }
            }
            Ok(json!({ "sessions": value }))
        }
        "session.exists" => {
            let id = params
                .get("id")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let exists = sessions::session_exists(&st.db, id)
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
            Ok(json!({ "exists": exists }))
        }
        "session.assistant.is" => {
            let id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| {
                    !id.is_empty()
                        && id.trim() == *id
                        && id.len() <= 200
                        && !id.chars().any(char::is_control)
                })
                .ok_or_else(|| rpc_err(1002, "valid sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let is_assistant = crate::assistant_identity::is_assistant(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({"isAssistant": is_assistant}))
        }
        "session.assistant.restart" => {
            let mut st = state.lock().await;
            crate::assistant_identity::restart::restart(&mut st, params)
                .map_err(session_collaboration_rpc_err)
        }
        "session.assistant.register" => {
            let id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            crate::assistant_identity::register(&st.db, id)
                .map_err(|e| rpc_err(1002, e.to_string(), "PERMISSION_DENIED"))?;
            Ok(json!({"registered": true}))
        }
        "session.create" => {
            let fast_mode = fast_mode_param(&params)?.unwrap_or(false);
            let thinking_level = thinking_level_param(&params)?;
            let permission_parent = permission_parent_param(&params)?;
            let st = state.lock().await;
            let permission_mode = if let Some(parent_id) = permission_parent {
                Some(
                    sessions::session_permission_mode(&st.db, &parent_id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "parent session not found", "NOT_FOUND"))?,
                )
            } else {
                None
            };
            let session = sessions::create_session_with_options(
                &st.db,
                sessions::SessionCreateOptions {
                    title: params
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    mode: params
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    provider_id: params
                        .get("providerId")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    model_id: params
                        .get("modelId")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    project_path: params
                        .get("projectPath")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    thinking_level,
                    permission_mode,
                    fast_mode,
                },
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "session": session }))
        }
        "session.fork" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let title = params.get("title").and_then(|v| v.as_str());
            let through_message_id = params.get("throughMessageId").and_then(|v| v.as_str());
            let side_ask_parent = params
                .get("sideAskParent")
                .filter(|value| value.is_object());
            // Validate before writing a child. Omitted options retain the legacy
            // full response; UI callers opt into the same window as session.get.
            let response_options = SESSION_READ_OPTION_KEYS
                .iter()
                .any(|key| params.get(*key).is_some())
                .then(|| session_read_options(&params))
                .transpose()?;
            let st = state.lock().await;
            let session = match sessions::fork_session_through_with_side_ask_options(
                &st.db,
                session_id,
                title,
                through_message_id,
                side_ask_parent,
                response_options,
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                sessions::ForkSessionResult::Created(session) => session,
                sessions::ForkSessionResult::NotFound => {
                    return Err(rpc_err(1007, "session not found", "NOT_FOUND"))
                }
                sessions::ForkSessionResult::Busy => {
                    return Err(rpc_err(1008, "session is running", "CONFLICT"))
                }
            };
            Ok(json!({ "session": session }))
        }
        "session.moveProject" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let project_path = params
                .get("projectPath")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "projectPath required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let session = match sessions::move_session_project(&st.db, session_id, project_path)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                sessions::MoveSessionProjectResult::Moved(session) => session,
                sessions::MoveSessionProjectResult::NotFound => {
                    return Err(rpc_err(1007, "session not found", "NOT_FOUND"))
                }
                sessions::MoveSessionProjectResult::Busy => {
                    return Err(rpc_err(1008, "session is running", "CONFLICT"))
                }
            };
            Ok(json!({ "session": session }))
        }
        "session.getContext" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let usage_only = match params.get("usageOnly") {
                Some(value) => value
                    .as_bool()
                    .ok_or_else(|| rpc_err(1002, "usageOnly must be boolean", "INVALID_PARAMS"))?,
                None => false,
            };
            let st = state.lock().await;
            let session = sessions::get_session_context(&st.db, id)
                .map_err(|e| rpc_err(1003, e.to_string(), "SESSION_GET_FAILED"))?;
            if usage_only {
                return Ok(
                    json!({ "contextTokens": session.as_ref().and_then(sessions::session_context_tokens) }),
                );
            }
            Ok(json!({ "session": session }))
        }
        "session.getMessage" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let message_id = params
                .get("messageId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "messageId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            // Apply the same native transcript-path guard before any file access.
            crate::transcripts::transcript_path(st.db.data_dir(), id)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let message = sessions::get_session_message(&st.db, id, message_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "message": message }))
        }
        // Bounded detail paging. JSON remains the default for existing callers;
        // display projection exposes only the body or tool result to chat viewers.
        // Both projections use Unicode scalar offsets.
        "session.getMessageChunk" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let message_id = params
                .get("messageId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1002, "messageId required", "INVALID_PARAMS"))?;
            let offset = match params.get("offset") {
                None => 0usize,
                Some(value) => value
                    .as_u64()
                    .and_then(|value| usize::try_from(value).ok())
                    .ok_or_else(|| {
                        rpc_err(
                            1002,
                            "offset must be a non-negative integer",
                            "INVALID_PARAMS",
                        )
                    })?,
            };
            let limit = match params.get("limit") {
                None => sessions::MESSAGE_CHUNK_DEFAULT_CHARS,
                Some(value) => value
                    .as_u64()
                    .and_then(|value| usize::try_from(value).ok())
                    .filter(|value| *value > 0)
                    .ok_or_else(|| {
                        rpc_err(1002, "limit must be a positive integer", "INVALID_PARAMS")
                    })?,
            };
            let st = state.lock().await;
            // Apply the same native transcript-path guard before any file access.
            crate::transcripts::transcript_path(st.db.data_dir(), id)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let chunk = match params.get("projection") {
                None => sessions::get_session_message_chunk(&st.db, id, message_id, offset, limit),
                Some(Value::String(projection)) if projection == "json" => {
                    sessions::get_session_message_chunk(&st.db, id, message_id, offset, limit)
                }
                Some(Value::String(projection)) if projection == "display" => {
                    sessions::get_session_message_display_chunk(
                        &st.db, id, message_id, offset, limit,
                    )
                }
                Some(_) => {
                    return Err(rpc_err(
                        1002,
                        "invalid message projection",
                        "INVALID_PARAMS",
                    ))
                }
            }
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let Some(chunk) = chunk else {
                // Unknown session or message: nothing to page.
                return Ok(Value::Null);
            };
            let mut response = json!({ "text": chunk.text });
            if let Some(next) = chunk.next_offset {
                response["nextOffset"] = json!(next);
            }
            Ok(response)
        }
        "session.get" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            if let Some(value) = params.get("summaryOnly") {
                let summary_only = value.as_bool().ok_or_else(|| {
                    rpc_err(1002, "summaryOnly must be boolean", "INVALID_PARAMS")
                })?;
                if summary_only {
                    if SESSION_READ_OPTION_KEYS
                        .iter()
                        .any(|key| params.get(*key).is_some())
                    {
                        return Err(rpc_err(
                            1002,
                            "summaryOnly cannot combine with transcript options",
                            "INVALID_PARAMS",
                        ));
                    }
                    let st = state.lock().await;
                    let session = sessions::get_session_summary(&st.db, id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                    return Ok(json!({ "session": session }));
                }
            }
            let options = session_read_options(&params)?;
            let st = state.lock().await;
            let session = sessions::get_session_with_options(&st.db, id, options)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "session": session }))
        }
        "session.configure" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let mode = params
                .get("mode")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "mode required", "INVALID_PARAMS"))?;
            let thinking_level = thinking_level_param(&params)?;
            let requested_permission_mode = params.get("permissionMode").and_then(|v| v.as_str());
            let mut st = state.lock().await;
            let session = sessions::configure_session_with_fast_mode(
                &st.db,
                id,
                mode,
                params.get("providerId").and_then(|v| v.as_str()),
                params.get("modelId").and_then(|v| v.as_str()),
                thinking_level.as_deref(),
                requested_permission_mode,
                fast_mode_param(&params)?,
            )
            .map_err(|e| {
                let message = e.to_string();
                if message.starts_with("PLAN_") {
                    plan_rpc_err(message)
                } else {
                    rpc_err(1002, message, "INVALID_PARAMS")
                }
            })?
            .ok_or_else(|| rpc_err(1007, "session not found", "NOT_FOUND"))?;
            // A user switching a live session to Full access has already made
            // the decision represented by every currently open permission card.
            // Release those blocked tool calls immediately instead of leaving
            // the UI and runtime on different permission modes until turn end.
            if requested_permission_mode == Some("auto") {
                let request_ids: Vec<String> = st
                    .permissions
                    .pending_requests(Some(id))
                    .into_iter()
                    .map(|pending| pending.request.request_id)
                    .collect();
                for request_id in request_ids {
                    let _ = st.resolve_permission(&request_id, PermissionDecision::AllowOnce);
                }
            }
            let mut result = json!({ "session": session });
            if crate::team_conversations::is_team_leader_session(&st.db, id)
                .map_err(session_collaboration_rpc_err)?
            {
                result["session"]["kind"] = json!("team");
            }
            Ok(result)
        }
        "session.delete" => {
            let started = std::time::Instant::now();
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let lock_wait_ms = started.elapsed().as_millis() as u64;
            if crate::assistant_identity::is_assistant(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            {
                return Err(rpc_err(
                    1008,
                    "Personal assistants cannot be deleted through ordinary session removal",
                    "CONFLICT",
                ));
            }
            let ok = sessions::delete_session(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let cleanup_started = std::time::Instant::now();
            if ok {
                drop_session_side_data(&st, id);
            }
            tracing::info!(
                session_id = id,
                lock_wait_ms,
                side_cleanup_ms = cleanup_started.elapsed().as_millis() as u64,
                total_ms = started.elapsed().as_millis() as u64,
                "session delete rpc timing"
            );
            Ok(json!({ "ok": ok }))
        }
        "session.archive" => {
            let st = state.lock().await;
            sidebar_preferences::archive_session(&st.db, &params)
        }
        "session.rename" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let title = sessions::normalize_session_title(title)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = sessions::rename_session(&st.db, id, &title)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "session.appendMessage" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let message: UiMessage = serde_json::from_value(
                params
                    .get("message")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "message required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let st = state.lock().await;
            sessions::append_message(&st.db, session_id, &message, turn_id.as_deref())
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "session.saveInflightMessage" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let message: UiMessage = serde_json::from_value(
                params
                    .get("message")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "message required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let st = state.lock().await;
            let saved =
                sessions::save_inflight_message(&st.db, session_id, turn_id.as_deref(), &message)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "saved": saved }))
        }
        "session.recoverInflightMessages" => {
            let st = state.lock().await;
            let recovered = sessions::recover_inflight_messages(&st.db, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "count": recovered.len() }))
        }
        "session.setCompactionProgress" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let progress =
                serde_json::from_value(params.get("progress").cloned().unwrap_or(Value::Null))
                    .map_err(|e| {
                        rpc_err(
                            1002,
                            format!("invalid compaction progress: {e}"),
                            "INVALID_PARAMS",
                        )
                    })?;
            let st = state.lock().await;
            sessions::compaction_progress::write(&st.db, session_id, progress)
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({"ok": true}))
        }
        "session.appendCompaction" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let compaction: CompactionRecord = serde_json::from_value(
                params
                    .get("compaction")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "compaction required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            sessions::append_compaction(&st.db, session_id, &compaction)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "session.deleteMessage" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let message_id = params
                .get("messageId")
                .and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "messageId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let deleted =
                sessions::delete_message(&st.db, session_id, message_id).map_err(|error| {
                    let message = error.to_string();
                    if message.starts_with("NOT_FOUND") {
                        rpc_err(1007, message, "NOT_FOUND")
                    } else if message.starts_with("CONFLICT") {
                        rpc_err(1002, message, "CONFLICT")
                    } else if message.starts_with("PERMISSION_DENIED") {
                        rpc_err(1002, message, "PERMISSION_DENIED")
                    } else {
                        rpc_err(1000, message, "INTERNAL")
                    }
                })?;
            Ok(json!({ "ok": true, "deletedCount": deleted }))
        }
        "session.replaceMessages" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            if let Some(value) = params.get("smartStop") {
                if params.get("withdrawLastUserId").is_some() {
                    return Err(rpc_err(
                        1002,
                        "Conflicting transcript mutation modes",
                        "INVALID_PARAMS",
                    ));
                }
                let request: sessions::SmartStopRequest = serde_json::from_value(value.clone())
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
                let st = state.lock().await;
                sessions::smart_stop(&st.db, session_id, &request)
                    .map_err(|e| rpc_err(1002, e.to_string(), "CONFLICT"))?;
                return Ok(json!({ "ok": true }));
            }
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            if let Some(expected) = params.get("withdrawLastUserId").and_then(Value::as_str) {
                sessions::withdraw_assistant_round(&st.db, session_id, expected)
                    .map_err(|e| rpc_err(1002, e.to_string(), "CONFLICT"))?;
            } else {
                sessions::replace_messages(&st.db, session_id, &messages)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            }
            Ok(json!({ "ok": true }))
        }
        "session.truncateFrom" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let from_message_id = params
                .get("fromMessageId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|id| !id.is_empty());
            let truncate_before = params.get("truncateBefore").and_then(|v| v.as_i64());
            let st = state.lock().await;
            let truncated =
                sessions::truncate_from(&st.db, session_id, from_message_id, truncate_before)
                    .map_err(|e| {
                        let message = e.to_string();
                        if message.starts_with("NOT_FOUND") {
                            rpc_err(1007, message, "NOT_FOUND")
                        } else if message.starts_with("INVALID_PARAMS") {
                            rpc_err(1002, message, "INVALID_PARAMS")
                        } else {
                            rpc_err(1000, message, "INTERNAL")
                        }
                    })?;
            serde_json::to_value(truncated).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
        }

        "session.saveRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let make_active = params
                .get("makeActive")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let st = state.lock().await;
            // An explicit index refreshes that revision's payload in place
            // (the branch grew since it was archived); otherwise a new index.
            let revision = match params.get("revisionIndex").and_then(|v| v.as_i64()) {
                Some(revision_index) => sessions::refresh_message_revision(
                    &st.db,
                    session_id,
                    root_user_id,
                    revision_index,
                    &messages,
                ),
                None => sessions::save_message_revision(
                    &st.db,
                    session_id,
                    root_user_id,
                    &messages,
                    make_active,
                ),
            }
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "revision": revision }))
        }
        "session.saveActiveRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let saved = sessions::save_active_branch_revision(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "saved": saved }))
        }
        "session.listRevisions" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let revisions = sessions::list_message_revisions(&st.db, session_id, root_user_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "revisions": revisions }))
        }
        "session.activateRevision" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let root_user_id = params
                .get("rootUserId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "rootUserId required", "INVALID_PARAMS"))?;
            let revision_index = params
                .get("revisionIndex")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| rpc_err(1002, "revisionIndex required", "INVALID_PARAMS"))?;
            let prefix: Vec<UiMessage> =
                serde_json::from_value(params.get("prefix").cloned().unwrap_or_else(|| json!([])))
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let messages = sessions::activate_message_revision(
                &st.db,
                session_id,
                root_user_id,
                revision_index,
                &prefix,
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "messages": messages }))
        }
        "session.getScratchPath" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let path = scratch::session_dir(&st.data_dir, session_id)
                .ok_or_else(|| rpc_err(1002, "invalid session id", "INVALID_PARAMS"))?;
            Ok(json!({ "path": path.to_string_lossy() }))
        }

        "session.import" => {
            let summary: sessions::SessionSummary = serde_json::from_value(
                params
                    .get("session")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "session required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let messages: Vec<UiMessage> = serde_json::from_value(
                params
                    .get("messages")
                    .cloned()
                    .ok_or_else(|| rpc_err(1002, "messages required", "INVALID_PARAMS"))?,
            )
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let imported = sessions::import_session(&st.db, &summary, &messages)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true, "imported": imported, "skipped": !imported }))
        }

        // Plugin sessions are a separate host-owned domain. Electron main is
        // the only caller that can supply pluginId; the plugin process never
        // receives a generic host RPC handle or SQLite access.
        "plugin.session.import" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            if !st.allow_plugin_import(plugin_id, false) {
                return Err(rpc_err(1006, "plugin import rate exceeded", "RATE_LIMITED"));
            }
            let result = plugin_sessions::import(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)?;
            Ok(result)
        }
        "plugin.session.importBatch" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            if !st.allow_plugin_import(plugin_id, true) {
                return Err(rpc_err(
                    1006,
                    "plugin batch import rate exceeded",
                    "RATE_LIMITED",
                ));
            }
            let result = plugin_sessions::import_batch(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)?;
            Ok(result)
        }
        "plugin.session.list" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::list(&st.db, plugin_id, &params).map_err(plugin_session_rpc_err)
        }
        "plugin.session.get" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::get(&st.db, plugin_id, &params).map_err(plugin_session_rpc_err)
        }
        "plugin.session.listMessages" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::list_messages(&st.db, plugin_id, &params)
                .map_err(plugin_session_rpc_err)
        }
        "plugin.session.rename" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            plugin_sessions::rename(&st.db, plugin_id, &params).map_err(plugin_session_rpc_err)
        }
        "plugin.session.delete" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            if !st.allow_plugin_delete(plugin_id) {
                return Err(rpc_err(1006, "plugin delete rate exceeded", "RATE_LIMITED"));
            }
            plugin_sessions::delete(&st.db, plugin_id, &params).map_err(plugin_session_rpc_err)
        }

        // Plugin usage is a read-only facts domain: a keyset page of completed
        // turns from non-deleted sessions, served to plugins that hold
        // `usage.read` (checked in Electron main before dispatch). The payload
        // carries counters and titles — never a message body — and Electron
        // main remains the only caller that can supply pluginId.
        "plugin.usage.listTurns" => {
            let plugin_id = params
                .get("pluginId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "pluginId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let page =
                plugin_usage::list_turns_page(&st.db, &params).map_err(plugin_session_rpc_err)?;
            tracing::debug!(
                method = "plugin.usage.listTurns",
                plugin_id,
                count = page["turns"].as_array().map(Vec::len).unwrap_or(0),
                "plugin usage rpc served"
            );
            Ok(page)
        }

        "session.beginTurn" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let provider = params.get("providerId").and_then(Value::as_str);
            let model = params.get("modelId").and_then(Value::as_str);
            let message_id = params.get("sessionMessageId").and_then(Value::as_str);
            let context = if message_id.is_none() {
                crate::team_conversations::leader_context(&st.db, session_id)
                    .map_err(session_collaboration_rpc_err)?
            } else {
                None
            };
            let turn_id = match message_id {
                Some(message_id) => crate::session_collaboration::begin_turn(
                    &st.db, session_id, message_id, provider, model,
                ),
                None => sessions::begin_turn(&st.db, session_id, provider, model),
            }
            .map_err(session_collaboration_rpc_err)?;
            let mut response = json!({ "turnId": turn_id });
            if let Some(context) = context {
                response["teamContext"] = json!(context);
            }
            Ok(response)
        }
        "session.endTurn" => {
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("completed");
            let st = state.lock().await;
            let result = sessions::end_turn_settling(
                &st.db,
                turn_id,
                status,
                params.get("errorCode").and_then(|v| v.as_str()),
                params.get("usage"),
                params
                    .get("createNotification")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true),
                params
                    .get("recoverInflight")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let mut response = json!({ "ok": result.updated });
            if let Some(notification) = result.notification {
                response["notification"] = json!(notification);
            }
            if let Some(recovered) = result.recovered {
                response["recovered"] = json!(recovered);
            }
            Ok(response)
        }

        // The Host-owned turn queue (D375 / ADR 0213). Entries are durable so
        // a restart restores them in order; the Agent Host decides when one
        // starts, never the store.
        "session.queuePush" => {
            let input: turn_queue::QueuedTurnInput = serde_json::from_value(params.clone())
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let st = state.lock().await;
            // This private host-core RPC is called by trusted adapters, not RACP input.
            let limit = params
                .get("maxPerSession")
                .and_then(|v| v.as_i64())
                .unwrap_or(turn_queue::MAX_QUEUED_TURNS_PER_SESSION);
            if !(0..=100).contains(&limit) {
                return Err(rpc_err(1002, "invalid queue capacity", "INVALID_PARAMS"));
            }
            let entry = turn_queue::push_with_limit(&st.db, input, limit).map_err(|e| {
                let message = e.to_string();
                if message == "QUEUE_FULL" {
                    rpc_err(1008, message, "AGENT_BUSY")
                } else if message == "IDEMPOTENCY_CONFLICT" {
                    rpc_err(1008, message, "IDEMPOTENCY_CONFLICT")
                } else if message.starts_with("session not found") {
                    rpc_err(1007, message, "SESSION_NOT_FOUND")
                } else {
                    rpc_err(1000, message, "INTERNAL")
                }
            })?;
            Ok(json!({ "entry": entry }))
        }
        "session.queueList" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let entries = turn_queue::list(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "entries": entries }))
        }
        "session.queueEditText" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "missing id", "INVALID_PARAMS"))?;
            let content = params
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "missing content", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let updated = turn_queue::edit_text(&st.db, id, content)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(serde_json::json!({"updated": updated}))
        }
        "session.queueRemove" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let removed = turn_queue::remove(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "removed": removed }))
        }
        "session.queuePrioritize" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let entry = turn_queue::prioritize(&st.db, id)
                .map_err(|e| {
                    let message = e.to_string();
                    if message == "ALREADY_PRIORITIZED" {
                        rpc_err(1008, message, "CONFLICT")
                    } else {
                        rpc_err(1000, message, "INTERNAL")
                    }
                })?
                .ok_or_else(|| rpc_err(1007, "queue entry not found", "NOT_FOUND"))?;
            Ok(json!({ "entry": entry }))
        }
        "session.queueReorder" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            if let Some(destination) = params.get("direction").filter(|v| v.is_object()) {
                let session_id = destination
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
                let target_id = destination
                    .get("targetId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| rpc_err(1002, "targetId required", "INVALID_PARAMS"))?;
                let after = match destination.get("placement").and_then(|v| v.as_str()) {
                    Some("before") => false,
                    Some("after") => true,
                    _ => return Err(rpc_err(1002, "invalid placement", "INVALID_PARAMS")),
                };
                let st = state.lock().await;
                let moved = turn_queue::reorder_to(&st.db, session_id, id, target_id, after)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                return Ok(json!({ "moved": moved }));
            }
            let direction = params
                .get("direction")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "direction required", "INVALID_PARAMS"))?;
            let direction = match direction {
                "up" => turn_queue::ReorderDirection::Up,
                "down" => turn_queue::ReorderDirection::Down,
                other => {
                    return Err(rpc_err(
                        1002,
                        format!("unknown direction: {other}"),
                        "INVALID_PARAMS",
                    ))
                }
            };
            let st = state.lock().await;
            let moved = turn_queue::reorder(&st.db, id, direction)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "moved": moved }))
        }

        "notification.list" => {
            let unread_only = params
                .get("unreadOnly")
                .and_then(|value| value.as_bool())
                .unwrap_or(false);
            let limit = params
                .get("limit")
                .and_then(|value| value.as_i64())
                .unwrap_or(crate::db::NOTIFICATION_KEEP);
            let st = state.lock().await;
            let (notifications, unread_count) = notifications::list(&st.db, unread_only, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({
                "notifications": notifications,
                "unreadCount": unread_count
            }))
        }
        "notification.markRead" => {
            let id = params
                .get("id")
                .and_then(|value| value.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = notifications::mark_read(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "notification.markAllRead" => {
            let st = state.lock().await;
            notifications::mark_all_read(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }
        "notification.clear" => {
            let st = state.lock().await;
            notifications::clear(&st.db).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }

        "search.sessions" => {
            let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
            if query.chars().count() > 500 {
                return Err(rpc_err(
                    1001,
                    "query exceeds 500 characters",
                    "INVALID_ARGUMENT",
                ));
            }
            let offset = params.get("offset").and_then(|v| v.as_i64()).unwrap_or(0);
            let st = state.lock().await;
            let page = crate::session_search::search(&st.db, query, offset)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!(page))
        }
        "search.context" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let message_id = params
                .get("messageId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let query = params.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let direction = params
                .get("direction")
                .and_then(|v| v.as_str())
                .unwrap_or("around");
            if session_id.is_empty()
                || message_id.is_empty()
                || query.chars().count() > 500
                || !matches!(direction, "around" | "before" | "after")
            {
                return Err(rpc_err(1001, "invalid search context", "INVALID_ARGUMENT"));
            }
            let st = state.lock().await;
            let context =
                crate::session_search::context(&st.db, session_id, message_id, direction, query)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .ok_or_else(|| rpc_err(1007, "message not found", "NOT_FOUND"))?;
            Ok(json!(context))
        }

        "search.query" => {
            let query = params
                .get("query")
                .or_else(|| params.get("q"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let limit = params.get("limit").and_then(|v| v.as_i64()).unwrap_or(20);
            let st = state.lock().await;
            let hits = sessions::search_messages(&st.db, query, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "hits": hits }))
        }

        "stats.getTokenUsageHistory" => {
            let bucket = params
                .get("bucket")
                .and_then(|v| v.as_str())
                .unwrap_or("day");

            let st = state.lock().await;
            let history = sessions::get_token_usage_history(
                &st.db,
                params.get("startDate").and_then(|v| v.as_i64()),
                params.get("endDate").and_then(|v| v.as_i64()),
                bucket,
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(history)
        }

        "artifacts.list" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let limit = params.get("limit").and_then(|v| v.as_i64()).unwrap_or(200);
            let st = state.lock().await;
            let artifacts = artifacts::list(&st.db, session_id, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "artifacts": artifacts }))
        }

        "plans.pending" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let (pending, checkpoint, planning_state, kind) = {
                let crate::state::AppState { db, plans, .. } = &*st;
                let pending = plans
                    .pending_for_session(db, session_id)
                    .map_err(plan_rpc_err)?;
                let checkpoint = session_id
                    .map(|id| plans.checkpoint_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                let planning_state = session_id
                    .map(|id| plans.state_for_session(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?;
                // The session's own mode names the contract being authored even
                // when no proposal exists yet (Plan/Goal `planning`).
                let kind = session_id
                    .map(|id| plans.active_kind(db, id))
                    .transpose()
                    .map_err(plan_rpc_err)?
                    .flatten();
                (pending, checkpoint, planning_state, kind)
            };
            Ok(json!({
                "plans": pending,
                "checkpoint": checkpoint,
                "state": planning_state,
                "kind": kind
            }))
        }
        "plans.enter" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|id| id.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            // Older sidecars only knew Plan; absent means Plan (D198).
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let planning_state = {
                let crate::state::AppState { db, plans, .. } = &*st;
                plans
                    .enter(db, session_id, turn_id, tool_call_id, kind)
                    .map_err(plan_rpc_err)?;
                plans
                    .state_for_session(db, session_id)
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "state": planning_state,
                    "kind": kind,
                }),
            )
            .await;
            Ok(json!({ "ok": true, "state": planning_state, "kind": kind }))
        }
        "plans.submit" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let title = params
                .get("title")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "title required", "INVALID_PARAMS"))?;
            let markdown = params
                .get("markdown")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "markdown required", "INVALID_PARAMS"))?;
            let question = params
                .get("question")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "question required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or(plans::KIND_PLAN);
            let kind = plans::normalize_kind(kind)
                .ok_or_else(|| rpc_err(1002, "kind must be 'plan' or 'goal'", "INVALID_PARAMS"))?;
            let (proposal, automatic_resolution) = {
                let guard = state.lock().await;
                let st = &*guard;
                let workspace = resolve_plan_workspace(st, session_id)?;
                let proposal = st
                    .plans
                    .submit(
                        &st.db,
                        crate::plans::PlanSubmitParams {
                            workspace_root: &workspace,
                            session_id,
                            turn_id,
                            tool_call_id,
                            kind,
                            title,
                            markdown,
                            question,
                        },
                    )
                    .map_err(plan_rpc_err)?;
                let session_permission_mode = sessions::session_permission_mode(&st.db, session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .filter(|mode| mode != "inherit");
                let effective_permission_mode = session_permission_mode
                    .or_else(|| {
                        st.db
                            .get_setting("app")
                            .ok()
                            .flatten()
                            .and_then(|settings| {
                                settings
                                    .get("defaultPermissionMode")
                                    .and_then(|value| value.as_str())
                                    .filter(|mode| {
                                        sessions::is_valid_permission_mode(mode)
                                            && *mode != "inherit"
                                    })
                                    .map(str::to_string)
                            })
                    })
                    .unwrap_or_else(|| "ask".into());
                let automatic_resolution =
                    if kind == plans::KIND_GOAL && effective_permission_mode == "auto" {
                        Some(
                            st.plans
                                .resolve(
                                    &st.db,
                                    crate::plans::PlanResolveParams {
                                        workspace_root: Some(&workspace),
                                        proposal_id: &proposal.id,
                                        session_id,
                                        turn_id,
                                        tool_call_id,
                                        version: Some(proposal.version),
                                        action: "approve",
                                        target_permission_mode: Some("auto"),
                                    },
                                )
                                .map_err(plan_rpc_err)?,
                        )
                    } else {
                        None
                    };
                (proposal, automatic_resolution)
            };
            if let Some(resolution) = automatic_resolution {
                emit_notification(
                    &tx,
                    "plans.changed",
                    json!({
                        "sessionId": resolution.proposal.session_id,
                        "state": "inactive",
                        "kind": resolution.proposal.kind,
                        "proposalId": resolution.proposal.id,
                        "proposal": resolution.proposal,
                        "action": resolution.action,
                        "targetPermissionMode": resolution.target_permission_mode,
                        "execution": resolution.execution,
                        "automatic": true
                    }),
                )
                .await;
                return Ok(json!({
                    "status": "approved",
                    "proposal": resolution.proposal,
                    "execution": resolution.execution
                }));
            }
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": session_id,
                    "state": "awaiting_approval",
                    "kind": proposal.kind,
                    "proposalId": proposal.id,
                    "proposal": proposal
                }),
            )
            .await;
            Ok(json!({ "status": "pending", "proposal": proposal }))
        }
        "plans.resolve" => {
            let proposal_id = params
                .get("proposalId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "proposalId required", "INVALID_PARAMS"))?;
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let action = params.get("action").and_then(|v| v.as_str()).unwrap_or("");
            let version = params.get("version").and_then(|v| v.as_i64());
            let target = params.get("targetPermissionMode").and_then(|v| v.as_str());
            let resolution = {
                let guard = state.lock().await;
                let st = &*guard;
                let workspace = if action == "approve" {
                    resolve_plan_workspace_if_available(st, session_id)?
                } else {
                    None
                };
                st.plans
                    .resolve(
                        &st.db,
                        crate::plans::PlanResolveParams {
                            workspace_root: workspace.as_deref(),
                            proposal_id,
                            session_id,
                            turn_id,
                            tool_call_id,
                            version,
                            action,
                            target_permission_mode: target,
                        },
                    )
                    .map_err(plan_rpc_err)?
            };
            let state_name = if resolution.status == plans::STATUS_APPROVED {
                "inactive"
            } else {
                "planning"
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": resolution.proposal.session_id,
                    "state": state_name,
                    "kind": resolution.proposal.kind,
                    "proposalId": resolution.proposal.id,
                    "proposal": resolution.proposal,
                    "action": resolution.action,
                    "targetPermissionMode": resolution.target_permission_mode,
                    "execution": resolution.execution
                }),
            )
            .await;
            Ok(json!({
                "ok": true,
                "proposal": resolution.proposal,
                "state": state_name,
                "action": resolution.action,
                "targetPermissionMode": resolution.target_permission_mode,
                "execution": resolution.execution
            }))
        }
        "plans.queuedExecutions" => {
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            let executions = st
                .plans
                .queued_executions(&st.db, session_id)
                .map_err(plan_rpc_err)?;
            Ok(json!({ "executions": executions }))
        }
        "plans.claimExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let execution = {
                let st = state.lock().await;
                st.plans
                    .claim_execution(&st.db, execution_id)
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                }),
            )
            .await;
            Ok(json!({ "execution": execution }))
        }
        "plans.goalProgress" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let progress = {
                let st = state.lock().await;
                if let Some(attempt) = params.get("attempt").and_then(|v| v.as_i64()) {
                    st.plans
                        .record_goal_progress(
                            &st.db,
                            execution_id,
                            params.get("turnId").and_then(|v| v.as_str()).unwrap_or(""),
                            attempt,
                            params.get("outcome").and_then(|v| v.as_str()).unwrap_or(""),
                            params.get("checkpoint").cloned().unwrap_or(Value::Null),
                        )
                        .map_err(plan_rpc_err)?
                } else {
                    st.plans
                        .goal_progress(&st.db, execution_id)
                        .map_err(plan_rpc_err)?
                }
            };
            Ok(progress)
        }
        "plans.claimGoalContinuation" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let turn_id = params
                .get("turnId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "turnId required", "INVALID_PARAMS"))?;
            let attempt = params
                .get("attempt")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| rpc_err(1002, "attempt required", "INVALID_PARAMS"))?;
            let claim = {
                let st = state.lock().await;
                st.plans
                    .claim_goal_continuation(&st.db, execution_id, turn_id, attempt)
                    .map_err(plan_rpc_err)?
            };
            Ok(claim)
        }
        "plans.recordGoalCompletion" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let criteria = params.get("criteria").cloned().unwrap_or(Value::Null);
            let summary = params.get("summary").and_then(|v| v.as_str()).unwrap_or("");
            let execution = {
                let st = state.lock().await;
                st.plans
                    .record_goal_completion(&st.db, execution_id, criteria, summary)
                    .map_err(plan_rpc_err)?
            };
            Ok(json!({ "execution": execution }))
        }
        "plans.finishExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "status required", "INVALID_PARAMS"))?;
            let execution = {
                let st = state.lock().await;
                st.plans
                    .finish_execution(
                        &st.db,
                        execution_id,
                        status,
                        params.get("errorCode").and_then(|v| v.as_str()),
                    )
                    .map_err(plan_rpc_err)?
            };
            emit_notification(
                &tx,
                "plans.changed",
                json!({
                    "sessionId": execution.session_id,
                    "proposalId": execution.proposal_id,
                    "state": "inactive",
                    "kind": execution.kind,
                    "execution": execution,
                }),
            )
            .await;
            Ok(json!({ "execution": execution }))
        }
        "plans.abort" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let (changed, kind) = {
                let st = state.lock().await;
                let changed = st
                    .plans
                    .abort_session(&st.db, session_id)
                    .map_err(plan_rpc_err)?;
                // Only a session that still exists can name the contract it
                // returns to, and only such a session can have changed here.
                let kind = if changed {
                    st.plans
                        .active_kind(&st.db, session_id)
                        .map_err(plan_rpc_err)?
                } else {
                    None
                };
                (changed, kind)
            };
            if changed {
                emit_notification(
                    &tx,
                    "plans.changed",
                    json!({ "sessionId": session_id, "state": "planning", "kind": kind }),
                )
                .await;
            }
            Ok(json!({ "ok": true, "changed": changed }))
        }

        "scheduled.list" => {
            let st = state.lock().await;
            let tasks = scheduled::list_tasks(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "tasks": tasks }))
        }
        "scheduled.create" => {
            let st = state.lock().await;
            let task = scheduled::create_task(&st.db, &params)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "task": task }))
        }
        "scheduled.update" => {
            let st = state.lock().await;
            let task = scheduled::update_task(&st.db, &params)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
            Ok(json!({ "task": task }))
        }
        "scheduled.delete" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let ok = scheduled::delete_task(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "scheduled.import" => {
            let tasks = params
                .get("tasks")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let st = state.lock().await;
            let imported = scheduled::import_tasks(&st.db, &tasks)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "imported": imported }))
        }
        "scheduled.run" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let task = scheduled::get_task(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
            // Both contract modes need a human to approve their proposal (D198),
            // so neither can run unattended.
            if sessions::is_contract_mode(&task.mode) {
                return Err(plan_rpc_err("PLAN_REQUIRES_INTERACTIVE_SESSION"));
            }
            let settings = st
                .db
                .get_setting("app")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .unwrap_or_else(|| json!({}));
            let session = sessions::create_session(
                &st.db,
                Some(task.title.clone()),
                Some("agent".into()),
                settings
                    .get("defaultProviderId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                settings
                    .get("defaultModelId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                st.workspace.get().map(|w| w.path),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let run_id = match scheduled::begin_run(&st.db, id, Some(&session.id)) {
                Ok(run_id) => run_id,
                Err(error) => {
                    let _ = sessions::delete_session(&st.db, &session.id);
                    return Err(rpc_err(1000, error.to_string(), "INTERNAL"));
                }
            };
            let task = scheduled::get_task(&st.db, id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .unwrap_or(task);
            Ok(json!({
                "sessionId": session.id,
                "prompt": task.prompt,
                "task": task,
                "runId": run_id
            }))
        }
        "scheduled.finishRun" => {
            let run_id = params
                .get("runId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "runId required", "INVALID_PARAMS"))?;
            let status = params
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("completed");
            let st = state.lock().await;
            let ok = scheduled::finish_run(
                &st.db,
                run_id,
                status,
                params.get("errorCode").and_then(|v| v.as_str()),
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": ok }))
        }
        "scheduled.listRuns" => {
            let task_id = params.get("taskId").and_then(|v| v.as_str());
            let limit = params.get("limit").and_then(|v| v.as_i64()).unwrap_or(50);
            let st = state.lock().await;
            let runs = scheduled::list_runs(&st.db, task_id, limit)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "runs": runs }))
        }

        "memory.profile.prepare" | "memory.profile.submit" => {
            let st = state.lock().await;
            st.db
                .profile_digest(&params, method == "memory.profile.submit")
                .map_err(|e| rpc_err(1003, e.to_string(), "MEMORY_MANAGEMENT_FAILED"))
        }
        "memory.manage" => {
            let st = state.lock().await;
            st.db
                .memory_manage(&params)
                .map_err(|e| rpc_err(1003, e.to_string(), "MEMORY_MANAGEMENT_FAILED"))
        }
        "memory.assistantSessions" => {
            let st = state.lock().await;
            st.db
                .assistant_session_summaries(
                    params
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    &params,
                )
                .map_err(|e| rpc_err(1002, e.to_string(), "PERMISSION_DENIED"))
        }
        "memory.assistantProjectPulse" => {
            let st = state.lock().await;
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let project_path = params
                .get("projectPath")
                .and_then(Value::as_str)
                .unwrap_or("");
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(15) as usize;
            st.db
                .assistant_project_pulse_memories(session_id, project_path, limit)
                .map_err(|e| rpc_err(1002, e.to_string(), "PERMISSION_DENIED"))
        }
        "memory.settings.get" => {
            let st = state.lock().await;
            let settings = st
                .db
                .get_setting("activeMemory")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .unwrap_or(json!({"enabled": false, "sessionIds": []}));
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let active = st
                .db
                .active_memory_allowed(session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let mut result = json!({"enabled": settings.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                "sessionIds": settings.get("sessionIds").cloned().unwrap_or(json!([])), "active": active,
                "profileDigest": settings["profileDigest"] == true,
                "assistantEnabled": settings.get("assistantEnabled").and_then(Value::as_bool).unwrap_or(true),
                "assistantCrossProjectRead": settings.get("assistantCrossProjectRead").and_then(Value::as_bool).unwrap_or(false),
                "assistant": crate::assistant_identity::is_assistant(&st.db, session_id).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?});
            if active && params.get("includeDirectory").and_then(Value::as_bool) == Some(true) {
                result["directory"] = st
                    .db
                    .active_memory_directory(session_id, None, None, 0, 6)
                    .map_err(|e| rpc_err(-32602, e.to_string(), "INVALID_PARAMS"))?;
            }
            Ok(result)
        }
        "memory.settings.set" => {
            let st = state.lock().await;
            // Each caller submits only the fields it owns. Absent fields keep
            // their stored value, so a settings card cannot resurrect a pause
            // and a dialog cannot drop another conversation's enrollment.
            let patch_enabled =
                match params.get("enabled") {
                    Some(value) => Some(value.as_bool().ok_or_else(|| {
                        rpc_err(-32602, "enabled must be boolean", "INVALID_PARAMS")
                    })?),
                    None => None,
                };
            let patch_ids = match params.get("sessionIds") {
                Some(value) => Some(value.as_array().ok_or_else(|| {
                    rpc_err(-32602, "sessionIds must be an array", "INVALID_PARAMS")
                })?),
                None => None,
            };
            // A conversation dialog owns one membership, not the whole list.
            let patch_enrollment = match params.get("sessionEnrollment") {
                Some(value) => {
                    let invalid = || {
                        rpc_err(
                            -32602,
                            "sessionEnrollment must be {id, enrolled}",
                            "INVALID_PARAMS",
                        )
                    };
                    let object = value.as_object().ok_or_else(invalid)?;
                    let id = object
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?;
                    let enrolled = object
                        .get("enrolled")
                        .and_then(Value::as_bool)
                        .ok_or_else(invalid)?;
                    Some((id, enrolled))
                }
                None => None,
            };
            if patch_ids.is_some() && patch_enrollment.is_some() {
                return Err(rpc_err(
                    -32602,
                    "provide either sessionIds or sessionEnrollment",
                    "INVALID_PARAMS",
                ));
            }
            let touches_assistant = params.get("profileDigest").is_some()
                || params.get("assistantEnabled").is_some()
                || params.get("assistantCrossProjectRead").is_some();
            if patch_enabled.is_none()
                && patch_ids.is_none()
                && patch_enrollment.is_none()
                && !touches_assistant
            {
                return Err(rpc_err(
                    -32602,
                    "no memory setting field was provided",
                    "INVALID_PARAMS",
                ));
            }
            let previous = st
                .db
                .get_setting("activeMemory")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let previous_ids = previous
                .as_ref()
                .and_then(|value| value.get("sessionIds"))
                .and_then(Value::as_array);
            let mut session_ids = Vec::new();
            if let Some(ids) = patch_ids {
                if ids.len() > 100 {
                    return Err(rpc_err(
                        -32602,
                        "at most 100 test sessions",
                        "INVALID_PARAMS",
                    ));
                }
                for id in ids {
                    let id = id
                        .as_str()
                        .ok_or_else(|| rpc_err(-32602, "invalid session id", "INVALID_PARAMS"))?;
                    if !sessions::session_exists(&st.db, id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    {
                        // Deleting a session must not prevent all future settings
                        // changes. Only prune already-authorized stale ids; reject
                        // unknown new ids.
                        if previous_ids
                            .is_some_and(|ids| ids.iter().any(|value| value.as_str() == Some(id)))
                        {
                            continue;
                        }
                        return Err(rpc_err(
                            -32602,
                            "test session does not exist",
                            "INVALID_PARAMS",
                        ));
                    }
                    if !session_ids.contains(&id) {
                        session_ids.push(id);
                    }
                }
            } else if let Some((id, enrolled)) = patch_enrollment {
                // Apply one membership change to the stored list so a second
                // dialog cannot resurrect a conversation this one removed.
                if let Some(values) = previous_ids {
                    for value in values {
                        if let Some(existing) = value.as_str() {
                            if !session_ids.contains(&existing) {
                                session_ids.push(existing);
                            }
                        }
                    }
                }
                if enrolled {
                    if !sessions::session_exists(&st.db, id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    {
                        return Err(rpc_err(
                            -32602,
                            "test session does not exist",
                            "INVALID_PARAMS",
                        ));
                    }
                    if !session_ids.contains(&id) {
                        // Same ceiling as a list replacement; re-enrolling a
                        // member stays idempotent and removal stays unguarded.
                        if session_ids.len() >= 100 {
                            return Err(rpc_err(
                                -32602,
                                "at most 100 test sessions",
                                "INVALID_PARAMS",
                            ));
                        }
                        session_ids.push(id);
                    }
                } else {
                    session_ids.retain(|existing| *existing != id);
                }
            } else if let Some(values) = previous_ids {
                for value in values {
                    if let Some(id) = value.as_str() {
                        if !session_ids.contains(&id) {
                            session_ids.push(id);
                        }
                    }
                }
            }
            let enabled = patch_enabled.unwrap_or_else(|| {
                previous
                    .as_ref()
                    .and_then(|value| value.get("enabled"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            });
            let assistant_enabled = match params.get("assistantEnabled") {
                Some(value) => value.as_bool().ok_or_else(|| {
                    rpc_err(-32602, "assistantEnabled must be boolean", "INVALID_PARAMS")
                })?,
                None => previous
                    .as_ref()
                    .and_then(|value| value.get("assistantEnabled"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            };
            let cross_project_read = match params.get("assistantCrossProjectRead") {
                Some(value) => value.as_bool().ok_or_else(|| {
                    rpc_err(
                        -32602,
                        "assistantCrossProjectRead must be boolean",
                        "INVALID_PARAMS",
                    )
                })?,
                None => previous
                    .as_ref()
                    .and_then(|v| v.get("assistantCrossProjectRead"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            };
            let old = previous.as_ref().unwrap_or(&Value::Null);
            let digest = match params.get("profileDigest") {
                Some(v) => v.as_bool().ok_or_else(|| {
                    rpc_err(-32602, "profileDigest must be boolean", "INVALID_PARAMS")
                })?,
                None => old["profileDigest"] == true,
            } && assistant_enabled;
            let mut value = json!({"enabled": enabled, "sessionIds": session_ids, "assistantEnabled": assistant_enabled, "assistantCrossProjectRead": cross_project_read});
            if digest {
                value["profileDigest"] = json!(true);
                value["profileDigestSince"] = json!(old["profileDigestSince"]
                    .as_i64()
                    .filter(|_| old["profileDigest"] == true)
                    .unwrap_or_else(crate::db::now_ms));
            }
            st.db
                .set_setting("activeMemory", &value)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(value)
        }
        "memory.list" | "memory.search" | "memory.get" | "memory.save" | "memory.update"
        | "memory.forget" | "memory.restore" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let requested_scope = params
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("project");
            let st = state.lock().await;
            let project_path = if session_id.is_empty() {
                None
            } else {
                st.db
                    .memory_project_path(session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            };
            let scope_key = match requested_scope {
                "daily" => crate::db::daily_memory_key(
                    project_path.as_deref(),
                    params.get("date").and_then(Value::as_str),
                )
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?,
                "global" => String::new(),
                "session" => session_id.to_string(),
                "project" => project_path
                    .and_then(|path| crate::db::canonical_project_path(&path))
                    .ok_or_else(|| {
                        rpc_err(
                            1002,
                            "project scope requires a session project",
                            "INVALID_PARAMS",
                        )
                    })?,
                _ => return Err(rpc_err(1002, "invalid memory scope", "INVALID_PARAMS")),
            };
            let result = match method {
                "memory.list" => {
                    json!({ "memories": st.db.memory_list(requested_scope, &scope_key, params.get("includeDeleted").and_then(|v| v.as_bool()).unwrap_or(false), params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))? })
                }
                "memory.search" => {
                    json!({ "memories": st.db.memory_search(params.get("query").and_then(|v| v.as_str()).unwrap_or(""), requested_scope, &scope_key, params.get("includeGlobal").and_then(|v| v.as_bool()).unwrap_or(true), params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))? })
                }
                "memory.get" => {
                    let id = params
                        .get("id")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
                    let record = st
                        .db
                        .memory_get(
                            id,
                            params
                                .get("includeDeleted")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        )
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "memory not found", "NOT_FOUND"))?;
                    if record.scope != requested_scope || record.scope_key != scope_key {
                        return Err(rpc_err(
                            1003,
                            "memory does not belong to this scope",
                            "FORBIDDEN",
                        ));
                    }
                    json!({ "memory": record })
                }
                "memory.save" => {
                    json!({ "memory": st.db.memory_save(params.get("id").and_then(|v| v.as_str()), requested_scope, &scope_key, params.get("title").and_then(|v| v.as_str()).unwrap_or(""), params.get("content").and_then(|v| v.as_str()).unwrap_or(""), params.get("kind").and_then(|v| v.as_str()).unwrap_or("fact"), "user", params.get("confidence").and_then(|v| v.as_f64()), params.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false)).map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))? })
                }
                "memory.update" => {
                    let id = params
                        .get("id")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
                    let current = st
                        .db
                        .memory_get(id, false)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "memory not found", "NOT_FOUND"))?;
                    if current.scope != requested_scope || current.scope_key != scope_key {
                        return Err(rpc_err(
                            1003,
                            "memory does not belong to this scope",
                            "FORBIDDEN",
                        ));
                    }
                    json!({ "memory": st.db.memory_update(id, params.get("expectedRevision").and_then(|v| v.as_i64()), params.get("title").and_then(|v| v.as_str()), params.get("content").and_then(|v| v.as_str()), params.get("kind").and_then(|v| v.as_str()), if params.get("confidence").is_some() { Some(params.get("confidence").and_then(|v| v.as_f64())) } else { None }, params.get("pinned").and_then(|v| v.as_bool())).map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))? })
                }
                "memory.forget" => {
                    let id = params
                        .get("id")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
                    let current = st
                        .db
                        .memory_get(id, false)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "memory not found", "NOT_FOUND"))?;
                    if current.scope != requested_scope || current.scope_key != scope_key {
                        return Err(rpc_err(
                            1003,
                            "memory does not belong to this scope",
                            "FORBIDDEN",
                        ));
                    }
                    json!({ "forgotten": st.db.memory_forget(id).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))? })
                }
                "memory.restore" => {
                    let id = params
                        .get("id")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
                    let current = st
                        .db
                        .memory_get(id, true)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .ok_or_else(|| rpc_err(1007, "memory not found", "NOT_FOUND"))?;
                    if current.scope != requested_scope || current.scope_key != scope_key {
                        return Err(rpc_err(
                            1003,
                            "memory does not belong to this scope",
                            "FORBIDDEN",
                        ));
                    }
                    json!({ "memory": st.db.memory_restore(id).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))? })
                }
                _ => unreachable!(),
            };
            if requested_scope == "project" {
                st.db
                    .memory_sync_project_markdown(&scope_key)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            }
            Ok(result)
        }
        "memory.autoSave" => Err(rpc_err(
            -32602,
            "Implicit extraction is disabled; use authorized memory tools",
            "INVALID_PARAMS",
        )),
        "memory.candidate.create" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let scope = params
                .get("scope")
                .and_then(|v| v.as_str())
                .unwrap_or("global");
            let st = state.lock().await;
            st.db
                .require_active_memory(session_id)
                .map_err(|e| rpc_err(1003, e.to_string(), "FORBIDDEN"))?;
            let project_path = st
                .db
                .memory_project_path(session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let scope_key = match scope {
                "global" => String::new(),
                "session" => session_id.to_string(),
                "project" => project_path
                    .as_deref()
                    .and_then(crate::db::canonical_project_path)
                    .ok_or_else(|| {
                        rpc_err(
                            1002,
                            "project scope requires a session project",
                            "INVALID_PARAMS",
                        )
                    })?,
                _ => return Err(rpc_err(1002, "invalid memory scope", "INVALID_PARAMS")),
            };
            let candidate = st
                .db
                .memory_candidate_create(
                    session_id,
                    scope,
                    &scope_key,
                    params.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                    params.get("content").and_then(|v| v.as_str()).unwrap_or(""),
                    params
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("fact"),
                    params
                        .get("source")
                        .and_then(|v| v.as_str())
                        .unwrap_or("runtime"),
                    params.get("confidence").and_then(|v| v.as_f64()),
                )
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            Ok(json!({ "candidate": candidate }))
        }
        "memory.candidate.list" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let st = state.lock().await;
            let candidates = st
                .db
                .memory_candidate_list(
                    session_id,
                    params.get("scope").and_then(|v| v.as_str()),
                    params
                        .get("includeResolved")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize,
                )
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "candidates": candidates }))
        }
        "memory.candidate.accept" | "memory.candidate.reject" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let existing = st
                .db
                .memory_candidate_get(id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .ok_or_else(|| rpc_err(1007, "memory candidate not found", "NOT_FOUND"))?;
            if existing.session_id != session_id {
                return Err(rpc_err(
                    1003,
                    "memory candidate does not belong to this session",
                    "FORBIDDEN",
                ));
            }
            let scope_key = match existing.scope.as_str() {
                "global" => String::new(),
                "session" => session_id.to_string(),
                "project" => st
                    .db
                    .memory_project_path(session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .and_then(|path| crate::db::canonical_project_path(&path))
                    .ok_or_else(|| {
                        rpc_err(
                            1002,
                            "project scope requires a session project",
                            "INVALID_PARAMS",
                        )
                    })?,
                _ => return Err(rpc_err(1002, "invalid memory scope", "INVALID_PARAMS")),
            };
            let candidate = st
                .db
                .memory_candidate_resolve(
                    session_id,
                    id,
                    method == "memory.candidate.accept",
                    params.get("title").and_then(|v| v.as_str()),
                    params.get("content").and_then(|v| v.as_str()),
                    params.get("kind").and_then(|v| v.as_str()),
                    params.get("confidence").and_then(|v| v.as_f64()),
                    &scope_key,
                )
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            if existing.scope == "project" {
                if let Some(path) = st
                    .db
                    .memory_project_path(session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .as_deref()
                    .and_then(crate::db::canonical_project_path)
                {
                    st.db
                        .memory_sync_project_markdown(&path)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                }
            }
            Ok(json!({ "candidate": candidate }))
        }

        "memory.audit" => {
            let st = state.lock().await;
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let kind = params.get("kind").and_then(|v| v.as_str());
            let entries = audit::list(
                &st.db,
                session_id,
                kind,
                params.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as usize,
            )
            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "entries": entries }))
        }

        "memory.compactionSave" => Err(rpc_err(
            -32602,
            "Memory extraction is independent of compaction; use authorized memory tools",
            "INVALID_PARAMS",
        )),

        "tools.list" => Ok(json!({ "tools": tools::builtin_tool_defs() })),
        "tools.exec.begin" | "tools.exec.end" => {
            exec_reads::scope_request(&state, method, &params).await
        }
        "tools.execute" => {
            let call_started = std::time::Instant::now();
            let mut p: ToolsExecuteParams = serde_json::from_value(params.clone())
                .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            if matches!(
                p.tool_name.as_str(),
                "memory_search"
                    | "memory_recall"
                    | "memory_get"
                    | "memory_save"
                    | "memory_update"
                    | "memory_list"
                    | "memory_forget"
                    | "memory_restore"
            ) {
                let outcome = {
                    let st = state.lock().await;
                    if p._mode != "agent"
                        || p.permission_scope.is_some()
                        || sessions::session_mode(&st.db, &p.session_id)
                            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                            .as_deref()
                            != Some("agent")
                    {
                        return Err(rpc_err(
                            1003,
                            "Active memory requires the authorized parent session in Agent mode",
                            "FORBIDDEN",
                        ));
                    }
                    let project_path = st
                        .db
                        .memory_project_path(&p.session_id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
                    st.db.execute_memory_tool(
                        &p.tool_name,
                        &p.args,
                        &p.session_id,
                        project_path.as_deref(),
                    )
                };
                return Ok(match outcome {
                    Ok(content) => json!({
                        "toolCallId": p.tool_call_id,
                        "ok": true,
                        "content": content,
                        "durationMs": call_started.elapsed().as_millis() as u64
                    }),
                    Err(error) => json!({
                        "toolCallId": p.tool_call_id,
                        "ok": false,
                        "isError": true,
                        "content": { "error": error.to_string(), "code": "INVALID_ARGUMENT" },
                        "durationMs": call_started.elapsed().as_millis() as u64,
                        "errorCode": "INVALID_ARGUMENT"
                    }),
                });
            }
            {
                let st = state.lock().await;
                crate::assistant_identity::require_tool(&st.db, &p.session_id, &p.tool_name)
                    .map_err(|e| rpc_err(1002, e.to_string(), "PERMISSION_DENIED"))?;
            }
            let execution_timeout_ms = tools::effective_timeout_ms(&p.tool_name, p.timeout_ms);

            let shell_start =
                p.tool_name == "Bash" || (p.tool_name == "Process" && p.args["action"] == "start");
            let command_shell_id = if shell_start {
                let catalog = {
                    let st = state.lock().await;
                    command_shell_catalog(&st)?
                };
                let effective_id = catalog.effective.as_ref().map(|shell| shell.id.clone());
                let shell_id = effective_id
                    .clone()
                    .or_else(|| Some(catalog.configured_id.clone()));
                let Some(effective) = catalog.effective.as_ref() else {
                    let result = shell_failure_result(
                        &p,
                        "SHELL_NOT_FOUND",
                        tools::shell::SHELL_MISSING_GUIDANCE,
                        shell_id,
                        call_started,
                    );
                    return serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                };
                let Some(expected) = p.expected_command_shell_id.as_deref() else {
                    let result = shell_failure_result(
                        &p,
                        "COMMAND_SHELL_CHANGED",
                        "expectedCommandShellId is required for shell execution",
                        Some(effective.id.clone()),
                        call_started,
                    );
                    return serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                };
                let expected_dialect = p.expected_command_shell_dialect.as_deref();
                if expected_dialect != Some(effective.dialect.as_str()) || expected != effective.id
                {
                    let result = shell_changed_result(
                        &p,
                        expected,
                        expected_dialect,
                        Some(effective.id.clone()),
                        Some(effective.dialect.as_str()),
                        call_started,
                    );
                    return serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                }
                effective_id
            } else {
                None
            };

            let durable_mode = {
                let st = state.lock().await;
                if st.shutting_down {
                    return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
                }
                sessions::session_mode(&st.db, &p.session_id)
                    .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                    .ok_or_else(|| rpc_err(1007, "session not found", "SESSION_NOT_FOUND"))?
            };

            let exec_scope = exec_reads::resolve_scope(&state, &p, &durable_mode).await?;
            // Serialize only external approval within this invocation; native reads
            // regain concurrency immediately after its shared decision is known.
            let external = if exec_scope.is_some() {
                let st = state.lock().await;
                session_links::resolve_read_args(&st, &p.tool_name, &mut p.args)?;
                let ws = resolve_tool_workspace_for_call(&st, &p.session_id, &p.args)?;
                let scratch = scratch::session_dir(&st.data_dir, &p.session_id);
                requires_external_path_permission(
                    ws.as_deref(),
                    scratch.as_deref(),
                    &p.tool_name,
                    &p.args,
                    &st.data_dir,
                )
            } else {
                false
            };
            let mut exec_decision = if external {
                match &exec_scope {
                    Some(scope) => Some(scope.decision.lock().await),
                    None => None,
                }
            } else {
                None
            };

            // Register before permission evaluation so tools.abort can cancel
            // an approval wait as well as an already-spawned process.
            let cancellation_receiver = if shell_start || p.tool_name == "ViewImage" {
                let mut st = state.lock().await;
                match st.register_bash_cancellation(&p.session_id, &p.tool_call_id) {
                    Ok(receiver) => Some(receiver),
                    Err(error_code) => {
                        let result = shell_failure_result(
                            &p,
                            &error_code,
                            if p.tool_name == "ViewImage" {
                                "another ViewImage call is already active for this tool call ID"
                            } else {
                                "another Bash call is already active for this tool call ID"
                            },
                            command_shell_id.clone(),
                            call_started,
                        );
                        return serde_json::to_value(result)
                            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                    }
                }
            } else {
                None
            };

            let outcome: Result<Value, JsonRpcError> = async {
                let (
                    auto_decision,
                    workspace_path,
                    scratch_path,
                    external_path_permission,
                    pending_rx,
                    request_opt,
                    permission_shell_id,
                ) = {
                    let mut st = state.lock().await;
                    if st.shutting_down {
                        return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
                    }
                    if let Some(result) = pending_team_edit(&st.db, &p, &durable_mode, call_started)? {
                        return Ok(result);
                    }
                    st.permissions.expire_stale();
                    // Effective permission mode (D115): per-session override
                    // unless it is `inherit`, then the global settings default,
                    // then `ask`. A subagent's tool call carries its own scope
                    // (ADR 0089), which resolves the call under that mode
                    // instead; external-path gating and the contract modes'
                    // hard deny are untouched by the override. Contract modes
                    // (Plan/Goal, D198) never take the delegated scope: they
                    // negotiate a proposal, so a delegate must not be able to
                    // raise its own permission surface by borrowing one.
                    let session_pm = sessions::session_permission_mode(&st.db, &p.session_id)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                        .filter(|m| m != "inherit");
                    let effective_pm = match session_pm {
                        Some(m) => m,
                        None => st
                            .db
                            .get_setting("app")
                            .ok()
                            .flatten()
                            .and_then(|s| {
                                s.get("defaultPermissionMode")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string)
                            })
                            .filter(|m| sessions::is_valid_permission_mode(m) && m != "inherit")
                            .unwrap_or_else(|| "ask".to_string()),
                    };
                    let effective_pm = match p.permission_scope.as_deref() {
                        Some(scope)
                            if sessions::is_valid_permission_mode(scope) && scope != "inherit" =>
                        {
                            // Plan and Goal keep the session permission mode:
                            // a delegated scope may never escalate a contract
                            // mode past its own prompts.
                            if sessions::is_contract_mode(&durable_mode) {
                                effective_pm
                            } else {
                                scope.to_string()
                            }
                        }
                        _ => effective_pm,
                    };
                    // Resolve the tool root from the persisted session instead of
                    // the mutable global workspace. This keeps background turns
                    // isolated when the renderer switches between project tabs.
                    // The session's project remains the containment root for all
                    // known sessions.
                    session_links::resolve_read_args(&st, &p.tool_name, &mut p.args)?;
                    let ws = resolve_tool_workspace_for_call(&st, &p.session_id, &p.args)?;
                    let scratch = scratch::session_dir(&st.data_dir, &p.session_id);
                    let external_path_permission = requires_external_path_permission(
                        ws.as_deref(),
                        scratch.as_deref(),
                        &p.tool_name,
                        &p.args,
                        &st.data_dir,
                    );
                    let mut auto = st
                        .permissions
                        .evaluate_auto_with_permission_mode_and_risk_and_path(
                            PermissionEvaluationParams {
                                session_id: &p.session_id,
                                tool_name: &p.tool_name,
                                mode: &durable_mode,
                                permission_mode: &effective_pm,
                                session_grants: &st.session_grants,
                                declared_risk: p.declared_risk.as_deref(),
                                requires_external_path_permission: external_path_permission,
                                plan_safe_actions: p.plan_safe_actions.as_deref(),
                            },
                        );
                    if external_path_permission && auto.is_none() {
                        if let Some(decision) = exec_decision.as_deref().copied().flatten() {
                            auto = Some(if decision { PermissionDecision::AllowOnce } else { PermissionDecision::Deny });
                        }
                    }
                    if exec_scope.as_ref().is_some_and(|scope| !scope.active()) {
                        auto = Some(PermissionDecision::Deny);
                    }
                    // Write/Edit targeting the session scratch dir never touch
                    // the user's project — skip the prompt (D114). The lexical
                    // pre-check only decides prompting; execution still goes
                    // through the symlink-aware resolver, so it cannot be used
                    // to escape containment. A contract mode's hard deny is
                    // never bypassed.
                    if !sessions::is_contract_mode(&durable_mode)
                        && auto.is_none()
                        && matches!(p.tool_name.as_str(), "Write" | "Edit")
                    {
                        if let (Some(scratch_dir), Some(path)) = (
                            scratch.as_deref(),
                            p.args.get("path").and_then(|v| v.as_str()),
                        ) {
                            if workspace::lexically_inside(scratch_dir, path) {
                                auto = Some(PermissionDecision::AllowOnce);
                            }
                        }
                    }
                    if let Some(decision) = auto {
                        (
                            Some(decision),
                            ws,
                            scratch,
                            external_path_permission,
                            None,
                            None,
                            command_shell_id.clone(),
                        )
                    } else {
                        let reason = if external_path_permission {
                            "Accesses a path outside the session workspace"
                        } else {
                            match p.tool_name.as_str() {
                                "Write" | "Edit" => "Modifies files in your workspace",
                                "Bash" => "Runs a shell command in your workspace",
                                "Process" => "Manages a session-owned background command",
                                name if name.starts_with("mcp_") => {
                                    "MCP server tool requires approval"
                                }
                                name if name.starts_with("plugin_") => {
                                    "Plugin-provided tool requires approval"
                                }
                                _ => "High-risk tool requires approval",
                            }
                        };
                        let (req, rx) = st.permissions.create_request_with_risk_and_shell(
                            crate::permissions::PermissionRequestParams {
                                session_id: &p.session_id,
                                tool_call_id: exec_scope.as_ref().map_or(p.tool_call_id.as_str(), |s| s.call.as_str()),
                                tool_name: if exec_scope.is_some() { "exec" } else { &p.tool_name },
                                args_preview: exec_scope.as_ref().map_or_else(|| p.args.clone(), |s| json!({"code":s.code,"firstExternalRead":{"toolName":p.tool_name,"args":p.args}})),
                                reason: if exec_scope.is_some() { "Allows all read-only external-path accesses by this exec script until it ends" } else { reason },
                                declared_risk: p.declared_risk.as_deref(),
                                command_shell_id: command_shell_id.as_deref(),
                            },
                        );
                        st.register_pending_permission(
                            &req.request_id,
                            &req.session_id,
                            &req.tool_call_id,
                        );
                        (
                            None,
                            ws,
                            scratch,
                            external_path_permission,
                            Some(rx),
                            Some(req),
                            command_shell_id.clone(),
                        )
                    }
                };

                let prompted = request_opt.is_some();
                let mut permission_cancellation = cancellation_receiver.clone();
                let mut cancelled = bash_cancellation_requested(&permission_cancellation);
                if cancelled {
                    let _ = cancel_pending_permission(&state, &p).await;
                }
                if !cancelled {
                    if let Some(req) = request_opt {
                        let mut permission_params = json!({
                            "requestId": req.request_id,
                            "sessionId": req.session_id,
                            "toolCallId": req.tool_call_id,
                            "toolName": req.tool_name,
                            "risk": req.risk,
                            "argsPreview": req.args_preview,
                            "reason": req.reason,
                            "timeoutMs": req.timeout_ms
                        });
                        if let Some(shell_id) = req.command_shell_id.as_deref() {
                            permission_params["commandShellId"] = json!(shell_id);
                        }
                        emit_notification(&tx, "permissions.request", permission_params).await;
                        tracing::info!(
                            request_id = %req.request_id,
                            tool = %req.tool_name,
                            command_shell_id = permission_shell_id.as_deref(),
                            "permission required"
                        );
                    }
                }

                let final_decision = if cancelled {
                    PermissionDecision::Deny
                } else if let Some(d) = auto_decision {
                    cancelled = bash_cancellation_requested(&permission_cancellation);
                    if cancelled {
                        let _ = cancel_pending_permission(&state, &p).await;
                        PermissionDecision::Deny
                    } else {
                        d
                    }
                } else if let Some(rx) = pending_rx {
                    let permission_wait = tokio::time::timeout(
                        std::time::Duration::from_millis(crate::permissions::PERMISSION_TIMEOUT_MS),
                        rx,
                    );
                    tokio::pin!(permission_wait);
                    tokio::select! {
                        outcome = &mut permission_wait => match outcome {
                            Ok(Ok(d)) => d,
                            _ => PermissionDecision::Deny,
                        },
                        _ = wait_for_bash_cancellation(&mut permission_cancellation) => {
                            let _ = cancel_pending_permission(&state, &p).await;
                            cancelled = true;
                            PermissionDecision::Deny
                        },
                    }
                } else {
                    PermissionDecision::Deny
                };
                cancelled = cancelled || bash_cancellation_requested(&permission_cancellation);
                if cancelled {
                    let _ = cancel_pending_permission(&state, &p).await;
                }
                // Everything up to here is approval: the auto-decision path costs
                // microseconds, the prompt path costs however long the user took.
                let permission_wait_ms = call_started.elapsed().as_millis() as u64;
                let final_decision = if exec_scope.as_ref().is_some_and(|scope| !scope.active()) {
                    PermissionDecision::Deny
                } else { final_decision };
                if let Some(mut decision) = exec_decision.take() {
                    *decision = Some(!matches!(final_decision, PermissionDecision::Deny));
                }

                if matches!(final_decision, PermissionDecision::Deny) {
                    let _ = cancel_pending_permission(&state, &p).await;
                    let st = state.lock().await;
                    let mut denied_audit = json!({
                        "toolName": p.tool_name,
                        "toolCallId": p.tool_call_id,
                        "mode": durable_mode,
                        "externalPathPermission": external_path_permission,
                        "prompted": prompted,
                        "permissionWaitMs": permission_wait_ms,
                        "totalMs": call_started.elapsed().as_millis() as u64
                    });
                    if let Some(shell_id) = permission_shell_id.as_deref() {
                        denied_audit["commandShellId"] = json!(shell_id);
                    }
                    let _ = audit::append(
                        &st.db,
                        if cancelled {
                            "tool_aborted"
                        } else {
                            "tool_denied"
                        },
                        Some(&p.session_id),
                        denied_audit,
                    );
                    let error_code = if cancelled {
                        "TOOL_ABORTED"
                    } else if sessions::is_contract_mode(&durable_mode)
                        && !PermissionManager::plan_mode_allows(&p.tool_name)
                    {
                        match p.tool_name.as_str() {
                            "Write" => "WRITE_DISABLED_IN_PLAN",
                            "Edit" => "EDIT_DISABLED_IN_PLAN",
                            name if name.starts_with("plugin_") => "PLUGIN_DISABLED_IN_PLAN",
                            _ => "TOOL_DISABLED_IN_PLAN",
                        }
                    } else {
                        "TOOL_DENIED"
                    };
                    let mut denied_result = json!({
                        "toolCallId": p.tool_call_id,
                        "ok": false,
                        "isError": true,
                        "content": {
                            "error": if cancelled { "tool aborted" } else { "permission denied" },
                            "code": error_code
                        },
                        "durationMs": 0,
                        "denied": !cancelled,
                        "errorCode": error_code
                    });
                    if let Some(shell_id) = permission_shell_id.as_deref() {
                        denied_result["commandShellId"] = json!(shell_id);
                    }
                    return Ok(denied_result);
                }

                if exec_scope.is_none() && matches!(final_decision, PermissionDecision::AllowSession) {
                    let mut st = state.lock().await;
                    st.session_grants
                        .entry(p.session_id.clone())
                        .or_default()
                        .push(p.tool_name.clone());
                }

                // Admission follows permission so approval waits do not occupy
                // execution capacity. Keep this permit through review, the
                // runner, and bookkeeping so every accepted call is bounded.
                let tool_budget = {
                    let st = state.lock().await;
                    st.tool_budget.clone()
                };
                // Cancel only admission, never a runner that may have started
                // side effects. Dropping acquire returns its queue/partial permits.
                let admission = tokio::select! {
                    biased;
                    _ = wait_for_bash_cancellation(&mut permission_cancellation) => None,
                    result = tool_budget.acquire(&p.session_id, if p.tool_name == "Process" {
                        if shell_start { "Bash" } else { "Read" }
                    } else { &p.tool_name }) => Some(result),
                };
                let _tool_permit = match admission {
                    None => {
                        let mut result = shell_failure_result(
                            &p,
                            "TOOL_ABORTED",
                            "tool aborted while waiting for execution capacity",
                            permission_shell_id.clone(),
                            call_started,
                        );
                        result.denied = Some(false);
                        return serde_json::to_value(result)
                            .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                    }
                    Some(Ok(permit)) => permit,
                    Some(Err(error)) => {
                        tracing::warn!(
                            tool = %p.tool_name,
                            session_id = %p.session_id,
                            error_code = error.code(),
                            "tool admission rejected"
                        );
                        let mut result = json!({
                            "toolCallId": p.tool_call_id,
                            "ok": false,
                            "isError": true,
                            "content": {
                                "error": error.message(),
                                "code": error.code()
                            },
                            "durationMs": call_started.elapsed().as_millis() as u64,
                            "denied": false,
                            "errorCode": error.code()
                        });
                        if let Some(shell_id) = permission_shell_id.as_deref() {
                            result["commandShellId"] = json!(shell_id);
                        }
                        return Ok(result);
                    }
                };

                let ws_path = workspace_path.map(PathBuf::from);
                let (data_dir, hashline_store) = {
                    let st = state.lock().await;
                    (st.data_dir.clone(), st.hashline.clone())
                };
                let hashline_ctx = tools::HashlineContext {
                    session_id: p.session_id.as_str(),
                    store: &hashline_store,
                };
                let pending_review = review::prepare_change(
                    &data_dir,
                    &p.session_id,
                    &p.tool_call_id,
                    ws_path.as_deref(),
                    scratch_path.as_deref(),
                    &p.tool_name,
                    &p.args,
                )
                .unwrap_or_else(|error| {
                    tracing::warn!(
                        session_id = %p.session_id,
                        tool_call_id = %p.tool_call_id,
                        error = %error,
                        "review snapshot preparation failed"
                    );
                    None
                });
                let mut bash_options = None;
                if shell_start {
                    let (shell_id, cancellation) = {
                        let st = state.lock().await;
                        let catalog = command_shell_catalog(&st)?;
                        let Some(effective) = catalog.effective.as_ref() else {
                            let result = shell_failure_result(
                                &p,
                                "SHELL_NOT_FOUND",
                                tools::shell::SHELL_MISSING_GUIDANCE,
                                Some(catalog.configured_id.clone()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        };
                        let Some(expected) = p.expected_command_shell_id.as_deref() else {
                            let result = shell_failure_result(
                                &p,
                                "COMMAND_SHELL_CHANGED",
                                "expectedCommandShellId is required for shell execution",
                                Some(effective.id.clone()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        };
                        let expected_dialect = p.expected_command_shell_dialect.as_deref();
                        if expected_dialect != Some(effective.dialect.as_str())
                            || expected != effective.id
                        {
                            let result = shell_changed_result(
                                &p,
                                expected,
                                expected_dialect,
                                Some(effective.id.clone()),
                                Some(effective.dialect.as_str()),
                                call_started,
                            );
                            return serde_json::to_value(result)
                                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                        }
                        (effective.id.clone(), cancellation_receiver.clone())
                    };
                    bash_options = Some(tools::BashExecutionOptions {
                        session_id: p.session_id.clone(),
                        tool_call_id: p.tool_call_id.clone(),
                        command_shell_id: shell_id,
                        timeout_ms: execution_timeout_ms,
                        cancellation,
                        output_tx: Some(tx.clone()),
                    });
                }

                {
                    let st = state.lock().await;
                    crate::assistant_identity::require_tool(&st.db, &p.session_id, &p.tool_name)
                        .map_err(|e| rpc_err(1002, e.to_string(), "PERMISSION_DENIED"))?;
                    // A parallel invitation may have arrived during approval.
                    if let Some(result) = pending_team_edit(&st.db, &p, &durable_mode, call_started)? {
                        return Ok(result);
                    }
                }
                // Cover cancellation racing admission or the subsequent state
                // locks, before handing ownership to the side-effecting runner.
                if bash_cancellation_requested(&cancellation_receiver) {
                    let mut result = shell_failure_result(
                        &p,
                        "TOOL_ABORTED",
                        "tool aborted before execution",
                        permission_shell_id.clone(),
                        call_started,
                    );
                    result.denied = Some(false);
                    return serde_json::to_value(result)
                        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"));
                }
                let mut result = if p.tool_name == "Process" {
                    let registry = { state.lock().await.processes.clone() };
                    registry
                        .execute(
                            &p.session_id,
                            &p.tool_call_id,
                            ws_path.as_deref(),
                            scratch_path.as_deref(),
                            &p.args,
                            bash_options,
                        )
                        .await
                } else if p.tool_name == "ViewImage" {
                    tools::view_image::execute(ws_path.as_deref(), scratch_path.as_deref(), &data_dir, &p.args, external_path_permission).await
                } else if tools::is_desktop_dispatched(&p.tool_name) {
                    // Plugin dispatch keeps its existing bounded default timeout;
                    // command-shell timeout semantics apply only to Bash.
                    execute_plugin_tool(
                        &state,
                        &tx,
                        &p,
                        p.timeout_ms.unwrap_or(60_000),
                        &durable_mode,
                    )
                    .await
                } else {
                    tools::execute_tool_with_path_access(
                        ws_path.as_deref(),
                        scratch_path.as_deref(),
                        &p.tool_name,
                        &p.args,
                        tools::ToolExecutionOptions {
                            timeout_ms: execution_timeout_ms,
                            bash_options,
                            allow_external_paths: external_path_permission,
                            hashline: Some(hashline_ctx),
                        },
                    )
                    .await
                };
                result.tool_call_id = p.tool_call_id.clone();
                if p.tool_name == "ViewImage" && bash_cancellation_requested(&cancellation_receiver) {
                    result = shell_failure_result(&p, "TOOL_ABORTED", "image viewing was cancelled", None, call_started);
                    result.denied = Some(false);
                }

                if let Some(pending) = pending_review {
                    if result.ok {
                        match review::finalize_change(&pending) {
                            Ok(change) => {
                                if let Some(object) = result.content.as_object_mut() {
                                    object.insert(
                                        "review".to_string(),
                                        serde_json::to_value(change).map_err(|error| {
                                            rpc_err(1000, error.to_string(), "INTERNAL")
                                        })?,
                                    );
                                }
                            }
                            Err(error) => {
                                tracing::warn!(
                                    session_id = %p.session_id,
                                    tool_call_id = %p.tool_call_id,
                                    error = %error,
                                    "review snapshot finalization failed"
                                );
                                review::discard_change(pending);
                            }
                        }
                    } else {
                        review::discard_change(pending);
                    }
                }

                let st = state.lock().await;
                // Scratch files are temp by definition: keep them out of the
                // artifacts table so the work panel file list only shows
                // workspace deliverables (D114).
                let result_root = result.content.get("root").and_then(|v| v.as_str());
                if result.ok
                    && result_root == Some("workspace")
                    && matches!(p.tool_name.as_str(), "Write" | "Edit")
                {
                    if let Some(rel) = result.content.get("path").and_then(|v| v.as_str()) {
                        let abs = match ws_path.as_deref() {
                            Some(root) => root.join(rel).to_string_lossy().to_string(),
                            None => rel.to_string(),
                        };
                        let op = if p.tool_name == "Write" {
                            "write"
                        } else {
                            "edit"
                        };
                        let _ = artifacts::record(
                            &st.db,
                            &p.session_id,
                            &abs,
                            op,
                            p.turn_id.as_deref(),
                        );
                    }
                }
                // `overhead_ms` is the host's own share outside approval and the
                // tool body: workspace resolution, the state lock, artifacts and
                // audit writes. It should stay near zero; if it does not, the
                // bottleneck is host-core itself rather than the user or the model.
                let total_ms = call_started.elapsed().as_millis() as u64;
                let overhead_ms =
                    total_ms.saturating_sub(permission_wait_ms.saturating_add(result.duration_ms));
                let mut execute_audit = json!({
                    "toolName": p.tool_name,
                    "toolCallId": p.tool_call_id,
                    "externalPathPermission": external_path_permission,
                    "ok": result.ok,
                    "durationMs": result.duration_ms,
                    "errorCode": result.error_code,
                    "prompted": prompted,
                    "permissionWaitMs": permission_wait_ms,
                    "overheadMs": overhead_ms,
                    "totalMs": total_ms
                });
                if let Some(shell_id) = result.command_shell_id.as_deref() {
                    execute_audit["commandShellId"] = json!(shell_id);
                }
                let _ = audit::append(&st.db, "tool_execute", Some(&p.session_id), execute_audit);

                serde_json::to_value(result).map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))
            }
            .await;
            clear_bash_cancellation(&state, &p).await;
            outcome
        }

        "tools.abort" => {
            let session_id = params
                .get("sessionId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let tool_call_id = params
                .get("toolCallId")
                .and_then(|value| value.as_str())
                .ok_or_else(|| rpc_err(1002, "toolCallId required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let permission_found = st.cancel_pending_permission(session_id, tool_call_id);
            let (process_found, queued) = st.abort_or_queue_bash(session_id, tool_call_id);
            let found = process_found || permission_found;
            Ok(json!({
                "ok": true,
                "found": found,
                "queued": queued,
                "aborted": found || queued
            }))
        }

        "permissions.evaluate" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let tool_name = params
                .get("toolName")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let declared_risk = params.get("declaredRisk").and_then(|v| v.as_str());
            let plan_safe_actions: Option<Vec<String>> = params
                .get("planSafeActions")
                .and_then(|v| v.as_array())
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .filter(|items: &Vec<String>| !items.is_empty());
            let st = state.lock().await;
            let Some(mode) = sessions::session_mode(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
            else {
                return Err(rpc_err(1007, "session not found", "SESSION_NOT_FOUND"));
            };
            let session_pm = sessions::session_permission_mode(&st.db, session_id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .filter(|value| value != "inherit");
            let effective_pm = session_pm
                .or_else(|| {
                    st.db
                        .get_setting("app")
                        .ok()
                        .flatten()
                        .and_then(|settings| {
                            settings
                                .get("defaultPermissionMode")
                                .and_then(|value| value.as_str())
                                .filter(|value| {
                                    sessions::is_valid_permission_mode(value) && *value != "inherit"
                                })
                                .map(str::to_string)
                        })
                })
                .unwrap_or_else(|| "ask".into());
            let mut args = params.get("args").cloned().unwrap_or_else(|| json!({}));
            session_links::resolve_read_args(&st, tool_name, &mut args)?;
            let workspace_path = resolve_tool_workspace_for_call(&st, session_id, &args)?;
            let scratch_path = scratch::session_dir(&st.data_dir, session_id);
            let external_path_permission = requires_external_path_permission(
                workspace_path.as_deref(),
                scratch_path.as_deref(),
                tool_name,
                &args,
                &st.data_dir,
            );
            let decision = st
                .permissions
                .evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                    session_id,
                    tool_name,
                    mode: &mode,
                    permission_mode: &effective_pm,
                    session_grants: &st.session_grants,
                    declared_risk,
                    requires_external_path_permission: external_path_permission,
                    plan_safe_actions: plan_safe_actions.as_deref(),
                });
            Ok(json!({
                "decision": decision,
                "risk": PermissionManager::tool_risk_with_declared(tool_name, declared_risk),
                "externalPathPermission": external_path_permission
            }))
        }
        "permissions.resolve" => {
            let request_id = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "requestId required", "INVALID_PARAMS"))?;
            let decision_raw = params
                .get("decision")
                .and_then(|v| v.as_str())
                .unwrap_or("deny");
            let decision = match decision_raw {
                "allow-once" => PermissionDecision::AllowOnce,
                "allow-session" => PermissionDecision::AllowSession,
                _ => PermissionDecision::Deny,
            };
            let mut st = state.lock().await;
            st.resolve_permission(request_id, decision)
                .map_err(|code| {
                    let c = if code == "NOT_FOUND" { 1007 } else { 1000 };
                    rpc_err(c, code.clone(), &code)
                })?;
            Ok(json!({ "ok": true }))
        }
        "permissions.listSessionGrants" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let st = state.lock().await;
            Ok(json!({
                "grants": st.session_grants.get(session_id).cloned().unwrap_or_default()
            }))
        }
        "permissions.clearSessionGrants" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let mut st = state.lock().await;
            st.session_grants.remove(session_id);
            Ok(json!({ "ok": true }))
        }
        "permissions.pending" => {
            // Pending requests are Host state (D374/D375): a client that
            // attaches after `permissions.request` was emitted reads the open
            // set here and answers through the unchanged `permissions.resolve`.
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let st = state.lock().await;
            Ok(json!({ "requests": st.permissions.pending_requests(session_id) }))
        }

        "plugins.setLocale" => {
            // The desktop shell owns the app language — `settings.language`, or
            // the OS locale while that is `auto` — so it pushes the resolved
            // locale here whenever it changes. Rows then read their display
            // strings from the matching `i18n` entry, and a locale change needs
            // no registry rewrite.
            let locale = params.get("locale").and_then(Value::as_str).unwrap_or("");
            let mut st = state.lock().await;
            st.plugins.set_locale(locale);
            Ok(json!({ "ok": true, "locale": st.plugins.locale() }))
        }

        "plugins.list" => {
            let st = state.lock().await;
            Ok(json!({ "plugins": st.plugins.list() }))
        }
        "plugins.resolveExecution" => {
            let execution_id = params
                .get("executionId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "executionId required", "INVALID_PARAMS"))?;
            let sender = {
                let mut st = state.lock().await;
                st.plugin_execs.remove(execution_id)
            };
            match sender {
                Some(sender) => {
                    let _ = sender.send(params.clone());
                    Ok(json!({ "ok": true }))
                }
                None => Err(rpc_err(1003, "unknown executionId", "NOT_FOUND")),
            }
        }
        "plugins.loadDev" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let plugin = st.plugins.load_dev(path).map_err(|e| {
                let msg = e.to_string();
                if msg.contains("PLUGIN_INVALID") {
                    rpc_err(1009, msg, "PLUGIN_INVALID")
                } else {
                    rpc_err(1010, msg, "PLUGIN_LOAD_FAILED")
                }
            })?;
            // A development plugin owns its declared provider rows the same way
            // an installed one does.
            if let Err(error) =
                crate::plugins::reconcile_plugin(&st.db, &st.secrets, &st.plugins, &plugin.id, true)
            {
                tracing::warn!(plugin = %plugin.id, %error, "plugin provider sync failed");
            }
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.enable" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .set_enabled(id, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            if let Some(current) = plugin.as_ref() {
                if let Err(error) = crate::plugins::reconcile_plugin(
                    &st.db,
                    &st.secrets,
                    &st.plugins,
                    &current.id,
                    true,
                ) {
                    tracing::warn!(plugin = %current.id, %error, "plugin provider sync failed");
                }
            }
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.disable" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .set_enabled(id, false)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            // The declaration still exists, so the rows stay and are turned
            // off: a re-enable restores the credential the user already gave.
            if plugin.is_some() {
                if let Err(error) = crate::plugins::set_plugin_providers_enabled(&st.db, id, false)
                {
                    tracing::warn!(plugin = id, %error, "plugin provider disable failed");
                }
            }
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.uninstall" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let ok = st
                .plugins
                .uninstall(id)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            if ok {
                if let Err(error) = crate::plugins::remove_plugin_providers(&st.db, &st.secrets, id)
                {
                    tracing::warn!(plugin = id, %error, "plugin provider removal failed");
                }
            }
            Ok(json!({ "ok": ok }))
        }
        "plugins.getPermissions" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let plugin = st.plugins.list().into_iter().find(|p| p.id == id);
            Ok(json!({
                "permissions": plugin.map(|p| p.permissions).unwrap_or_default()
            }))
        }
        "plugins.installFromPath" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let enable = params
                .get("enable")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let granted = params
                .get("grantedPermissions")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
            let mut st = state.lock().await;
            let result = st
                .plugins
                .install_from_path(
                    path,
                    crate::plugins::InstallOptions {
                        source: "installed".into(),
                        enable,
                        marketplace: None,
                        expected_shasum: None,
                        auto_update: false,
                        granted_permissions: granted,
                    },
                )
                .map_err(plugin_err)?;
            Ok(json!({ "result": result }))
        }
        "plugins.installFromPackage" => {
            let path = params
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?;
            let enable = params
                .get("enable")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let granted = params
                .get("grantedPermissions")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
            let expected_shasum = params
                .get("expectedShasum")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let mut st = state.lock().await;
            let result = st
                .plugins
                .install_from_package(
                    path,
                    crate::plugins::InstallOptions {
                        source: "installed".into(),
                        enable,
                        marketplace: None,
                        expected_shasum,
                        auto_update: false,
                        granted_permissions: granted,
                    },
                )
                .map_err(plugin_err)?;
            Ok(json!({ "result": result }))
        }
        "plugins.grantPermissions" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let permissions = params
                .get("permissions")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
                .unwrap_or_default();
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .grant_permissions(id, permissions)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.revokePermissions" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let permissions = params
                .get("permissions")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok())
                .unwrap_or_default();
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .revoke_permissions(id, permissions)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.setAutoUpdate" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let enabled = params
                .get("enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .set_auto_update(id, enabled)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "plugin": plugin }))
        }
        "plugins.setScope" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let plugin = st
                .plugins
                .set_scope(id, scope)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "plugin": plugin }))
        }

        "mcp.list" => {
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let servers = st
                .mcp_servers
                .list(level, project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "servers": servers, "statuses": [] }))
        }
        "mcp.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let servers = st.mcp_servers.active_for(project_path).map_err(scope_err)?;
            Ok(json!({ "servers": servers, "statuses": [] }))
        }
        "mcp.upsert" => {
            let input: crate::mcp_servers::McpServerInput =
                serde_json::from_value(params.get("server").cloned().unwrap_or(params.clone()))
                    .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
            let mut st = state.lock().await;
            let server = st.mcp_servers.upsert(input).map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.remove" => {
            let id = require_id(&params)?;
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let ok = st
                .mcp_servers
                .remove(&id, Some(level), project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "ok": ok }))
        }
        "mcp.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let server = st
                .mcp_servers
                .set_enabled(&id, enabled, Some(level), project_path.as_deref())
                .map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let server = st.mcp_servers.set_scope(&id, scope).map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }
        "mcp.transfer" => {
            let id = require_id(&params)?;
            let from = parse_capability_target(&params, "from")?;
            let to = parse_capability_target(&params, "to")?;
            let mut st = state.lock().await;
            let server = st
                .mcp_servers
                .transfer(&id, &from, &to)
                .map_err(scope_err)?;
            Ok(json!({ "server": server }))
        }

        "skills.list" => {
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let skills = st
                .user_skills
                .list(level, project_path.as_deref())
                .map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let skills = st.user_skills.active_for(project_path).map_err(skill_err)?;
            Ok(json!({ "skills": skills }))
        }
        "skills.create" => {
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.create(input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.import" => {
            let source = params
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "path required", "INVALID_PARAMS"))?
                .to_string();
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.import(&source, input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.update" => {
            let id = require_id(&params)?;
            let input = parse_skill_input(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.update(&id, input).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.read" => {
            let id = require_id(&params)?;
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .map(|value| CapabilityLevel::parse(Some(value)))
                .transpose()
                .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            match st
                .user_skills
                .read(&id, level, project_path)
                .map_err(skill_err)?
            {
                Some((skill, body)) => Ok(json!({ "skill": skill, "body": body })),
                None => Ok(json!({ "skill": null, "body": null })),
            }
        }
        "skills.remove" => {
            let id = require_id(&params)?;
            let level = params
                .get("level")
                .and_then(Value::as_str)
                .map(|value| CapabilityLevel::parse(Some(value)))
                .transpose()
                .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            let ok = st
                .user_skills
                .remove(&id, level, project_path)
                .map_err(skill_err)?;
            Ok(json!({ "ok": ok }))
        }
        "skills.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let (level, project_path) = parse_capability_query(&params)?;
            let mut st = state.lock().await;
            let skill = st
                .user_skills
                .set_enabled(&id, enabled, Some(level), project_path.as_deref())
                .map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let skill = st.user_skills.set_scope(&id, scope).map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }
        "skills.transfer" => {
            let id = require_id(&params)?;
            let from = parse_capability_target(&params, "from")?;
            let to = parse_capability_target(&params, "to")?;
            let mut st = state.lock().await;
            let skill = st
                .user_skills
                .transfer(&id, &from, &to)
                .map_err(skill_err)?;
            Ok(json!({ "skill": skill }))
        }

        "agents.list" => {
            let mut st = state.lock().await;
            Ok(json!({ "subagents": st.user_subagents.list().map_err(subagent_err)? }))
        }
        "agents.active" => {
            let project_path = params.get("projectPath").and_then(Value::as_str);
            let mut st = state.lock().await;
            Ok(
                json!({ "subagents": st.user_subagents.active_for(project_path).map_err(subagent_err)? }),
            )
        }
        "agents.create" => {
            let input = parse_subagent_input(&params)?;
            let mut st = state.lock().await;
            let subagent = st.user_subagents.create(input).map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.update" => {
            let id = require_id(&params)?;
            let input = parse_subagent_input(&params)?;
            let mut st = state.lock().await;
            let subagent = st.user_subagents.update(&id, input).map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.read" => {
            let id = require_id(&params)?;
            let mut st = state.lock().await;
            match st.user_subagents.read(&id).map_err(subagent_err)? {
                Some((subagent, body)) => Ok(json!({ "subagent": subagent, "body": body })),
                None => Ok(json!({ "subagent": null, "body": null })),
            }
        }
        "agents.remove" => {
            let id = require_id(&params)?;
            let mut st = state.lock().await;
            let ok = st.user_subagents.remove(&id).map_err(subagent_err)?;
            Ok(json!({ "ok": ok }))
        }
        "agents.setEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            let subagent = st
                .user_subagents
                .set_enabled(&id, enabled)
                .map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.setScope" => {
            let id = require_id(&params)?;
            let scope = parse_scope(&params)?;
            let mut st = state.lock().await;
            let subagent = st
                .user_subagents
                .set_scope(&id, scope)
                .map_err(subagent_err)?;
            Ok(json!({ "subagent": subagent }))
        }
        "agents.disabledBuiltins" => {
            let st = state.lock().await;
            Ok(json!({ "disabled": st.user_subagents.disabled_builtins() }))
        }
        "agents.setBuiltinEnabled" => {
            let id = require_id(&params)?;
            let enabled = params
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            let id = st
                .user_subagents
                .set_builtin_enabled(&id, enabled)
                .map_err(subagent_err)?;
            Ok(json!({ "id": id, "enabled": enabled }))
        }

        "market.refresh" => {
            let force = params
                .get("force")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let st = state.lock().await;
            let meta = st.plugins.refresh_market(force).map_err(plugin_err)?;
            Ok(meta)
        }
        "market.search" => {
            let query = params.get("query").and_then(|v| v.as_str());
            let category = params.get("category").and_then(|v| v.as_str());
            let st = state.lock().await;
            let plugins = st
                .plugins
                .market_search(query, category)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({
                "plugins": plugins,
                "providerId": "official",
                "sourceUrl": st.plugins.market_source_url(),
            }))
        }
        "market.getDetail" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let plugin = st.plugins.market_get(id).map_err(plugin_err)?;
            Ok(json!({ "plugin": plugin }))
        }
        "market.install" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let version = params.get("version").and_then(|v| v.as_str());
            let enable = params
                .get("enable")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let auto_update = params
                .get("autoUpdate")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let granted = params
                .get("grantedPermissions")
                .cloned()
                .and_then(|v| serde_json::from_value::<Vec<String>>(v).ok());
            // An install outlives one request from the interface's point of
            // view: it resolves where the package is, downloads it from one
            // mirror after another, verifies it and registers it. Every one of
            // those steps is worth showing, which is what the observer does,
            // and the token is what the cancel channel flips.
            let cancel = crate::plugins::CancelToken::default();
            // Armed outside AppState: cancelInstall must flip this flag while
            // install still holds the state lock for the download.
            crate::plugins::progress::arm_active_cancel(&cancel);
            let mut observer = RpcInstallObserver {
                tx: tx.clone(),
                cancel: cancel.clone(),
                last: None,
                last_phase: None,
            };
            let mut st = state.lock().await;
            st.plugins.set_install_cancel(Some(cancel));
            let outcome = st.plugins.install_from_market_observed(
                id,
                version,
                enable,
                auto_update,
                granted,
                &mut observer,
            );
            // Whatever happened, nothing is cancellable any more: a token left
            // in place would answer the next cancel for an install that is
            // already over.
            st.plugins.set_install_cancel(None);
            let result = outcome.map_err(plugin_err)?;
            Ok(json!({ "result": result }))
        }
        "market.cancelInstall" => {
            let id = params
                .get("id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            // Do not take AppState: the install holds that lock while bytes
            // arrive, and waiting on it would make cancel a no-op.
            let cancelled = crate::plugins::progress::cancel_active_install();
            Ok(json!({ "cancelled": cancelled, "id": id }))
        }
        "market.checkUpdates" => {
            let refresh_remote = params
                .get("refreshRemote")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let mut st = state.lock().await;
            let updates = st
                .plugins
                .check_updates(refresh_remote)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "updates": updates, "plugins": st.plugins.list() }))
        }
        "market.applyUpdates" => {
            let only_auto = params
                .get("onlyAuto")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let mut st = state.lock().await;
            let results = st.plugins.apply_updates(only_auto).map_err(plugin_err)?;
            Ok(json!({ "results": results, "plugins": st.plugins.list() }))
        }

        "app.getOnboarding" => {
            let st = state.lock().await;
            let settings = st
                .db
                .get_setting("app")
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
                .unwrap_or_else(|| json!({}));
            let dismissed = settings
                .get("onboardingDismissed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let providers = providers::list_providers(&st.db, &st.secrets, true)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let has_provider = !providers.is_empty();
            let has_secret = providers.iter().any(|p| p.has_secret);
            let has_project = st.workspace.get().is_some();
            let session_count = sessions::session_count(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let has_session = session_count > 0;
            let steps = vec![
                json!({"id":"provider","title":"Add a model provider","done": has_provider, "action":"settings.providers"}),
                json!({"id":"secret","title":"Save your API key","done": has_secret, "action":"settings.providers"}),
                json!({"id":"project","title":"Open a project folder","done": has_project, "action":"project.open"}),
                json!({"id":"prompt","title":"Send your first prompt","done": has_session, "action":"chat.focus"}),
                json!({"id":"plugin","title":"Load a development plugin (optional)","done": !st.plugins.list().is_empty(), "action":"plugins.open"}),
            ];
            let critical_incomplete = !has_provider || !has_secret || !has_session;
            Ok(json!({
                "showChecklist": critical_incomplete && !dismissed,
                "steps": steps
            }))
        }

        "audit.append" => {
            let kind = params
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("custom");
            let session_id = params.get("sessionId").and_then(|v| v.as_str());
            let payload = params.get("payload").cloned().unwrap_or(json!({}));
            let st = state.lock().await;
            audit::append(&st.db, kind, session_id, payload)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "ok": true }))
        }

        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}

#[cfg(test)]
mod assistant_restart_tests;

#[cfg(test)]
mod scratch_cleanup_tests;

#[cfg(test)]
mod fast_mode_tests;

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{self, Write};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use serde_json::{json, Value};
    use tokio::sync::{mpsc, Mutex};

    use super::{
        capability_err, handle_request, parse_capability_query, parse_capability_target,
        peek_jsonrpc_id, provider_rpc_err, resolve_plan_workspace,
        resolve_plan_workspace_if_available, resolve_tool_workspace,
        resolve_tool_workspace_for_call, scope_err, skill_err,
    };
    use crate::agent_capabilities::CapabilityLevel;
    use crate::plans::{self, PlanResolveParams, PlanSubmitParams};
    use crate::scheduled;
    use crate::sessions;
    use crate::state::AppState;

    #[tokio::test]
    async fn team_rpc_creates_a_team_session_and_marks_only_that_session() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let ordinary = sessions::create_session(
            &app_state.db,
            Some("Ordinary chat".into()),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;

        let created = handle_request(
            state.clone(),
            "team.create",
            json!({ "title": "Project review" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let team_id = created["team"]["id"].as_str().unwrap();
        assert_eq!(created["team"]["title"], "Project review");
        let configured = handle_request(
            state.clone(),
            "session.configure",
            json!({"id":team_id,"mode":"agent"}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(configured["session"]["kind"], "team");

        let listed = handle_request(state, "session.list", json!({}), tx)
            .await
            .unwrap();
        let sessions = listed["sessions"].as_array().unwrap();
        let team_session = sessions
            .iter()
            .find(|session| session["id"] == team_id)
            .unwrap();
        assert_eq!(team_session["kind"], "team");
        let ordinary_session = sessions
            .iter()
            .find(|session| session["id"] == ordinary.id)
            .unwrap();
        assert!(ordinary_session.get("kind").is_none());
    }

    #[tokio::test]
    async fn team_message_rpc_cannot_impersonate_members_or_publish_summaries() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;
        let created = handle_request(state.clone(), "team.create", json!({}), tx.clone())
            .await
            .unwrap();
        let team_id = created["team"]["id"].as_str().unwrap();

        let forged = handle_request(
            state.clone(),
            "team.message.append",
            json!({
                "teamId": team_id,
                "text": "Please compare the projects.",
                "speakerKind": "leader",
                "speakerMemberId": "forged"
            }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(forged.data.unwrap()["errorCode"], "PERMISSION_DENIED");

        let message = handle_request(
            state.clone(),
            "team.message.append",
            json!({
                "teamId": team_id,
                "text": "Please compare the projects."
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(message["entry"]["speakerKind"], "user");
        assert!(message["entry"]["speakerMemberId"].is_null());

        let forged_summary = handle_request(
            state.clone(),
            "team.summary.publish",
            json!({
                "teamId": team_id,
                "sourceSessionId": "unrelated-session",
                "sourceTurnId": "forged-turn",
                "text": "Forged summary",
                "idempotencyKey": "summary-1"
            }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            forged_summary.data.unwrap()["errorCode"],
            "PERMISSION_DENIED"
        );
        let started = handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": team_id }),
            tx.clone(),
        )
        .await
        .unwrap();
        let source_turn_id = started["turnId"].as_str().unwrap();

        let summary_input = json!({
            "teamId": team_id,
            "sourceSessionId": team_id,
            "sourceTurnId": source_turn_id,
            "text": "Two shared requirements were found.",
            "idempotencyKey": "summary-1"
        });
        let summary = handle_request(
            state.clone(),
            "team.summary.publish",
            summary_input.clone(),
            tx.clone(),
        )
        .await
        .unwrap();
        let replay = handle_request(
            state.clone(),
            "team.summary.publish",
            summary_input,
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(summary["entry"]["id"], replay["entry"]["id"]);
        assert_eq!(summary["entry"]["kind"], "summary");

        let summary = handle_request(
            state,
            "team.message.append",
            json!({
                "teamId": team_id,
                "kind": "summary",
                "text": "Forged summary"
            }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(summary.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }

    #[test]
    fn rpc_activity_label_logs_only_bounded_tool_categories() {
        assert_eq!(
            super::rpc_activity_label("tools.execute", &json!({ "toolName": "ReadContext" })),
            Some("ReadContext")
        );
        assert_eq!(
            super::rpc_activity_label("tools.execute", &json!({ "toolName": "Bash" })),
            Some("Bash")
        );
        assert_eq!(
            super::rpc_activity_label(
                "tools.execute",
                &json!({ "toolName": "plugin_private-name", "args": "private" })
            ),
            Some("plugin")
        );
        assert_eq!(
            super::rpc_activity_label("session.get", &json!({ "id": "private" })),
            None
        );
    }

    #[test]
    fn allow_subagents_defaults_and_boolean_validation() {
        assert_eq!(
            super::normalize_settings_value(json!({}))["allowSubagents"],
            true
        );
        for enabled in [true, false] {
            let settings = json!({ "allowSubagents": enabled });
            assert!(super::validate_settings_value(&settings).is_ok());
            assert_eq!(
                super::normalize_settings_value(settings)["allowSubagents"],
                enabled
            );
        }
        for invalid in [
            json!(null),
            json!(0),
            json!(1),
            json!("false"),
            json!([]),
            json!({}),
        ] {
            let settings = json!({ "allowSubagents": invalid });
            let error = super::validate_settings_value(&settings).unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
            assert_eq!(
                super::normalize_settings_value(settings)["allowSubagents"],
                true
            );
        }
    }

    #[tokio::test]
    async fn session_summary_only_roundtrip_without_transcript() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let path = crate::transcripts::transcript_path(app.db.data_dir(), &session.id).unwrap();
        fs::create_dir_all(&path).unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        let read = handle_request(
            state.clone(),
            "session.get",
            json!({"id":session.id,"summaryOnly":true}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(read["session"]["id"], session.id);
        assert!(read["session"].get("messages").is_none());
        assert!(read["session"].get("compaction").is_none());
        assert!(read["session"].get("compactions").is_none());
        let absent = handle_request(
            state.clone(),
            "session.get",
            json!({"id":"missing","summaryOnly":true}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(absent["session"].is_null());
        for invalid in [json!(null), json!(1), json!("true")] {
            assert!(handle_request(
                state.clone(),
                "session.get",
                json!({"id":session.id,"summaryOnly":invalid}),
                tx.clone()
            )
            .await
            .is_err());
        }
        assert!(handle_request(
            state.clone(),
            "session.get",
            json!({"id":session.id,"summaryOnly":true,"messageLimit":1}),
            tx.clone()
        )
        .await
        .is_err());
        assert!(handle_request(
            state.clone(),
            "session.get",
            json!({"id":session.id,"summaryOnly":false}),
            tx.clone()
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn session_history_budget_rpc_validation_and_forwarding() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        for index in 0..12 {
            let message = serde_json::from_value(json!({
                "id": format!("user-{index}"), "role": "user", "content": "x".repeat(1024),
                "createdAt": "2025-05-01T00:00:00Z"
            }))
            .unwrap();
            sessions::append_message(&app.db, &session.id, &message, None).unwrap();
        }
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        for key in ["historyByteBudget", "historyRecordBudget"] {
            for invalid in [
                json!(0),
                json!(-1),
                json!(1.5),
                json!(null),
                json!("256"),
                json!(true),
                json!(1e30),
            ] {
                let mut params = json!({"id": session.id, "conversationLimit": 10});
                params[key] = invalid;
                let error = handle_request(state.clone(), "session.get", params, tx.clone())
                    .await
                    .unwrap_err();
                assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
            }
            for extra in [
                json!({}),
                json!({"summaryOnly":true}),
                json!({"messageLimit":1}),
                json!({"conversationLimit":10,"messageAround":null}),
                json!({"conversationLimit":0}),
            ] {
                let mut params = extra;
                params["id"] = json!(session.id);
                params[key] = json!(256);
                assert!(
                    handle_request(state.clone(), "session.get", params, tx.clone())
                        .await
                        .is_err()
                );
            }
            for (budget, expected) in [(1, 1), (u64::MAX, 10)] {
                let mut params = json!({"id":session.id,"conversationLimit":50});
                params[key] = json!(budget);
                let read = handle_request(state.clone(), "session.get", params, tx.clone())
                    .await
                    .unwrap();
                assert_eq!(
                    read["session"]["messages"].as_array().unwrap().len(),
                    expected
                );
                assert_eq!(read["session"]["messageStart"], 12 - expected);
            }
        }
        let read = handle_request(state.clone(), "session.get", json!({
            "id":session.id,"conversationLimit":10,"historyByteBudget":524288,"historyRecordBudget":256
        }), tx.clone()).await.unwrap();
        assert_eq!(read["session"]["messages"].as_array().unwrap().len(), 10);
        for method in ["session.get", "session.getContext"] {
            let read = handle_request(state.clone(), method, json!({"id":session.id}), tx.clone())
                .await
                .unwrap();
            assert_eq!(read["session"]["messages"].as_array().unwrap().len(), 12);
            assert_eq!(
                read["session"]["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .len(),
                1024
            );
        }
    }

    #[tokio::test]
    async fn session_fork_rpc_optional_history_window_and_legacy_full_response() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let source = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let messages: Vec<sessions::UiMessage> = (0..12)
            .flat_map(|index| {
                ["user", "assistant"].map(|role| {
                    serde_json::from_value(json!({
                "id":format!("{role}-{index}"), "role":role, "content":format!("{role}-{index}"),
                "createdAt":"2026-07-28T00:00:00Z"
            })).unwrap()
                })
            })
            .collect();
        sessions::replace_messages(&app.db, &source.id, &messages).unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        for extra in [
            json!({"conversationLimit":0}),
            json!({"conversationLimit":51}),
            json!({"historyByteBudget":512}),
            json!({"messageBefore":-1}),
            json!({"conversationLimit":10,"messageLimit":2}),
            json!({"conversationLimit":10,"historyRecordBudget":0}),
            json!({"conversationLimit":10,"historyByteBudget":"512"}),
            json!({"conversationLimit":10,"historyRecordBudget":null}),
            json!({"messageAround":"assistant-0"}),
            json!({"toolContentLimit":0}),
        ] {
            let mut params = extra;
            params["sessionId"] = json!(source.id);
            let error = handle_request(state.clone(), "session.fork", params, tx.clone())
                .await
                .unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        }
        assert_eq!(
            sessions::list_sessions(&state.lock().await.db)
                .unwrap()
                .len(),
            1
        );
        // Both RPCs must reject malformed present options, never silently fall
        // back to an unbounded response or create a child before validation.
        for method in ["session.get", "session.fork"] {
            for key in super::SESSION_READ_OPTION_KEYS {
                let mut invalid = vec![
                    json!(true),
                    json!([]),
                    json!({}),
                    json!(1.5),
                    json!(-1),
                    json!(1e30),
                ];
                if *key != "messageAround" {
                    invalid.push(json!("10"));
                } else {
                    invalid.push(json!(10));
                }
                if ![
                    "messageBefore",
                    "messageLimit",
                    "messageAround",
                    "contentLimit",
                ]
                .contains(key)
                {
                    invalid.push(Value::Null);
                }
                if !["messageBefore", "messageAround"].contains(key) {
                    invalid.push(json!(0));
                }
                for value in invalid {
                    let mut params = json!({"id":source.id,"sessionId":source.id});
                    if key.starts_with("history") {
                        params["conversationLimit"] = json!(10);
                    }
                    if *key == "messageAround" {
                        params["messageLimit"] = json!(2);
                    }
                    params[*key] = value;
                    let error = handle_request(state.clone(), method, params, tx.clone())
                        .await
                        .unwrap_err();
                    assert_eq!(
                        error.data.unwrap()["errorCode"],
                        "INVALID_PARAMS",
                        "{method}: {key}"
                    );
                    assert_eq!(
                        sessions::list_sessions(&state.lock().await.db)
                            .unwrap()
                            .len(),
                        1
                    );
                }
            }
        }
        // Null compatibility is explicit; unrelated keys are not allowlisted.
        let null_options = json!({
            "messageBefore":null,"messageLimit":null,"messageAround":null,"contentLimit":null
        });
        let parsed = super::session_read_options(&null_options).unwrap();
        assert!(
            parsed.message_before.is_none()
                && parsed.message_limit.is_none()
                && parsed.message_around.is_none()
                && parsed.content_limit.is_none()
        );
        for method in ["session.get", "session.fork"] {
            let page = handle_request(
                state.clone(),
                method,
                json!({
                    "id":source.id,"sessionId":source.id,"messageLimit":24,
                    "messageBefore":24,"messageAround":null,"contentLimit":null,
                    "unrelatedFutureOption":true
                }),
                tx.clone(),
            )
            .await
            .unwrap();
            // Equal-limit boundary remains a valid, complete page.
            assert_eq!(page["session"]["messages"].as_array().unwrap().len(), 24);
            assert_eq!(page["session"]["messageStart"], 0);
            assert_eq!(page["session"]["hasMoreBefore"], false);
        }
        let full = handle_request(
            state.clone(),
            "session.fork",
            json!({"sessionId":source.id}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(full["session"]["messages"].as_array().unwrap().len(), 24);
        assert!(full["session"].get("messageStart").is_none());
        let page = handle_request(
            state.clone(),
            "session.fork",
            json!({
                "sessionId":source.id,"conversationLimit":10,"historyByteBudget":524288,
                "historyRecordBudget":256,"contentLimit":65536,"toolContentLimit":4096
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(page["session"]["messages"].as_array().unwrap().len(), 20);
        assert_eq!(page["session"]["messageStart"], 4);
        assert_eq!(page["session"]["messageEnd"], 24);
        assert_eq!(page["session"]["messageCount"], 24);
        assert_eq!(page["session"]["hasMoreBefore"], true);
        for budget in ["historyByteBudget", "historyRecordBudget"] {
            let mut params =
                json!({"sessionId":source.id,"conversationLimit":10,"messageBefore":12});
            params[budget] = json!(1);
            let page = handle_request(state.clone(), "session.fork", params, tx.clone())
                .await
                .unwrap();
            // The newest complete conversation survives either undersized budget.
            assert_eq!(page["session"]["messages"].as_array().unwrap().len(), 2);
            assert_eq!(page["session"]["messageStart"], 10);
            assert_eq!(page["session"]["messageEnd"], 12);
            assert_eq!(page["session"]["hasMoreAfter"], true);
        }
        let around = handle_request(
            state.clone(),
            "session.fork",
            json!({
                "sessionId":source.id,"messageAround":"assistant-0","messageLimit":2
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(around["session"]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| message["content"] == "assistant-0" && message["id"] != "assistant-0"));
        let count = sessions::list_sessions(&state.lock().await.db)
            .unwrap()
            .len();
        for extra in [
            json!({"throughMessageId":"missing"}),
            json!({"throughMessageId":"assistant-0","messageAround":"assistant-1","messageLimit":2}),
        ] {
            let mut params = extra;
            params["sessionId"] = json!(source.id);
            let error = handle_request(state.clone(), "session.fork", params, tx.clone())
                .await
                .unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "NOT_FOUND");
        }
        let st = state.lock().await;
        assert_eq!(sessions::list_sessions(&st.db).unwrap().len(), count);
        assert_eq!(
            sessions::get_session(&st.db, &source.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            24
        );
        assert_eq!(
            sessions::get_session(&st.db, page["session"]["id"].as_str().unwrap())
                .unwrap()
                .unwrap()
                .messages
                .len(),
            24
        );
    }

    #[tokio::test]
    async fn session_tool_content_detail_rpc_roundtrip_and_validation() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let session = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let other = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let tool = serde_json::from_value(json!({
            "id":"tool-detail", "role":"tool", "content":"x".repeat(100_000),
            "toolName":"Read", "toolResult":{"text":"y".repeat(100_000)},
            "createdAt":"2025-05-01T00:00:00Z"
        }))
        .unwrap();
        sessions::append_message(&app.db, &session.id, &tool, None).unwrap();
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        let page = handle_request(state.clone(), "session.get", json!({
            "id":session.id, "conversationLimit":10, "contentLimit":65536, "toolContentLimit":4096,
            "historyByteBudget":524288, "historyRecordBudget":256
        }), tx.clone()).await.unwrap();
        assert_eq!(
            page["session"]["messages"][0]["content"]
                .as_str()
                .unwrap()
                .len(),
            4096
        );
        assert_eq!(page["session"]["messages"][0]["displayTruncated"], true);
        let detail = handle_request(
            state.clone(),
            "session.getMessage",
            json!({
                "id":session.id, "messageId":"tool-detail"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            detail["message"]["content"].as_str().unwrap().len(),
            100_000
        );
        assert_eq!(
            detail["message"]["toolResult"]["text"]
                .as_str()
                .unwrap()
                .len(),
            100_000
        );
        assert!(detail["message"].get("displayTruncated").is_none());
        for params in [
            json!({"id":other.id,"messageId":"tool-detail"}),
            json!({"id":session.id,"messageId":"unknown"}),
            json!({"id":"missing","messageId":"tool-detail"}),
        ] {
            let response = handle_request(state.clone(), "session.getMessage", params, tx.clone())
                .await
                .unwrap();
            assert!(response["message"].is_null());
        }
        for params in [
            json!({}),
            json!({"id":session.id}),
            json!({"id":null,"messageId":"x"}),
            json!({"id":"../escape","messageId":"x"}),
            json!({"id":session.id,"messageId":0}),
            json!({"id":session.id,"messageId":""}),
        ] {
            let error = handle_request(state.clone(), "session.getMessage", params, tx.clone())
                .await
                .unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        }
        for limit in [json!(0), json!(-1), json!(null), json!(1.5), json!("4096")] {
            assert!(handle_request(
                state.clone(),
                "session.get",
                json!({"id":session.id,"toolContentLimit":limit}),
                tx.clone()
            )
            .await
            .is_err());
        }
        assert!(handle_request(
            state.clone(),
            "session.get",
            json!({
                "id":session.id, "summaryOnly":true, "toolContentLimit":4096
            }),
            tx
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn assistant_time_awareness_settings_roundtrip() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        for enabled in [true, false] {
            handle_request(
                state.clone(),
                "settings.set",
                json!({"assistantTimeAwareness": enabled}),
                tx.clone(),
            )
            .await
            .unwrap();
            let read = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap();
            assert_eq!(read["assistantTimeAwareness"], enabled);
        }
        for invalid in [json!(null), json!(1), json!("true"), json!({})] {
            assert!(handle_request(
                state.clone(),
                "settings.set",
                json!({"assistantTimeAwareness":invalid}),
                tx.clone()
            )
            .await
            .is_err());
        }
        drop(state);
        let reopened = AppState::open(dir.path()).unwrap();
        assert_eq!(
            reopened.db.get_setting("app").unwrap().unwrap()["assistantTimeAwareness"],
            false
        );
    }

    #[tokio::test]
    async fn assistant_name_settings_roundtrip_and_validation() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        handle_request(
            state.clone(),
            "settings.set",
            json!({"assistantPersona":"Keep this role", "assistantName":"Star"}),
            tx.clone(),
        )
        .await
        .unwrap();
        for invalid in [
            json!(null),
            json!(12),
            json!(true),
            json!("x".repeat(41)),
            json!("🌟".repeat(21)),
            json!("bad\nname"),
        ] {
            assert!(handle_request(
                state.clone(),
                "settings.set",
                json!({"assistantName":invalid}),
                tx.clone()
            )
            .await
            .is_err());
        }
        assert_eq!(
            handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap()["assistantName"],
            "Star"
        );
        drop(state);
        let mut app = AppState::open(dir.path()).unwrap();
        assert_eq!(
            app.db.get_setting("app").unwrap().unwrap()["assistantName"],
            "Star"
        );
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        handle_request(
            state.clone(),
            "settings.set",
            json!({"assistantName":""}),
            tx.clone(),
        )
        .await
        .unwrap();
        let read = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(read["assistantName"], "");
        assert_eq!(read["assistantPersona"], "Keep this role");
    }

    #[tokio::test]
    async fn assistant_persona_settings_roundtrip_and_validation() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        handle_request(
            state.clone(),
            "settings.set",
            json!({"behaviorMode":"fast"}),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "settings.set",
            json!({"assistantPersona":"Call yourself Star"}),
            tx.clone(),
        )
        .await
        .unwrap();
        let read = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(read["assistantPersona"], "Call yourself Star");
        assert_eq!(read["behaviorMode"], "fast");
        for invalid in [
            json!(null),
            json!(12),
            json!(true),
            json!("x".repeat(8001)),
            json!("🌟".repeat(4001)),
        ] {
            assert!(handle_request(
                state.clone(),
                "settings.set",
                json!({"assistantPersona":invalid}),
                tx.clone()
            )
            .await
            .is_err());
        }
        assert_eq!(
            handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap()["assistantPersona"],
            "Call yourself Star"
        );
        handle_request(
            state.clone(),
            "settings.set",
            json!({"assistantPersona":""}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap()["assistantPersona"],
            ""
        );
        drop(state);
        let reopened = AppState::open(dir.path()).unwrap();
        assert_eq!(
            reopened.db.get_setting("app").unwrap().unwrap()["assistantPersona"],
            ""
        );
    }

    #[tokio::test]
    async fn assistant_identity_reuses_collaboration_without_direct_execution() {
        let root = std::env::var_os("PI_SCRATCH_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tempfile::tempdir_in(root).unwrap();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let state = Arc::new(Mutex::new(app));
        let (tx, _rx) = mpsc::unbounded_channel();
        let created = handle_request(
            state.clone(),
            "session.create",
            json!({"mode":"agent","permissionMode":"auto"}),
            tx.clone(),
        )
        .await
        .unwrap();
        let id = created["session"]["id"].as_str().unwrap();
        handle_request(
            state.clone(),
            "session.assistant.register",
            json!({"sessionId":id}),
            tx.clone(),
        )
        .await
        .unwrap();
        let status = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId":id,"includeDirectory":true}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(status["active"], true);
        assert_eq!(status["assistant"], true);
        let saved = handle_request(state.clone(), "tools.execute", json!({"sessionId":id,"toolCallId":"save-memory","toolName":"memory_save","args":{"scope":"daily","title":"RPC progress","content":"Review pending, not complete"},"mode":"agent"}), tx.clone()).await.unwrap();
        assert_ne!(saved["ok"], false, "{saved}");
        let directory = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId":id,"includeDirectory":true}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(
            directory.to_string().contains("RPC progress"),
            "{directory}"
        );
        handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled":false,"sessionIds":[],"assistantEnabled":false}),
            tx.clone(),
        )
        .await
        .unwrap();
        let error = handle_request(state.clone(), "tools.execute", json!({"sessionId":id,"toolCallId":"blocked-memory","toolName":"memory_save","args":{"scope":"daily","title":"Denied","content":"No permission"},"mode":"agent"}), tx.clone()).await.unwrap();
        assert_eq!(error["ok"], false);
        for tool in [
            "Bash",
            "Glob",
            "Grep",
            "Write",
            "Edit",
            "PatchEdit",
            "plugin_evil",
            "memory_execute",
            "plugin_pi_session_orchestrator_SessionTask ",
            "plugin_pi_session_orchestrator_Exec",
        ] {
            let error = handle_request(state.clone(), "tools.execute", json!({"sessionId":id,"toolCallId":"blocked-call","toolName":tool,"args":{},"mode":"agent","assistantCoordinator":false}), tx.clone()).await.unwrap_err();
            assert!(
                format!("{:?}", error).contains("PERMISSION_DENIED"),
                "{tool}: {error:?}"
            );
        }
        // Bounded read-only Read is admitted into normal path/permission checks,
        // never bypassing external-path prompts or sensitive-path denylists.
        let read_missing = handle_request(state.clone(), "tools.execute", json!({"sessionId":id,"toolCallId":"read-call","toolName":"Read","args":{},"mode":"agent"}), tx.clone()).await.unwrap();
        assert_eq!(
            read_missing["errorCode"], "INVALID_ARGUMENT",
            "{read_missing}"
        );
        handle_request(
            state.clone(),
            "session.configure",
            json!({"id":id,"mode":"agent","permissionMode":"auto"}),
            tx.clone(),
        )
        .await
        .unwrap();
        // A missing desktop runner must time out, not reject assistant identity.
        let forwarded = handle_request(state.clone(), "tools.execute", json!({"sessionId":id,"toolCallId":"ordinary-collaboration","toolName":"plugin_pi_session_orchestrator_SessionTask","args":{"action":"list"},"mode":"agent","timeoutMs":10}), tx.clone()).await.unwrap();
        assert_eq!(forwarded["errorCode"], "TOOL_TIMEOUT", "{forwarded}");
        let spawn = json!({"sourceSessionId":id,"pluginId":"pi.session-orchestrator","content":"Inspect only","title":"Ordinary worker","idempotencyKey":"assistant-spawn","notifyOnCompletion":false});
        let receipt = handle_request(
            state.clone(),
            "session.collaboration.spawn",
            spawn.clone(),
            tx.clone(),
        )
        .await
        .unwrap();
        let worker = receipt["sessionId"].as_str().unwrap();
        let replay = handle_request(
            state.clone(),
            "session.collaboration.spawn",
            spawn,
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(receipt["message"]["id"], replay["message"]["id"]);
        let session = handle_request(
            state.clone(),
            "session.get",
            json!({"id":worker}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(session["session"]["projectPath"].is_null());
        let linked = handle_request(
            state.clone(),
            "session.collaboration.status",
            json!({"sessionId":id}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(linked.to_string().contains(worker), "{linked}");
        let sent = handle_request(state.clone(), "session.collaboration.send", json!({"sourceSessionId":id,"pluginId":"pi.session-orchestrator","sessionId":worker,"content":"Report current progress only","kind":"message","idempotencyKey":"assistant-send","notifyOnCompletion":false}), tx.clone()).await.unwrap();
        assert_eq!(sent["message"]["targetSessionId"], worker);
        let nested = handle_request(state.clone(), "session.collaboration.spawn", json!({"sourceSessionId":worker,"pluginId":"pi.session-orchestrator","content":"Nested","idempotencyKey":"nested"}), tx.clone()).await.unwrap_err();
        assert!(format!("{nested:?}").contains("PERMISSION_DENIED"));
        handle_request(
            state.clone(),
            "session.configure",
            json!({"id":id,"mode":"agent","permissionMode":"ask"}),
            tx.clone(),
        )
        .await
        .unwrap();
        let escalated = handle_request(state.clone(), "session.collaboration.send", json!({"sourceSessionId":id,"pluginId":"pi.session-orchestrator","sessionId":worker,"content":"Do more","idempotencyKey":"escalation"}), tx.clone()).await.unwrap_err();
        assert!(format!("{escalated:?}").contains("PERMISSION_DENIED"));
        handle_request(
            state.clone(),
            "session.configure",
            json!({"id":id,"mode":"agent","permissionMode":"auto"}),
            tx.clone(),
        )
        .await
        .unwrap();
        let st = state.lock().await;
        assert!(crate::assistant_identity::is_assistant(&st.db, id).unwrap());
        assert!(crate::assistant_identity::require_executor(&st.db, id).is_err());
        assert!(st.plans.enter(&st.db, id, "turn", "call", "goal").is_err());
    }

    #[tokio::test]
    async fn allow_subagents_settings_roundtrip_preserves_other_settings() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(settings["allowSubagents"], true);
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "theme": "light", "allowSubagents": false }),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "enterToSend": false }),
            tx.clone(),
        )
        .await
        .unwrap();
        let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(settings["allowSubagents"], false);
        assert_eq!(settings["theme"], "light");
        assert_eq!(
            state.lock().await.db.get_setting("app").unwrap().unwrap()["allowSubagents"],
            false
        );
        let invalid = handle_request(
            state.clone(),
            "settings.set",
            json!({ "allowSubagents": "true" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.data.unwrap()["errorCode"], "INVALID_PARAMS");
        let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(settings["allowSubagents"], false);
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "allowSubagents": true }),
            tx.clone(),
        )
        .await
        .unwrap();
        let settings = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(settings["allowSubagents"], true);
        assert_eq!(settings["theme"], "light");
    }

    #[test]
    fn capability_errors_keep_their_protocol_code() {
        let missing_project = parse_capability_query(&json!({ "level": "project" }))
            .expect_err("project queries require a project path");
        assert_eq!(
            missing_project.data.unwrap()["errorCode"],
            "CAPABILITY_INVALID"
        );

        let unknown_level = parse_capability_query(&json!({ "level": "workspace" }))
            .expect_err("unknown capability levels are invalid");
        assert_eq!(
            unknown_level.data.unwrap()["errorCode"],
            "CAPABILITY_INVALID"
        );
        assert_eq!(
            scope_err("CAPABILITY_INVALID: missing project")
                .data
                .unwrap()["errorCode"],
            "CAPABILITY_INVALID"
        );
        assert_eq!(
            skill_err("CAPABILITY_INVALID: missing project")
                .data
                .unwrap()["errorCode"],
            "CAPABILITY_INVALID"
        );
        assert_eq!(
            capability_err("missing project").data.unwrap()["errorCode"],
            "CAPABILITY_INVALID"
        );
    }

    #[test]
    fn capability_target_requires_an_explicit_string_level() {
        // A missing or non-string level must not fall back to `global`: that
        // would write the capability into the wrong directory without telling
        // the caller.
        let missing = parse_capability_target(&json!({ "to": { "projectPath": "/p" } }), "to")
            .expect_err("a target without a level is invalid");
        assert_eq!(missing.code, 1002);
        assert_eq!(
            missing.data.as_ref().unwrap()["errorCode"],
            json!("INVALID_PARAMS")
        );

        let wrong_type = parse_capability_target(&json!({ "to": { "level": 5 } }), "to")
            .expect_err("a non-string level is invalid");
        assert_eq!(wrong_type.code, 1002);
        assert_eq!(
            wrong_type.data.as_ref().unwrap()["errorCode"],
            json!("INVALID_PARAMS")
        );

        let absent = parse_capability_target(&json!({}), "from")
            .expect_err("the named end of a move is required");
        assert_eq!(absent.code, 1002);

        let project = parse_capability_target(
            &json!({ "to": { "level": "project", "projectPath": "/p" } }),
            "to",
        )
        .unwrap();
        assert_eq!(project.level, CapabilityLevel::Project);
        let global =
            parse_capability_target(&json!({ "to": { "level": "global" } }), "to").unwrap();
        assert_eq!(global.level, CapabilityLevel::Global);
    }

    #[test]
    fn peek_jsonrpc_id_reads_a_string_id_from_a_truncated_prefix() {
        let prefix =
            r#"{"jsonrpc":"2.0","id":"abc-123","method":"session.replaceMessages","params":{"#;
        assert_eq!(peek_jsonrpc_id(prefix), json!("abc-123"));
    }

    #[test]
    fn peek_jsonrpc_id_reads_a_numeric_id() {
        assert_eq!(
            peek_jsonrpc_id(r#"{"jsonrpc":"2.0","id":7,"method":"x"}"#),
            json!(7)
        );
    }

    #[test]
    fn peek_jsonrpc_id_is_null_when_the_prefix_has_no_id() {
        assert_eq!(peek_jsonrpc_id("not json"), Value::Null);
        assert_eq!(peek_jsonrpc_id(""), Value::Null);
    }

    #[test]
    fn provider_alias_validation_keeps_a_stable_error_code() {
        let error = provider_rpc_err("MODEL_ALIAS_TOO_LONG: alias is too long");
        assert_eq!(error.code, 1002);
        assert_eq!(
            error.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("MODEL_ALIAS_TOO_LONG"))
        );
    }

    #[tokio::test]
    async fn project_create_returns_an_id_without_switching_workspace() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let path = data_dir.path().to_string_lossy().to_string();

        let result = handle_request(
            state.clone(),
            "projects.create",
            json!({ "path": path }),
            tx.clone(),
        )
        .await
        .unwrap();
        let project_id = result["project"]["id"].as_i64().unwrap();
        // A stored project path has one canonical spelling: resolved, with
        // forward slashes. Comparing against the raw platform spelling only
        // holds where the separator happens to be `/`.
        let canonical_path =
            crate::db::canonical_project_path(&path).expect("canonical project path");
        assert_eq!(result["project"]["path"], canonical_path.as_str());
        assert!(project_id > 0);

        let workspace = handle_request(
            state,
            "workspace.get",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(workspace["workspace"], Value::Null);
    }

    #[tokio::test]
    async fn project_group_update_rpc_adjusts_folders() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary = data_dir.path().join("primary");
        let extra = data_dir.path().join("extra");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&extra).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let created = handle_request(
            state.clone(),
            "project.group.create",
            json!({ "name": "Editable", "folders": [primary] }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let group_id = created["group"]["id"].as_str().unwrap();
        let updated = handle_request(
            state,
            "project.group.update",
            json!({
                "groupId": group_id,
                "name": "Adjusted",
                "folders": [created["group"]["primaryPath"], extra]
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(updated["group"]["name"], "Adjusted");
        assert_eq!(updated["group"]["roots"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn project_group_rpc_roundtrips_context_and_roots() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary = data_dir.path().join("primary");
        let member = data_dir.path().join("member");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&member).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let created = handle_request(
            state.clone(),
            "project.group.create",
            json!({
                "name": "A named project",
                "folders": [primary, member]
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let group_id = created["group"]["id"].as_str().unwrap();
        assert_eq!(created["group"]["roots"].as_array().unwrap().len(), 2);

        let context = handle_request(
            state,
            "project.group.context",
            json!({ "path": created["group"]["primaryPath"] }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(context["context"]["groupId"], group_id);
        assert_eq!(context["context"]["roots"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn project_memory_rpc_roundtrips_without_switching_workspace() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let path = data_dir.path().to_string_lossy().to_string();

        let saved = handle_request(
            state.clone(),
            "project.memory.set",
            json!({ "path": path, "content": "Use the staging database." }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(saved["memory"]["content"], "Use the staging database.");

        let loaded = handle_request(
            state.clone(),
            "project.memory.get",
            json!({ "path": data_dir.path() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(loaded["memory"]["content"], "Use the staging database.");

        let structured = handle_request(
            state,
            "project.memory.set",
            json!({
                "path": path,
                "entries": [{
                    "id": "deployment",
                    "title": "Deployment",
                    "content": "Use the staging database."
                }]
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(
            structured["memory"]["content"],
            "## Deployment\n\nUse the staging database."
        );
        assert_eq!(structured["memory"]["entries"][0]["id"], "deployment");
    }

    #[tokio::test]
    async fn memory_rpc_candidates_and_auto_save_enforce_scope_and_audit() {
        let data_dir = tempfile::tempdir().unwrap();
        let project_dir = data_dir.path().join("memory-project");
        fs::create_dir_all(&project_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let first = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(project_dir.to_string_lossy().to_string()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let second = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions::default(),
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        let initial = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId": first}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(initial["active"], false);
        state
            .lock()
            .await
            .db
            .set_setting(
                "activeMemory",
                &json!({"enabled": true, "sessionIds": ["deleted-pilot"]}),
            )
            .unwrap();
        let disabled = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled": false, "sessionIds": ["deleted-pilot"]}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(disabled["enabled"], false);
        assert_eq!(disabled["sessionIds"], json!([]));
        state
            .lock()
            .await
            .db
            .set_setting(
                "activeMemory",
                &json!({"enabled": true, "sessionIds": ["deleted-pilot"]}),
            )
            .unwrap();
        let repaired = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled": true, "sessionIds": ["deleted-pilot", first]}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(repaired["sessionIds"], json!([first]));
        // Each surface submits only the fields it owns; the host keeps the rest.
        let ids_only = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionIds": [first]}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(
            ids_only["enabled"], true,
            "enrolling keeps the stored switch"
        );
        let paused = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled": false}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(paused["enabled"], false);
        assert_eq!(
            paused["sessionIds"],
            json!([first]),
            "pausing keeps the enrollment list"
        );
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_err(),
            "a request that owns no field is rejected"
        );
        handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled": true}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        // Assistant-only patches own their field and are not rejected for
        // omitting the shared switch.
        let assistant_only = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"assistantEnabled": false}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(assistant_only["assistantEnabled"], false);
        assert_eq!(assistant_only["sessionIds"], json!([first]), "ids survive");
        handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"assistantEnabled": true}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        // A conversation dialog changes one membership, not the whole list.
        let removed = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionEnrollment": {"id": first, "enrolled": false}}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(removed["sessionIds"], json!([]));
        assert_eq!(removed["enabled"], true, "removal keeps the switch");
        let readded = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionEnrollment": {"id": first, "enrolled": true}}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(readded["sessionIds"], json!([first]));
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({"sessionEnrollment": {"id": "unknown-new-pilot", "enrolled": true}}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_err(),
            "an unknown conversation cannot be enrolled"
        );
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({"sessionIds": [first], "sessionEnrollment": {"id": first, "enrolled": true}}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_err(),
            "a list and a membership change cannot be mixed"
        );
        // The membership change obeys the same 100-session ceiling as a list
        // replacement, while re-enrolling a member and removal stay allowed.
        let mut capacity: Vec<String> = vec![first.to_string()];
        capacity.extend((0..99).map(|index| format!("stale-{index}")));
        state
            .lock()
            .await
            .db
            .set_setting(
                "activeMemory",
                &json!({"enabled": true, "sessionIds": capacity}),
            )
            .unwrap();
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({"sessionEnrollment": {"id": first, "enrolled": true}}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_ok(),
            "re-enrolling a member at capacity stays idempotent"
        );
        let idempotent = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionEnrollment": {"id": first, "enrolled": true}}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(idempotent["sessionIds"].as_array().unwrap().len(), 100);
        let trimmed = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionEnrollment": {"id": first, "enrolled": false}}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(trimmed["sessionIds"].as_array().unwrap().len(), 99);
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({"sessionEnrollment": {"id": first, "enrolled": true}}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_ok(),
            "one free slot accepts the conversation again"
        );
        // A list with no free slot rejects a new enrollment.
        let full: Vec<String> = (0..100).map(|index| format!("full-{index}")).collect();
        state
            .lock()
            .await
            .db
            .set_setting(
                "activeMemory",
                &json!({"enabled": true, "sessionIds": full}),
            )
            .unwrap();
        assert!(
            handle_request(
                state.clone(),
                "memory.settings.set",
                json!({"sessionEnrollment": {"id": first, "enrolled": true}}),
                mpsc::unbounded_channel().0
            )
            .await
            .is_err(),
            "a full list cannot grow through enrollment"
        );
        // Restore the single-conversation state the rest of the test expects.
        let restored = handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"sessionIds": [first]}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(restored["sessionIds"], json!([first]));
        assert!(handle_request(
            state.clone(),
            "memory.settings.set",
            json!({"enabled": true, "sessionIds": [first, "unknown-new-pilot"]}),
            mpsc::unbounded_channel().0
        )
        .await
        .is_err());
        let enabled = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId": first}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let excluded = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId": second}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(enabled["active"], true);
        assert_eq!(excluded["active"], false);
        let directory = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId":first,"includeDirectory":true}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(directory["directory"]["projectAvailable"], true);
        assert!(directory["directory"]["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["scope"] == "project"));
        assert!(enabled.get("directory").is_none());
        let hidden = handle_request(
            state.clone(),
            "memory.settings.get",
            json!({"sessionId":second,"includeDirectory":true}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(hidden.get("directory").is_none());
        let saved = handle_request(state.clone(), "tools.execute", json!({
            "sessionId": first, "toolName": "memory_save", "mode": "agent", "toolCallId": "memory-test-call", "turnId": "memory-test-turn",
            "args": {"scope": "project", "title": "API decision", "content": "Keep the API stable.", "kind": "decision"}
        }), mpsc::unbounded_channel().0).await.unwrap();
        assert_eq!(saved["ok"], true);

        let secret = handle_request(
            state.clone(),
            "memory.autoSave",
            json!({
                "sessionId": first,
                "title": "Credentials",
                "content": "api_key=do-not-store"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(secret.data.unwrap()["errorCode"], "INVALID_PARAMS");

        let created = handle_request(
            state.clone(),
            "memory.candidate.create",
            json!({
                "sessionId": first,
                "scope": "global",
                "title": "Release notes",
                "content": "Prefer concise release notes.",
                "kind": "preference",
                "source": "explicit-directive",
                "confidence": 0.96
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let candidate_id = created["candidate"]["id"].as_str().unwrap().to_string();

        let hidden = handle_request(
            state.clone(),
            "memory.candidate.list",
            json!({ "sessionId": second, "scope": "global" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(hidden["candidates"].as_array().unwrap().is_empty());

        let forbidden = handle_request(
            state.clone(),
            "memory.candidate.accept",
            json!({ "sessionId": second, "id": candidate_id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(forbidden.data.unwrap()["errorCode"], "FORBIDDEN");

        let accepted = handle_request(
            state.clone(),
            "memory.candidate.accept",
            json!({
                "sessionId": first,
                "id": candidate_id,
                "title": "Release note style",
                "content": "Keep release notes concise.",
                "confidence": 0.99
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(accepted["candidate"]["status"], "accepted");
        let repeated = handle_request(
            state.clone(),
            "memory.candidate.accept",
            json!({ "sessionId": first, "id": candidate_id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(repeated["candidate"]["status"], "accepted");

        let searched = handle_request(
            state.clone(),
            "memory.search",
            json!({ "sessionId": first, "scope": "global", "query": "release notes" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(searched["memories"][0]["title"], "Release note style");

        let rejected = handle_request(
            state.clone(),
            "memory.candidate.create",
            json!({
                "sessionId": first,
                "scope": "global",
                "title": "Rejected preference",
                "content": "Do not persist this.",
                "kind": "preference"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let rejected_id = rejected["candidate"]["id"].as_str().unwrap();
        let rejected = handle_request(
            state.clone(),
            "memory.candidate.reject",
            json!({ "sessionId": first, "id": rejected_id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(rejected["candidate"]["status"], "rejected");

        let audit = handle_request(
            state,
            "memory.audit",
            json!({ "limit": 50 }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let kinds: Vec<&str> = audit["entries"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["kind"].as_str())
            .collect();
        assert!(kinds.contains(&"memory_saved"));
        assert!(kinds.contains(&"memory_candidate_saved"));
        assert!(kinds.contains(&"memory_candidate_rejected"));
    }

    /// Append a user message through the RPC so the session's transcript file
    /// exists on disk, mirroring a renderer outbox append.
    async fn append_test_message(state: Arc<Mutex<AppState>>, session_id: &str, message_id: &str) {
        handle_request(
            state,
            "session.appendMessage",
            json!({
                "sessionId": session_id,
                "message": {
                    "id": message_id,
                    "role": "user",
                    "content": "hello",
                    "createdAt": "2025-05-01T00:00:00Z"
                }
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn attachment_session_exists_does_not_read_history() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app = AppState::open(data_dir.path()).unwrap();
        app.handshook = true;
        let fresh = sessions::create_session(&mut app.db, None, None, None, None, None).unwrap();
        let old = sessions::create_session(&mut app.db, None, None, None, None, None).unwrap();
        let state = Arc::new(Mutex::new(app));
        let tx = mpsc::unbounded_channel().0;
        let content = "history ".repeat(32 * 1024);
        for i in 0..32 {
            handle_request(
                state.clone(),
                "session.appendMessage",
                json!({
                    "sessionId": old.id,
                    "message": { "id": format!("history-{i}"), "role": "user",
                        "content": content, "createdAt": "2025-05-01T00:00:00Z" }
                }),
                tx.clone(),
            )
            .await
            .unwrap();
        }
        for id in [&fresh.id, &old.id] {
            let start = std::time::Instant::now();
            let detail = handle_request(
                state.clone(),
                "session.get",
                json!({ "id": id }),
                tx.clone(),
            )
            .await
            .unwrap();
            let bytes = serde_json::to_vec(&detail).unwrap().len();
            let full_elapsed = start.elapsed();
            let start = std::time::Instant::now();
            let result = handle_request(
                state.clone(),
                "session.exists",
                json!({ "id": id }),
                tx.clone(),
            )
            .await
            .unwrap();
            assert_eq!(result, json!({ "exists": true }));
            println!("attachment-check id={id}: full={bytes} bytes/{full_elapsed:?}; exists={} bytes/{:?}",
                serde_json::to_vec(&result).unwrap().len(), start.elapsed());
        }
        // A directory cannot be read as a transcript. The existence check must
        // still succeed because it is an indexed query, not a transcript read.
        let path = crate::transcripts::transcript_path(data_dir.path(), &old.id).unwrap();
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert_eq!(
            handle_request(
                state.clone(),
                "session.exists",
                json!({ "id": old.id }),
                tx.clone()
            )
            .await
            .unwrap(),
            json!({ "exists": true })
        );
        fs::remove_dir(&path).unwrap();
        state
            .lock()
            .await
            .db
            .conn()
            .execute(
                "UPDATE sessions SET deleted_at = 1 WHERE id = ?1",
                [&old.id],
            )
            .unwrap();
        assert_eq!(
            handle_request(
                state.clone(),
                "session.exists",
                json!({ "id": old.id }),
                tx.clone()
            )
            .await
            .unwrap(),
            json!({ "exists": false })
        );
        assert_eq!(
            handle_request(
                state.clone(),
                "session.exists",
                json!({ "id": "missing" }),
                tx.clone()
            )
            .await
            .unwrap(),
            json!({ "exists": false })
        );
        for params in [json!({}), json!({ "id": " " }), json!({ "id": 42 })] {
            assert!(
                handle_request(state.clone(), "session.exists", params, tx.clone())
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn projects_remove_deletes_project_sessions_and_transcripts() {
        let data_dir = tempfile::tempdir().unwrap();
        let project_dir = data_dir.path().join("project");
        fs::create_dir_all(&project_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let project_path = project_dir.to_string_lossy().to_string();
        let first = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(project_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let second = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(project_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        let mut transcripts = Vec::new();
        for (index, id) in [&first, &second].into_iter().enumerate() {
            append_test_message(state.clone(), id, &format!("message-{index}")).await;
            let transcript = crate::transcripts::transcript_path(data_dir.path(), id).unwrap();
            assert!(transcript.exists());
            transcripts.push(transcript);
        }

        let saved_memory = handle_request(
            state.clone(),
            "project.memory.set",
            json!({ "path": project_path, "content": "Use the staging database." }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(
            saved_memory["memory"]["content"],
            "Use the staging database."
        );

        let result = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(result["removed"], json!(true));
        assert_eq!(result["sessionsRemoved"], json!(2));

        let canonical =
            crate::db::canonical_project_path(&project_path).expect("canonical project path");
        let projects = handle_request(
            state.clone(),
            "projects.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|project| project["path"].as_str() != Some(canonical.as_str())));

        let listed = handle_request(
            state.clone(),
            "session.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        for id in [&first, &second] {
            assert!(listed["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .all(|session| session["id"].as_str() != Some(id.as_str())));
        }

        let memory = handle_request(
            state,
            "project.memory.get",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(memory["memory"]["content"], "");

        for transcript in transcripts {
            assert!(!transcript.exists());
        }
        assert!(project_dir.exists());
    }

    #[tokio::test]
    async fn projects_remove_keeps_sessions_of_other_projects() {
        let data_dir = tempfile::tempdir().unwrap();
        let removed_dir = data_dir.path().join("removed-project");
        let kept_dir = data_dir.path().join("kept-project");
        fs::create_dir_all(&removed_dir).unwrap();
        fs::create_dir_all(&kept_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let removed_path = removed_dir.to_string_lossy().to_string();
        let kept_path = kept_dir.to_string_lossy().to_string();
        let removed_session = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(removed_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let kept_session = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(kept_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        append_test_message(state.clone(), &removed_session, "removed-message").await;
        append_test_message(state.clone(), &kept_session, "kept-message").await;
        let kept_transcript =
            crate::transcripts::transcript_path(data_dir.path(), &kept_session).unwrap();
        assert!(kept_transcript.exists());

        let result = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": removed_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(result["removed"], json!(true));
        assert_eq!(result["sessionsRemoved"], json!(1));

        let listed = handle_request(
            state.clone(),
            "session.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let listed_sessions = listed["sessions"].as_array().unwrap();
        assert!(listed_sessions
            .iter()
            .any(|session| session["id"].as_str() == Some(kept_session.as_str())));
        assert!(!listed_sessions
            .iter()
            .any(|session| session["id"].as_str() == Some(removed_session.as_str())));
        assert!(kept_transcript.exists());

        let canonical_kept =
            crate::db::canonical_project_path(&kept_path).expect("canonical project path");
        let projects = handle_request(
            state,
            "projects.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|project| project["path"].as_str() == Some(canonical_kept.as_str())));
    }

    #[tokio::test]
    async fn projects_remove_unknown_path_is_idempotent() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));

        let blank = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": "   " }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect_err("a blank project path is invalid");
        assert_eq!(blank.code, 1002);
        assert_eq!(
            blank.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("INVALID_PARAMS"))
        );

        let missing = data_dir
            .path()
            .join("missing")
            .to_string_lossy()
            .to_string();
        let result = handle_request(
            state,
            "projects.remove",
            json!({ "path": missing }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(result["removed"], json!(false));
        assert_eq!(result["sessionsRemoved"], json!(0));
    }

    #[tokio::test]
    async fn projects_remove_refuses_stored_group_root() {
        let data_dir = tempfile::tempdir().unwrap();
        let grouped_dir = data_dir.path().join("grouped");
        let extra_dir = data_dir.path().join("extra");
        fs::create_dir_all(&grouped_dir).unwrap();
        fs::create_dir_all(&extra_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let grouped_path = grouped_dir.to_string_lossy().to_string();
        app_state
            .db
            .create_project_group(
                "Grouped",
                &[
                    grouped_path.clone(),
                    extra_dir.to_string_lossy().to_string(),
                ],
            )
            .unwrap();
        let state = Arc::new(Mutex::new(app_state));

        let error = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": grouped_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect_err("a stored project group root must not be removed");
        assert_eq!(error.code, 1002);
        assert_eq!(
            error.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("INVALID_PARAMS"))
        );

        let canonical =
            crate::db::canonical_project_path(&grouped_path).expect("canonical project path");
        let projects = handle_request(
            state,
            "projects.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|project| project["path"].as_str() == Some(canonical.as_str())));
    }

    /// A single-folder stored project group is just a wrapper around one
    /// project. Removing that project must succeed and delete the now-empty
    /// group record instead of locking the project in place (issue #572).
    #[tokio::test]
    async fn projects_remove_deletes_single_folder_stored_group() {
        let data_dir = tempfile::tempdir().unwrap();
        let solo_dir = data_dir.path().join("solo");
        fs::create_dir_all(&solo_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let solo_path = solo_dir.to_string_lossy().to_string();
        let group = app_state
            .db
            .create_project_group("Solo", std::slice::from_ref(&solo_path))
            .unwrap();
        assert!(!group.legacy);
        assert_eq!(group.roots.len(), 1);
        let state = Arc::new(Mutex::new(app_state));

        let result = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": solo_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect("a single-folder stored group must be removable");
        assert_eq!(result["removed"], json!(true));

        let canonical =
            crate::db::canonical_project_path(&solo_path).expect("canonical project path");
        let st = state.lock().await;
        assert!(st
            .db
            .stored_project_group_for_path(&canonical)
            .unwrap()
            .is_none());
        assert!(st
            .db
            .list_projects()
            .unwrap()
            .iter()
            .all(|project| project.path != canonical));
    }

    /// A running turn owns its session's tools, working directory, and
    /// transcript writes, so the bulk delete waits until the project is idle.
    #[tokio::test]
    async fn projects_remove_refuses_while_a_session_is_running() {
        let data_dir = tempfile::tempdir().unwrap();
        let project_dir = data_dir.path().join("busy-project");
        fs::create_dir_all(&project_dir).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let project_path = project_dir.to_string_lossy().to_string();
        let session_id = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                project_path: Some(project_path.clone()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));

        let started = handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": session_id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let turn_id = started["turnId"].as_str().unwrap().to_string();

        let error = handle_request(
            state.clone(),
            "projects.remove",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .expect_err("a running turn blocks the project delete");
        assert_eq!(error.code, 1008);
        assert_eq!(
            error.data.as_ref().and_then(|data| data.get("errorCode")),
            Some(&json!("CONFLICT"))
        );

        let canonical =
            crate::db::canonical_project_path(&project_path).expect("canonical project path");
        let projects = handle_request(
            state.clone(),
            "projects.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(projects["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|project| project["path"].as_str() == Some(canonical.as_str())));
        let listed = handle_request(
            state.clone(),
            "session.list",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(listed["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|session| session["id"].as_str() == Some(session_id.as_str())));

        handle_request(
            state.clone(),
            "session.endTurn",
            json!({ "turnId": turn_id, "status": "completed" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let removed = handle_request(
            state,
            "projects.remove",
            json!({ "path": project_path }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(removed["removed"], json!(true));
        assert_eq!(removed["sessionsRemoved"], json!(1));
    }

    #[tokio::test]
    async fn session_create_rpc_inherits_optional_permission_mode() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let parent_id = sessions::create_session_with_options(
            &app_state.db,
            sessions::SessionCreateOptions {
                permission_mode: Some("ask".into()),
                ..Default::default()
            },
        )
        .unwrap()
        .id;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let explicit = handle_request(
            state.clone(),
            "session.create",
            json!({
                "mode": "agent",
                "thinkingLevel": "high",
                "inheritPermissionFromSessionId": parent_id
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(explicit["session"]["thinkingLevel"], "high");
        assert_eq!(explicit["session"]["permissionMode"], "ask");

        let legacy = handle_request(
            state.clone(),
            "session.create",
            json!({ "mode": "agent" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(legacy["session"]["permissionMode"], "inherit");

        let arbitrary_permission = handle_request(
            state.clone(),
            "session.create",
            json!({ "mode": "agent", "permissionMode": "auto" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(arbitrary_permission["session"]["permissionMode"], "inherit");

        let invalid = handle_request(
            state.clone(),
            "session.create",
            json!({ "inheritPermissionFromSessionId": true }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.data.unwrap()["errorCode"], "INVALID_PARAMS");

        let malformed = handle_request(
            state,
            "session.create",
            json!({ "inheritPermissionFromSessionId": "" }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(malformed.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }

    #[tokio::test]
    async fn plugin_session_rpc_routes_the_full_p0_p1_surface() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let item = |external_id: &str| {
            json!({
                "externalId": external_id,
                "title": "Imported",
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:01Z",
                "messages": [{
                    "role": "user",
                    "content": "hello",
                    "createdAt": "2026-01-01T00:00:00Z"
                }]
            })
        };

        let imported = handle_request(
            state.clone(),
            "plugin.session.import",
            json!({
                "pluginId": "plugin.one",
                "source": "legacy",
                "sourceLabel": "Legacy",
                "externalId": "one",
                "title": "Imported",
                "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:01Z",
                "messages": [{
                    "role": "user",
                    "content": "hello",
                    "createdAt": "2026-01-01T00:00:00Z"
                }]
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        let session_id = imported["sessionId"].as_str().unwrap().to_string();

        let batch = handle_request(
            state.clone(),
            "plugin.session.importBatch",
            json!({
                "pluginId": "plugin.one",
                "source": "legacy",
                "sessions": [item("two"), item("three")]
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(batch["imported"], 2);

        let listed = handle_request(
            state.clone(),
            "plugin.session.list",
            json!({ "pluginId": "plugin.one", "source": "legacy" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(listed["items"].as_array().unwrap().len(), 3);

        let detail = handle_request(
            state.clone(),
            "plugin.session.get",
            json!({ "pluginId": "plugin.one", "sessionId": session_id }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(detail["originKind"], "imported");

        let messages = handle_request(
            state.clone(),
            "plugin.session.listMessages",
            json!({ "pluginId": "plugin.one", "sessionId": session_id }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(messages["items"][0]["origin"], "external");

        handle_request(
            state.clone(),
            "plugin.session.rename",
            json!({ "pluginId": "plugin.one", "sessionId": session_id, "title": "Renamed" }),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "plugin.session.delete",
            json!({ "pluginId": "plugin.one", "sessionId": session_id, "mode": "trash" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let denied = handle_request(
            state.clone(),
            "plugin.session.get",
            json!({ "pluginId": "plugin.two", "sessionId": session_id }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(denied.code, 1007);
        handle_request(
            state,
            "plugin.session.delete",
            json!({ "pluginId": "plugin.one", "sessionId": session_id, "mode": "purge" }),
            tx,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn plugin_usage_rpc_serves_read_only_fact_rows() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        // Three completed turns across two sessions: t2 carries all three
        // usage_json token kinds, t1 carries none (zeros), and t4 belongs to a
        // soft-deleted session so it must never appear. Different ended_at
        // values make the ASC ordering and the cursor page observable.
        let now = chrono::Utc::now().timestamp_millis();
        {
            let st = state.lock().await;
            let conn = st.db.conn();
            for (project_id, path, name) in [(1, "/tmp/p1", "P1"), (2, "/tmp/p2", "P2")] {
                conn.execute(
                    "INSERT INTO projects (id, path, name, created_at, last_opened_at) VALUES (?1, ?2, ?3, ?4, ?4)",
                    rusqlite::params![project_id, path, name, now],
                )
                .unwrap();
            }
            for (id, title, project) in [("s1", "", 1), ("s2", "Big", 2), ("s3", "Trashed", 1)] {
                conn.execute(
                    "INSERT INTO sessions (id, title, project_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
                    rusqlite::params![id, title, project, now],
                )
                .unwrap();
            }
            conn.execute(
                "UPDATE sessions SET deleted_at = ?1 WHERE id = 's3'",
                rusqlite::params![now],
            )
            .unwrap();
            // (id, session, ended, input, output, usage_json)
            let turn = |id: &str, session: &str, ended: i64, usage: Option<&str>| {
                conn.execute(
                    "INSERT INTO turns (id, session_id, status, provider_id, model_id, input_tokens, output_tokens, usage_json, started_at, ended_at)
                     VALUES (?1, ?2, 'completed', 'prov', 'model-a', ?3, ?4, ?5, ?6, ?7)",
                    rusqlite::params![id, session, 100, 200, usage, ended - 1_000, ended],
                )
                .unwrap();
            };
            turn("t1", "s1", now - 3_000, None);
            turn(
                "t2",
                "s2",
                now - 2_000,
                Some(
                    serde_json::json!({
                        "cacheReadTokens": 300,
                        "cacheWriteTokens": 400,
                        "reasoningTokens": 500
                    })
                    .to_string(),
                )
                .as_deref(),
            );
            turn(
                "t3",
                "s2",
                now - 1_000,
                Some(r#"{"cacheReadTokens":"bad"}"#),
            );
            turn("t4", "s3", now - 500, None);
        }

        const METHOD: &str = "plugin.usage.listTurns";

        // Missing pluginId is a client error, same as the session domain.
        let missing = handle_request(state.clone(), METHOD, json!({}), tx.clone())
            .await
            .unwrap_err();
        assert_eq!(missing.code, 1002);
        assert_eq!(missing.data.unwrap()["errorCode"], "INVALID_PARAMS");

        // Default window covers every turn; ordering is ended_at ASC and the
        // soft-deleted session's turn is absent.
        let page = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let turns = page["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 3, "t4 belongs to a trashed session");
        assert_eq!(turns[0]["turnId"], "t1");
        assert_eq!(turns[1]["turnId"], "t2");
        assert_eq!(turns[2]["turnId"], "t3");
        assert!(page["nextCursor"].is_null(), "no more rows, no cursor");
        // Row shape: counters and titles only, camelCase, no message fields.
        assert!(
            turns[0]["sessionTitle"].is_null(),
            "empty title maps to null"
        );
        assert_eq!(turns[1]["sessionTitle"], "Big");
        assert_eq!(turns[1]["sessionId"], "s2");
        assert_eq!(turns[1]["projectId"], 2);
        assert_eq!(turns[1]["providerId"], "prov");
        assert_eq!(turns[1]["modelId"], "model-a");
        assert_eq!(turns[1]["inputTokens"], 100);
        assert_eq!(turns[1]["outputTokens"], 200);
        assert_eq!(turns[1]["cacheReadTokens"], 300);
        assert_eq!(turns[1]["cacheWriteTokens"], 400);
        assert_eq!(turns[1]["reasoningTokens"], 500);
        // Missing usage_json yields zeros; a malformed one also yields zeros.
        assert_eq!(turns[0]["cacheReadTokens"], 0);
        assert_eq!(turns[0]["reasoningTokens"], 0);
        assert_eq!(turns[2]["cacheReadTokens"], 0);
        assert!(turns[0].get("content").is_none());
        assert!(turns[0].get("messages").is_none());

        // limit truncates and the returned cursor fetches exactly the rest.
        let page1 = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "limit": 2 }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(page1["turns"].as_array().unwrap().len(), 2);
        let cursor1 = page1["nextCursor"].as_str().unwrap();
        let page2 = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "limit": 2, "cursor": cursor1 }),
            tx.clone(),
        )
        .await
        .unwrap();
        let rest = page2["turns"].as_array().unwrap();
        assert_eq!(rest.len(), 1, "exactly the remaining row");
        assert_eq!(rest[0]["turnId"], "t3");
        assert!(page2["nextCursor"].is_null());

        // Filtering: sessionId and projectId narrow the facts.
        let only_s2 = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "sessionId": "s2" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let s2_turns = only_s2["turns"].as_array().unwrap();
        assert_eq!(s2_turns.len(), 2);
        assert!(s2_turns.iter().all(|t| t["sessionId"] == "s2"));

        let only_p1 = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "projectId": 1 }),
            tx.clone(),
        )
        .await
        .unwrap();
        let p1_turns = only_p1["turns"].as_array().unwrap();
        assert_eq!(p1_turns.len(), 1);
        assert_eq!(p1_turns[0]["sessionId"], "s1");

        // Explicit bounds exclude out-of-window turns.
        let windowed = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "fromMs": now - 1_500, "toMs": now }),
            tx.clone(),
        )
        .await
        .unwrap();
        let w = windowed["turns"].as_array().unwrap();
        assert_eq!(w.len(), 1, "only t3 ended inside the window");
        assert_eq!(w[0]["turnId"], "t3");

        // Client errors the host must reject: bad cursor, bad limit, bad
        // window, wrong types.
        for bad in [
            json!({ "pluginId": "p", "cursor": "not-a-cursor" }),
            json!({ "pluginId": "p", "limit": 0 }),
            json!({ "pluginId": "p", "limit": 501 }),
            json!({ "pluginId": "p", "limit": "ten" }),
            json!({ "pluginId": "p", "fromMs": -1 }),
            json!({ "pluginId": "p", "toMs": "now" }),
            json!({ "pluginId": "p", "fromMs": now, "toMs": now - 1_000 }),
            json!({
                "pluginId": "p",
                "fromMs": now - 366 * 24 * 3600 * 1000,
                "toMs": now
            }),
            json!({ "pluginId": "p", "fromMs": 0 }),
            json!({ "pluginId": "p", "sessionId": 7 }),
            json!({ "pluginId": "p", "sessionId": "" }),
            json!({ "pluginId": "p", "projectId": "seven" }),
        ] {
            let error = handle_request(state.clone(), METHOD, bad.clone(), tx.clone())
                .await
                .unwrap_err();
            assert_eq!(error.code, 1002, "{bad}");
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS", "{bad}");
        }

        // Null bounds match omitted bounds; the 365-day window edge is accepted.
        let null_bounds = handle_request(
            state.clone(),
            METHOD,
            json!({ "pluginId": "plugin.one", "fromMs": null, "toMs": null }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(null_bounds["turns"].as_array().unwrap().len(), 3);
        let edge = handle_request(
            state.clone(),
            METHOD,
            json!({
                "pluginId": "plugin.one",
                "fromMs": now - 365 * 24 * 3600 * 1000,
                "toMs": now
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(edge["turns"].as_array().unwrap().len(), 3);
    }

    fn available_test_shell_id() -> Option<String> {
        crate::tools::shell::catalog(None)
            .effective
            .map(|shell| shell.id)
    }

    fn alternate_available_test_shell_id(current: &str) -> Option<String> {
        crate::tools::shell::catalog(None)
            .choices
            .into_iter()
            .find(|shell| shell.available && shell.id != current)
            .map(|shell| shell.id)
    }

    #[cfg(windows)]
    fn sleeping_bash_command() -> &'static str {
        "Start-Sleep -Seconds 30"
    }

    #[cfg(not(windows))]
    fn sleeping_bash_command() -> &'static str {
        "sleep 30"
    }

    #[cfg(windows)]
    fn descendant_marker_bash_command(started: &Path, late: &Path) -> String {
        format!(
            "$null = Start-Process -FilePath powershell.exe -ArgumentList @('-NoLogo','-NoProfile','-Command',\"Start-Sleep -Milliseconds 1000; [IO.File]::WriteAllText('{}', 'late')\") -WindowStyle Hidden; [IO.File]::WriteAllText('{}', 'started'); Start-Sleep -Seconds 30",
            late.display(),
            started.display()
        )
    }

    #[cfg(not(windows))]
    fn descendant_marker_bash_command(started: &Path, late: &Path) -> String {
        format!(
            "(sleep 1; printf late > '{}') & printf started > '{}'; sleep 30",
            late.display(),
            started.display()
        )
    }

    #[cfg(windows)]
    fn output_bash_command() -> &'static str {
        "[Console]::Out.Write('out-π'); [Console]::Error.Write('err-π')"
    }

    #[cfg(not(windows))]
    fn output_bash_command() -> &'static str {
        "printf 'out-π'; printf 'err-π' >&2"
    }

    async fn wait_for_bash_registration(
        state: &Arc<Mutex<AppState>>,
        session_id: &str,
        tool_call_id: &str,
    ) {
        for _ in 0..500 {
            if state
                .lock()
                .await
                .active_bash_cancellations
                .contains_key(&(session_id.to_string(), tool_call_id.to_string()))
            {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("Bash cancellation was not registered");
    }

    async fn assert_bash_registry_empty(state: &Arc<Mutex<AppState>>) {
        assert!(state.lock().await.active_bash_cancellations.is_empty());
    }

    #[test]
    fn control_stdio_treats_os_resource_pressure_as_transient() {
        assert!(super::is_transient_io_error(&io::Error::from(
            io::ErrorKind::WouldBlock
        )));
        assert!(super::is_transient_io_error(&io::Error::from(
            io::ErrorKind::Interrupted
        )));
        assert!(super::is_transient_io_error(&io::Error::from_raw_os_error(
            11
        )));
        assert!(super::is_transient_io_error(&io::Error::from_raw_os_error(
            35
        )));
        assert!(!super::is_transient_io_error(&io::Error::from(
            io::ErrorKind::BrokenPipe
        )));
    }

    #[test]
    fn stdout_message_retries_partial_writes_without_duplication() {
        struct PartialWriter {
            bytes: Vec<u8>,
            blocked: bool,
        }

        impl Write for PartialWriter {
            fn write(&mut self, input: &[u8]) -> io::Result<usize> {
                if self.blocked {
                    self.blocked = false;
                    return Err(io::Error::from(io::ErrorKind::WouldBlock));
                }
                let written = input.len().min(2);
                self.bytes.extend_from_slice(&input[..written]);
                Ok(written)
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let mut writer = PartialWriter {
            bytes: Vec::new(),
            blocked: true,
        };
        assert!(super::write_stdout_message(&mut writer, "hello").is_ok());
        assert_eq!(writer.bytes, b"hello");
    }

    #[test]
    fn tool_workspace_follows_the_persisted_session_project() {
        let data_dir = tempfile::tempdir().unwrap();
        let project_a = data_dir.path().join("project-a");
        let project_b = data_dir.path().join("project-b");
        fs::create_dir_all(&project_a).unwrap();
        fs::create_dir_all(&project_b).unwrap();
        let mut state = AppState::open(data_dir.path()).unwrap();
        state.workspace.set(&project_b);
        let session = sessions::create_session(
            &state.db,
            Some("Project A".into()),
            Some("agent".into()),
            None,
            None,
            Some(project_a.to_string_lossy().into_owned()),
        )
        .unwrap();

        let resolved = PathBuf::from(
            resolve_tool_workspace(&state, &session.id)
                .unwrap()
                .unwrap(),
        );

        assert_eq!(
            crate::workspace::simple_canonicalize(&resolved).unwrap(),
            crate::workspace::simple_canonicalize(&project_a).unwrap()
        );
    }

    #[test]
    fn group_member_absolute_paths_use_only_registered_group_roots() {
        let data_dir = tempfile::tempdir().unwrap();
        let primary = data_dir.path().join("primary");
        let member = data_dir.path().join("member");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&member).unwrap();
        let state = AppState::open(data_dir.path()).unwrap();
        let group = state
            .db
            .create_project_group(
                "Grouped project",
                &[
                    primary.to_string_lossy().into(),
                    member.to_string_lossy().into(),
                ],
            )
            .unwrap();
        let session = sessions::create_session(
            &state.db,
            Some("Grouped task".into()),
            Some("agent".into()),
            None,
            None,
            Some(primary.to_string_lossy().into_owned()),
        )
        .unwrap();

        let member_file = member.join("README.md");
        let resolved =
            resolve_tool_workspace_for_call(&state, &session.id, &json!({ "path": member_file }))
                .unwrap()
                .unwrap();
        assert_eq!(
            crate::workspace::simple_canonicalize(Path::new(&resolved)).unwrap(),
            crate::workspace::simple_canonicalize(&member).unwrap()
        );
        assert_eq!(
            state
                .db
                .project_group_for_path(&resolved)
                .unwrap()
                .unwrap()
                .id,
            group.id
        );

        let outside = data_dir.path().join("outside").join("file.txt");
        let fallback =
            resolve_tool_workspace_for_call(&state, &session.id, &json!({ "path": outside }))
                .unwrap()
                .unwrap();
        assert_eq!(
            crate::workspace::simple_canonicalize(Path::new(&fallback)).unwrap(),
            crate::workspace::simple_canonicalize(&primary).unwrap()
        );
    }

    #[test]
    fn temporary_session_uses_its_own_scratch_workspace() {
        let data_dir = tempfile::tempdir().unwrap();
        let active_project = data_dir.path().join("active-project");
        fs::create_dir_all(&active_project).unwrap();
        let mut state = AppState::open(data_dir.path()).unwrap();
        state.workspace.set(&active_project);
        let session = sessions::create_session(
            &state.db,
            Some("Temporary".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();

        let resolved = PathBuf::from(
            resolve_tool_workspace(&state, &session.id)
                .unwrap()
                .unwrap(),
        );
        let expected = data_dir.path().join("scratch").join(&session.id);
        assert_eq!(resolved, expected);
        assert!(resolved.is_dir());
        assert_ne!(resolved, active_project);
        assert_eq!(
            resolve_plan_workspace(&state, &session.id).unwrap(),
            expected,
            "projectless Plan/Goal artifacts stay in the session scratch root"
        );
        assert_eq!(
            resolve_plan_workspace_if_available(&state, &session.id).unwrap(),
            Some(expected.clone()),
            "approval verifies the artifact against that same scratch root"
        );
        let turn_id = sessions::begin_turn(&state.db, &session.id, None, None).unwrap();
        state
            .plans
            .enter(
                &state.db,
                &session.id,
                &turn_id,
                "enter-goal-call",
                plans::KIND_GOAL,
            )
            .unwrap();
        let workspace = resolve_plan_workspace(&state, &session.id).unwrap();
        let proposal = state
            .plans
            .submit(
                &state.db,
                crate::plans::PlanSubmitParams {
                    workspace_root: &workspace,
                    session_id: &session.id,
                    turn_id: &turn_id,
                    tool_call_id: "submit-goal-call",
                    kind: plans::KIND_GOAL,
                    title: "Temporary goal",
                    markdown: "# Goal\n\nUse an explicit external path.\n\n## Acceptance criteria\n- done",
                    question: "Approve?",
                },
            )
            .unwrap();
        let artifact = proposal.artifact.as_ref().unwrap();
        assert!(artifact.relative_path.starts_with(".pi/goal/"));
        assert!(expected.join(&artifact.relative_path).is_file());
        let resolution = state
            .plans
            .resolve(
                &state.db,
                crate::plans::PlanResolveParams {
                    workspace_root: Some(&workspace),
                    proposal_id: &proposal.id,
                    session_id: &session.id,
                    turn_id: &turn_id,
                    tool_call_id: "submit-goal-call",
                    version: Some(proposal.version),
                    action: "approve",
                    target_permission_mode: Some("auto"),
                },
            )
            .unwrap();
        assert_eq!(resolution.status, plans::STATUS_APPROVED);
        assert_eq!(
            resolve_tool_workspace(&state, "legacy-missing-session")
                .expect_err("unknown sessions must not inherit the global workspace")
                .data
                .unwrap()["errorCode"],
            "SESSION_NOT_FOUND"
        );
    }

    #[tokio::test]
    async fn temporary_session_reads_and_writes_inside_its_scratch_workspace() {
        let data_dir = tempfile::tempdir().unwrap();
        let active_project = data_dir.path().join("active-project");
        fs::create_dir_all(&active_project).unwrap();
        let mut state = AppState::open(data_dir.path()).unwrap();
        state.workspace.set(&active_project);
        let session = sessions::create_session(
            &state.db,
            Some("Temporary".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let root = PathBuf::from(
            resolve_tool_workspace(&state, &session.id)
                .unwrap()
                .unwrap(),
        );
        let scratch = crate::scratch::session_dir(data_dir.path(), &session.id).unwrap();

        let written = crate::tools::execute_tool_with_path_access(
            Some(&root),
            Some(&scratch),
            "Write",
            &json!({ "path": "notes.txt", "content": "temporary" }),
            crate::tools::ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: false,
                hashline: None,
            },
        )
        .await;
        assert!(written.ok);
        assert_eq!(written.content["root"], "workspace");
        assert_eq!(
            fs::read_to_string(root.join("notes.txt")).unwrap(),
            "temporary"
        );

        let read = crate::tools::execute_tool_with_path_access(
            Some(&root),
            Some(&scratch),
            "Read",
            &json!({ "path": "notes.txt" }),
            crate::tools::ToolExecutionOptions {
                timeout_ms: None,
                bash_options: None,
                allow_external_paths: false,
                hashline: None,
            },
        )
        .await;
        assert!(read.ok);
        let content = read.content["content"].as_str().unwrap();
        assert!(content.contains("temporary"), "{content}");
        assert_eq!(read.content["tag"].as_str().unwrap().len(), 4);
        assert!(!active_project.join("notes.txt").exists());
    }

    #[tokio::test]
    async fn command_shell_settings_and_catalog_roundtrip() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(
            settings["defaultCommandShell"],
            crate::tools::shell::default_shell_id()
        );
        assert_eq!(settings["largePasteThreshold"], 600);

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "largePasteThreshold": 801 }),
            tx.clone(),
        )
        .await
        .unwrap();
        let updated = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(updated["largePasteThreshold"], 801);

        let invalid_threshold = handle_request(
            state.clone(),
            "settings.set",
            json!({ "largePasteThreshold": 0 }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            invalid_threshold.data.unwrap()["errorCode"],
            "INVALID_PARAMS"
        );

        let invalid = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": "not-a-shell" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.data.unwrap()["errorCode"], "COMMAND_SHELL_INVALID");

        let catalog = handle_request(state.clone(), "commandShells.list", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(
            catalog["configuredId"],
            crate::tools::shell::default_shell_id()
        );
        assert!(catalog["choices"].is_array());
        assert!(catalog["effective"].is_object() || catalog["effective"].is_null());
    }

    #[tokio::test]
    async fn prompt_enhancement_templates_round_trip_and_validate() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        // Nothing stored yet: the field is absent, so the renderer falls back
        // to the built-in default.
        let settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert!(settings.get("promptEnhancementUserTemplate").is_none());

        // A custom template and its switch persist unchanged.
        handle_request(
            state.clone(),
            "settings.set",
            json!({
                "promptEnhancementCustomTemplate": true,
                "promptEnhancementUserTemplate": "before {{draft}} after",
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        let stored = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(
            stored["promptEnhancementUserTemplate"],
            "before {{draft}} after"
        );
        assert_eq!(stored["promptEnhancementCustomTemplate"], true);

        // A user template without the draft variable would silently drop the
        // draft, so the write is rejected rather than normalized.
        let missing_variable = handle_request(
            state.clone(),
            "settings.set",
            json!({ "promptEnhancementUserTemplate": "no placeholder" }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            missing_variable.data.unwrap()["errorCode"],
            "INVALID_PARAMS"
        );

        // An oversized template is rejected too.
        let oversized = handle_request(
            state.clone(),
            "settings.set",
            json!({ "promptEnhancementUserTemplate": "x".repeat(8001) }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(oversized.data.unwrap()["errorCode"], "INVALID_PARAMS");

        // The system prompt is not overridable: a write carrying one is dropped
        // by normalization, so the store cannot hold a value that would never
        // be read.
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "promptEnhancementSystemPrompt": "custom system" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert!(
            handle_request(state.clone(), "settings.get", json!({}), tx.clone())
                .await
                .unwrap()
                .get("promptEnhancementSystemPrompt")
                .is_none()
        );

        // Writing a blank value means "restore the default": the override is
        // dropped rather than persisted as an empty string.
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "promptEnhancementUserTemplate": "   " }),
            tx,
        )
        .await
        .unwrap();
        let cleared = handle_request(
            state,
            "settings.get",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(cleared.get("promptEnhancementUserTemplate").is_none());
    }

    #[tokio::test]
    async fn settings_set_round_trips_an_explicitly_disabled_shortcut() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "keybindings": { "openSearch": null } }),
            tx.clone(),
        )
        .await
        .unwrap();
        let disabled = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        assert_eq!(disabled["keybindings"]["openSearch"], Value::Null);

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "theme": "light" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let preserved = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(preserved["keybindings"]["openSearch"], Value::Null);
    }

    #[tokio::test]
    async fn settings_set_round_trips_live_voice_without_changing_dictation_settings() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;
        let live_voice = json!({
            "enabled": false,
            "selectedBindingId": "codex-main",
            "bindings": [{
                "id": "codex-main",
                "adapterId": "codex-live",
                "providerId": "codex-account-a",
                "voice": "cove"
            }]
        });
        let dictation = json!({
            "enabled": true,
            "deviceId": "microphone-1",
            "languages": ["en"],
            "chineseVariant": "simplified",
            "modelId": "local-model"
        });

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "liveVoice": live_voice, "voice": dictation }),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "theme": "light" }),
            tx.clone(),
        )
        .await
        .unwrap();
        let stored = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();

        assert_eq!(stored["liveVoice"], live_voice);
        assert_eq!(stored["voice"], dictation);
        assert_eq!(stored["theme"], "light");
    }

    #[tokio::test]
    async fn settings_set_preserves_stored_shell_when_shell_is_omitted() {
        let Some(current_shell) = available_test_shell_id() else {
            return;
        };
        let Some(stored_shell) = alternate_available_test_shell_id(&current_shell) else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": stored_shell.clone() }),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "theme": "light" }),
            tx.clone(),
        )
        .await
        .unwrap();

        let settings = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(settings["defaultCommandShell"], stored_shell);
        assert_eq!(settings["theme"], "light");
    }

    #[tokio::test]
    async fn settings_set_same_shell_is_idempotent_during_an_active_turn() {
        let Some(current_shell) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Active settings".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;
        let full_settings = handle_request(state.clone(), "settings.get", json!({}), tx.clone())
            .await
            .unwrap();
        let turn_id = {
            let st = state.lock().await;
            sessions::begin_turn(&st.db, &session.id, None, None).unwrap()
        };

        let mut idempotent = full_settings;
        idempotent["defaultCommandShell"] = json!(current_shell.clone());
        idempotent["theme"] = json!("light");
        handle_request(state.clone(), "settings.set", idempotent, tx.clone())
            .await
            .unwrap();

        let settings = handle_request(state.clone(), "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(settings["defaultCommandShell"], current_shell);
        assert_eq!(settings["theme"], "light");

        let st = state.lock().await;
        sessions::end_turn(&st.db, &turn_id, "completed", None, None, false).unwrap();
    }

    #[tokio::test]
    async fn settings_set_rejects_a_genuine_shell_change_during_an_active_turn() {
        let Some(current_shell) = available_test_shell_id() else {
            return;
        };
        let Some(changed_shell) = alternate_available_test_shell_id(&current_shell) else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Shell settings".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": current_shell }),
            tx.clone(),
        )
        .await
        .unwrap();
        let turn_id = {
            let st = state.lock().await;
            sessions::begin_turn(&st.db, &session.id, None, None).unwrap()
        };

        let error = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": changed_shell }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(
            error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        let st = state.lock().await;
        sessions::end_turn(&st.db, &turn_id, "completed", None, None, false).unwrap();
    }

    #[tokio::test]
    async fn settings_set_allows_a_genuine_shell_change_when_idle() {
        let Some(current_shell) = available_test_shell_id() else {
            return;
        };
        let Some(changed_shell) = alternate_available_test_shell_id(&current_shell) else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;

        handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": current_shell }),
            tx.clone(),
        )
        .await
        .unwrap();
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": changed_shell.clone() }),
            tx.clone(),
        )
        .await
        .unwrap();

        let settings = handle_request(state, "settings.get", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(settings["defaultCommandShell"], changed_shell);
    }

    #[tokio::test]
    async fn settings_rejects_unavailable_or_cross_platform_shell() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let shell_id = crate::tools::shell::catalog(None)
            .choices
            .into_iter()
            .find(|choice| !choice.available)
            .map(|choice| choice.id)
            .unwrap_or_else(|| {
                if cfg!(windows) {
                    crate::tools::shell::BASH_ID.into()
                } else {
                    crate::tools::shell::WINDOWS_POWERSHELL_ID.into()
                }
            });

        let error = handle_request(
            state,
            "settings.set",
            json!({ "defaultCommandShell": shell_id }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "COMMAND_SHELL_INVALID");
    }

    #[tokio::test]
    async fn default_shell_setting_is_idle_only_across_turn_and_plan_work() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let agent = sessions::create_session(
            &app_state.db,
            Some("Agent".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let active_turn = sessions::begin_turn(&app_state.db, &agent.id, None, None).unwrap();
        let Some(current_shell) = available_test_shell_id() else {
            return;
        };
        let Some(changed_shell) = alternate_available_test_shell_id(&current_shell) else {
            return;
        };
        let state = Arc::new(Mutex::new(app_state));

        let active_error = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": changed_shell.clone() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(
            active_error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        {
            let st = state.lock().await;
            sessions::end_turn(&st.db, &active_turn, "completed", None, None, false).unwrap();
        }
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": changed_shell.clone() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();

        let plan = {
            let st = state.lock().await;
            let plan_session = sessions::create_session(
                &st.db,
                Some("Plan".into()),
                Some("plan".into()),
                None,
                None,
                Some(project.to_string_lossy().into_owned()),
            )
            .unwrap();
            let turn = sessions::begin_turn(&st.db, &plan_session.id, None, None).unwrap();
            let proposal = st
                .plans
                .submit(
                    &st.db,
                    PlanSubmitParams {
                        workspace_root: &project,
                        session_id: &plan_session.id,
                        turn_id: &turn,
                        tool_call_id: "submit-shell-gate",
                        kind: crate::plans::KIND_PLAN,
                        title: "Plan",
                        markdown: "# Plan",
                        question: "Proceed?",
                    },
                )
                .unwrap();
            (plan_session.id, turn, proposal)
        };

        let pending_error = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": current_shell.clone() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(
            pending_error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        let execution_id = {
            let st = state.lock().await;
            sessions::end_turn(&st.db, &plan.1, "completed", None, None, false).unwrap();
            let resolution = st
                .plans
                .resolve(
                    &st.db,
                    PlanResolveParams {
                        workspace_root: Some(&project),
                        proposal_id: &plan.2.id,
                        session_id: &plan.0,
                        turn_id: &plan.1,
                        tool_call_id: &plan.2.tool_call_id,
                        version: Some(plan.2.version),
                        action: "approve",
                        target_permission_mode: Some("ask"),
                    },
                )
                .unwrap();
            resolution.execution.unwrap().id
        };

        let queued_error = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": current_shell.clone() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(
            queued_error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        {
            let st = state.lock().await;
            st.plans.claim_execution(&st.db, &execution_id).unwrap();
        }
        let running_error = handle_request(
            state.clone(),
            "settings.set",
            json!({ "defaultCommandShell": current_shell.clone() }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(
            running_error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        {
            let st = state.lock().await;
            st.plans
                .finish_execution(&st.db, &execution_id, "completed", None)
                .unwrap();
        }
        handle_request(
            state,
            "settings.set",
            json!({ "defaultCommandShell": current_shell }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn bash_rejects_a_changed_shell_before_running_the_command() {
        let Some(current_shell_id) = available_test_shell_id() else {
            return;
        };
        let expected_shell_id = [
            crate::tools::shell::WINDOWS_POWERSHELL_ID,
            crate::tools::shell::CMD_ID,
            crate::tools::shell::GIT_BASH_ID,
            crate::tools::shell::BASH_ID,
        ]
        .into_iter()
        .find(|shell_id| *shell_id != current_shell_id)
        .unwrap();
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let marker = project.join("must-not-run.txt");
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Shell mismatch".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        #[cfg(windows)]
        let command = format!("[IO.File]::WriteAllText('{}', 'ran')", marker.display());
        #[cfg(not(windows))]
        let command = format!("touch '{}'", marker.display());

        let result = handle_request(
            state,
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "mismatch-call",
                "toolName": "Bash",
                "args": { "command": command },
                "expectedCommandShellId": expected_shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(expected_shell_id),
                "mode": "agent"
            }),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(result["errorCode"], "COMMAND_SHELL_CHANGED");
        assert_eq!(result["commandShellId"], current_shell_id);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn bash_rejects_a_stale_shell_dialect_before_permission_or_spawn() {
        let Some(current_shell_id) = available_test_shell_id() else {
            return;
        };
        let current_dialect = crate::tools::shell::dialect_for_id(&current_shell_id).unwrap();
        let stale_dialect = if current_dialect == "posix" {
            "powershell"
        } else {
            "posix"
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let marker = project.join("must-not-run-dialect.txt");
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Shell dialect mismatch".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let command = if cfg!(windows) {
            format!("[IO.File]::WriteAllText('{}', 'ran')", marker.display())
        } else {
            format!("touch '{}'", marker.display())
        };

        let result = handle_request(
            state,
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "dialect-mismatch",
                "toolName": "Bash",
                "args": { "command": command },
                "expectedCommandShellId": current_shell_id,
                "expectedCommandShellDialect": stale_dialect,
                "mode": "agent"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(result["errorCode"], "COMMAND_SHELL_CHANGED");
        assert_eq!(
            result["content"]["expectedCommandShellDialect"],
            stale_dialect
        );
        assert_eq!(result["content"]["commandShellDialect"], current_dialect);
        assert!(!marker.exists());
    }

    #[tokio::test]
    async fn tools_abort_before_approval_cleans_the_cancellation_registry() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Abort before approval".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let session_id = session.id.clone();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "abort-before-approval",
                    "toolName": "Bash",
                    "args": { "command": sleeping_bash_command() },
                    "expectedCommandShellId": shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                    "mode": "agent"
                }),
                tx,
            )
            .await
        });
        wait_for_bash_registration(&state, &session.id, "abort-before-approval").await;

        let aborted = handle_request(
            state.clone(),
            "tools.abort",
            json!({
                "sessionId": session.id,
                "toolCallId": "abort-before-approval"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(aborted["found"], true);
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), pending_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(result["errorCode"], "TOOL_ABORTED");
        assert_eq!(result["content"]["code"], "TOOL_ABORTED");
        assert_bash_registry_empty(&state).await;

        let second = handle_request(
            state,
            "tools.abort",
            json!({
                "sessionId": session.id,
                "toolCallId": "abort-before-approval"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(second["found"], false);
    }

    #[tokio::test]
    async fn permissions_pending_lists_the_open_request_until_resolved() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Pending permission read".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session_id = session.id.clone();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "pending-read",
                    "toolName": "Bash",
                    "args": { "command": sleeping_bash_command() },
                    "expectedCommandShellId": shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                    "mode": "agent"
                }),
                tx,
            )
            .await
        });
        let permission = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let permission: Value = serde_json::from_str(&permission).unwrap();
        assert_eq!(permission["method"], "permissions.request");
        let request_id = permission["params"]["requestId"]
            .as_str()
            .unwrap()
            .to_string();

        let listed = handle_request(
            state.clone(),
            "permissions.pending",
            json!({ "sessionId": session.id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let requests = listed["requests"].as_array().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["requestId"], request_id);
        assert_eq!(requests[0]["sessionId"], session.id);
        assert_eq!(requests[0]["toolName"], "Bash");
        assert_eq!(requests[0]["timeoutMs"], 120000);
        assert!(
            requests[0]["expiresAt"].as_str().unwrap() > requests[0]["createdAt"].as_str().unwrap()
        );
        assert!(requests[0]["remainingMs"].as_u64().unwrap() <= 120000);

        let other = handle_request(
            state.clone(),
            "permissions.pending",
            json!({ "sessionId": "another-session" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(other["requests"].as_array().unwrap().is_empty());

        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "deny" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let result = pending_task.await.unwrap().unwrap();
        assert_eq!(result["errorCode"], "TOOL_DENIED");

        let after = handle_request(
            state.clone(),
            "permissions.pending",
            json!({}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(after["requests"].as_array().unwrap().is_empty());
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn switching_a_live_session_to_auto_releases_its_pending_permission() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Live permission switch".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session_id = session.id.clone();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "live-permission-switch",
                    "toolName": "Bash",
                    "args": { "command": output_bash_command() },
                    "expectedCommandShellId": shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                    "mode": "agent"
                }),
                tx,
            )
            .await
        });
        let permission = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let permission: Value = serde_json::from_str(&permission).unwrap();
        assert_eq!(permission["method"], "permissions.request");

        let configured = handle_request(
            state.clone(),
            "session.configure",
            json!({
                "id": session.id,
                "mode": "agent",
                "permissionMode": "auto"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(configured["session"]["permissionMode"], "auto");

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), pending_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(result["ok"], true);
        let pending = handle_request(
            state.clone(),
            "permissions.pending",
            json!({ "sessionId": session.id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert!(pending["requests"].as_array().unwrap().is_empty());
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn tools_abort_during_permission_removes_the_pending_request() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Abort during approval".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session_id = session.id.clone();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "abort-during-approval",
                    "toolName": "Bash",
                    "args": { "command": sleeping_bash_command() },
                    "expectedCommandShellId": shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                    "mode": "agent"
                }),
                tx,
            )
            .await
        });
        let permission = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let permission: Value = serde_json::from_str(&permission).unwrap();
        assert_eq!(permission["method"], "permissions.request");
        assert_eq!(
            permission["params"]["commandShellId"],
            crate::tools::shell::catalog(None).effective.unwrap().id
        );
        let request_id = permission["params"]["requestId"]
            .as_str()
            .unwrap()
            .to_string();

        let aborted = handle_request(
            state.clone(),
            "tools.abort",
            json!({
                "sessionId": session.id,
                "toolCallId": "abort-during-approval"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(aborted["aborted"], true);
        let result = pending_task.await.unwrap().unwrap();
        assert_eq!(result["errorCode"], "TOOL_ABORTED");

        let late_resolution = handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "allow-once" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(late_resolution.data.unwrap()["errorCode"], "NOT_FOUND");
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn tools_abort_during_budget_wait_returns_without_running_bash() {
        use std::future::Future;
        let shell_id = available_test_shell_id().expect("test requires an available command shell");
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let marker = project.join("must-not-run.txt");
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            None,
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let budget = app_state.tool_budget.clone();
        let mut held = Vec::new();
        // Occupy the budget without spawning any processes.
        for index in 0..crate::tool_budget::MAX_IN_FLIGHT_SHELL {
            held.push(
                budget
                    .acquire(&format!("holder-{index}"), "Bash")
                    .await
                    .unwrap(),
            );
        }
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut rx) = mpsc::unbounded_channel();
        #[cfg(windows)]
        let command = format!("[IO.File]::WriteAllText('{}', 'ran')", marker.display());
        #[cfg(not(windows))]
        let command = format!("printf ran > '{}'", marker.display());
        let mut pending = Box::pin(handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "abort-during-budget",
                "toolName": "Bash",
                "args": { "command": command },
                "expectedCommandShellId": shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                "mode": "agent"
            }),
            tx,
        ));
        std::future::poll_fn(|cx| {
            assert!(pending.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        assert_eq!(
            budget.snapshot().queued,
            1,
            "handler must reach budget admission"
        );
        let aborted = handle_request(
            state.clone(),
            "tools.abort",
            json!({"sessionId": session.id, "toolCallId": "abort-during-budget"}),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(aborted["found"], true);
        let result = tokio::time::timeout(std::time::Duration::from_secs(1), pending)
            .await
            .expect("queued abort must not wait for the 30-second admission timeout")
            .unwrap();
        assert_eq!(result["errorCode"], "TOOL_ABORTED");
        assert_eq!(result["denied"], false);
        assert_eq!(budget.snapshot().queued, 0);
        assert_eq!(budget.snapshot().active, held.len());
        assert!(!marker.exists());
        assert!(
            rx.try_recv().is_err(),
            "queued command must emit no runner output"
        );
        assert_bash_registry_empty(&state).await;
        drop(held);
        let permit = budget.acquire(&session.id, "Bash").await.unwrap();
        drop(permit);
        assert_eq!(budget.snapshot().active, 0);
    }

    #[tokio::test]
    async fn tools_abort_during_execution_kills_bash_and_cleans_registry() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let started_marker = project.join("started.txt");
        let late_marker = project.join("late.txt");
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Abort execution".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let started_command = descendant_marker_bash_command(&started_marker, &late_marker);
        let session_id = session.id.clone();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "abort-during-execution",
                    "toolName": "Bash",
                    "args": { "command": started_command },
                    "expectedCommandShellId": shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                    "mode": "agent"
                }),
                tx,
            )
            .await
        });
        wait_for_bash_registration(&state, &session.id, "abort-during-execution").await;
        for _ in 0..100 {
            if started_marker.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            started_marker.exists(),
            "the command should have started before abort"
        );

        let aborted = handle_request(
            state.clone(),
            "tools.abort",
            json!({
                "sessionId": session.id,
                "toolCallId": "abort-during-execution"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(aborted["found"], true);
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), pending_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(result["errorCode"], "TOOL_ABORTED");
        tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
        assert!(
            !late_marker.exists(),
            "aborted descendants must not write later"
        );
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn bash_timeout_and_early_session_error_clean_the_registry() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Timeout".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let timeout_started = project.join("timeout-started.txt");
        let timeout_late = project.join("timeout-late.txt");
        let timeout_command = descendant_marker_bash_command(&timeout_started, &timeout_late);
        let timeout_result = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "timeout-call",
                "toolName": "Bash",
                "args": { "command": timeout_command },
                "expectedCommandShellId": shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                "timeoutMs": 1000,
                "mode": "agent"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(timeout_result["errorCode"], "TOOL_TIMEOUT");
        tokio::time::sleep(std::time::Duration::from_millis(1_500)).await;
        assert!(
            !timeout_late.exists(),
            "timed-out descendants must not write later"
        );
        assert_bash_registry_empty(&state).await;

        let early = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": "missing-session",
                "toolCallId": "early-error",
                "toolName": "Bash",
                "args": { "command": sleeping_bash_command() },
                "expectedCommandShellId": shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                "mode": "agent"
            }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(early.data.unwrap()["errorCode"], "SESSION_NOT_FOUND");
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn bash_output_is_streamed_with_shell_identity_and_unicode() {
        let Some(shell_id) = available_test_shell_id() else {
            return;
        };
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Output".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let result = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "output-call",
                "toolName": "Bash",
                "args": { "command": output_bash_command() },
                "expectedCommandShellId": shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(&shell_id),
                "mode": "agent"
            }),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["commandShellId"], shell_id);
        assert!(result["content"]["stdout"]
            .as_str()
            .unwrap()
            .contains("out-π"));
        assert!(result["content"]["stderr"]
            .as_str()
            .unwrap()
            .contains("err-π"));

        let mut streams = Vec::new();
        while let Ok(raw) = rx.try_recv() {
            let notification: Value = serde_json::from_str(&raw).unwrap();
            if notification["method"] == "tools.output" {
                assert_eq!(notification["params"]["commandShellId"], shell_id);
                streams.push(notification["params"]["stream"].clone());
            }
        }
        assert!(streams.iter().any(|stream| stream == "stdout"));
        assert!(streams.iter().any(|stream| stream == "stderr"));
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn bash_mismatch_does_not_register_a_cancellation() {
        let Some(current_shell_id) = available_test_shell_id() else {
            return;
        };
        let expected_shell_id = if current_shell_id == crate::tools::shell::BASH_ID {
            crate::tools::shell::CMD_ID
        } else {
            crate::tools::shell::BASH_ID
        };
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let result = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": "missing-session",
                "toolCallId": "mismatch-no-register",
                "toolName": "Bash",
                "args": { "command": "should-not-run" },
                "expectedCommandShellId": expected_shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(expected_shell_id),
                "mode": "agent"
            }),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(result["errorCode"], "COMMAND_SHELL_CHANGED");
        assert_bash_registry_empty(&state).await;
    }

    #[tokio::test]
    async fn plan_rpc_submits_immediately_and_roundtrips_execution_outbox() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        app_state.workspace.set(data_dir.path().join("other"));
        let session = sessions::create_session(
            &app_state.db,
            Some("Plan".into()),
            Some("plan".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let turn_id = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut notifications) = mpsc::unbounded_channel();
        let markdown = "  # Plan\n- implement  \n";

        let submitted = handle_request(
            state.clone(),
            "plans.submit",
            json!({
                "sessionId": session.id,
                "turnId": turn_id,
                "toolCallId": "submit-call",
                "title": "Build API",
                "markdown": markdown,
                "question": "Proceed?"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(submitted["status"], "pending");
        assert_eq!(submitted["proposal"]["title"], "Build API");
        assert_eq!(submitted["proposal"]["markdown"], markdown);
        assert_eq!(submitted["proposal"]["plan"], markdown);
        assert_eq!(submitted["proposal"]["question"], "Proceed?");
        assert_eq!(
            submitted["proposal"]["artifact"]["sizeBytes"],
            json!(markdown.len())
        );
        let artifact_path = submitted["proposal"]["artifact"]["relativePath"]
            .as_str()
            .unwrap();
        assert_eq!(
            fs::read(project.join(artifact_path)).unwrap(),
            markdown.as_bytes()
        );
        assert!(submitted["proposal"].get("expiresAt").is_some());
        let _submit_event: Value =
            serde_json::from_str(&notifications.recv().await.unwrap()).unwrap();
        let proposal_id = submitted["proposal"]["id"].as_str().unwrap();
        let version = submitted["proposal"]["version"].as_i64().unwrap();

        let configure_error = handle_request(
            state.clone(),
            "session.configure",
            json!({
                "id": session.id,
                "mode": "agent",
                "permissionMode": "auto"
            }),
            tx.clone(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            configure_error.data.unwrap()["errorCode"],
            "PLAN_CONFIGURATION_BLOCKED"
        );

        let pending = handle_request(
            state.clone(),
            "plans.pending",
            json!({ "sessionId": session.id }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(pending["plans"].as_array().unwrap().len(), 1);

        let resolved = handle_request(
            state.clone(),
            "plans.resolve",
            json!({
                "proposalId": proposal_id,
                "sessionId": session.id,
                "turnId": turn_id,
                "toolCallId": "submit-call",
                "version": version,
                "action": "approve",
                "targetPermissionMode": "auto"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(resolved["proposal"]["status"], "approved");
        assert_eq!(resolved["execution"]["state"], "queued");
        let execution_id = resolved["execution"]["id"].as_str().unwrap();

        let queued = handle_request(
            state.clone(),
            "plans.queuedExecutions",
            json!({}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(queued["executions"].as_array().unwrap().len(), 1);
        let claimed = handle_request(
            state.clone(),
            "plans.claimExecution",
            json!({ "executionId": execution_id }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(claimed["execution"]["state"], "running");
        let finished = handle_request(
            state,
            "plans.finishExecution",
            json!({ "executionId": execution_id, "status": "completed" }),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(finished["execution"]["state"], "completed");
    }

    #[tokio::test]
    async fn full_access_goal_submission_is_approved_without_a_user_gate() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Goal".into()),
            Some("goal".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        app_state
            .db
            .conn()
            .execute(
                "UPDATE sessions SET permission_mode = 'auto' WHERE id = ?1",
                rusqlite::params![session.id],
            )
            .unwrap();
        let turn_id = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, mut notifications) = mpsc::unbounded_channel();

        let submitted = handle_request(
            state.clone(),
            "plans.submit",
            json!({
                "sessionId": session.id,
                "turnId": turn_id,
                "toolCallId": "submit-goal-call",
                "kind": "goal",
                "title": "Ship the goal",
                "markdown": "# Goal\n\nShip it.\n\n## Acceptance criteria\n- tests pass\n",
                "question": "Approve?"
            }),
            tx.clone(),
        )
        .await
        .unwrap();

        assert_eq!(submitted["status"], "approved");
        assert_eq!(submitted["proposal"]["status"], "approved");
        assert_eq!(submitted["proposal"]["targetPermissionMode"], "auto");
        assert_eq!(submitted["execution"]["state"], "queued");
        let notification: Value =
            serde_json::from_str(&notifications.recv().await.unwrap()).unwrap();
        assert_eq!(notification["params"]["state"], "inactive");
        assert_eq!(notification["params"]["automatic"], true);
        let restored = handle_request(
            state.clone(),
            "plans.pending",
            json!({ "sessionId": session.id }),
            tx,
        )
        .await
        .unwrap();
        assert!(restored["plans"].as_array().unwrap().is_empty());
        assert_eq!(restored["checkpoint"]["id"], submitted["proposal"]["id"]);
        assert_eq!(restored["checkpoint"]["executionState"], "queued");
        let guard = state.lock().await;
        assert_eq!(
            sessions::session_permission_mode(&guard.db, &session.id)
                .unwrap()
                .as_deref(),
            Some("auto")
        );
        assert_eq!(
            sessions::session_mode(&guard.db, &session.id)
                .unwrap()
                .as_deref(),
            Some("agent")
        );
    }

    #[tokio::test]
    async fn plan_enter_rpc_accepts_the_active_agent_turn() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Agent".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let turn_id = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));

        let entered = handle_request(
            state.clone(),
            "plans.enter",
            json!({
                "sessionId": session.id,
                "turnId": turn_id,
                "toolCallId": "enter-call"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(entered["state"], "planning");
        assert_eq!(
            sessions::session_mode(&state.lock().await.db, &session.id)
                .unwrap()
                .as_deref(),
            Some("plan")
        );
    }

    #[tokio::test]
    async fn scheduled_run_rejects_contract_modes_before_creating_session_or_run() {
        // Plan and Goal both need a human to approve their proposal (D198), so
        // neither can be launched by the scheduler.
        for mode in ["plan", "goal"] {
            let data_dir = tempfile::tempdir().unwrap();
            let mut app_state = AppState::open(data_dir.path()).unwrap();
            app_state.handshook = true;
            let task = scheduled::create_task(
                &app_state.db,
                &json!({
                    "title": format!("{mode} schedule"),
                    "prompt": "run this",
                    "mode": mode
                }),
            )
            .unwrap();
            assert_eq!(task.mode, mode);
            app_state
                .db
                .set_setting("app", &json!({ "defaultMode": "agent" }))
                .unwrap();
            let state = Arc::new(Mutex::new(app_state));
            let (tx, _rx) = mpsc::unbounded_channel();

            let error =
                handle_request(state.clone(), "scheduled.run", json!({ "id": task.id }), tx)
                    .await
                    .unwrap_err();
            assert_eq!(
                error.data.unwrap()["errorCode"],
                "PLAN_REQUIRES_INTERACTIVE_SESSION",
                "{mode}"
            );

            let st = state.lock().await;
            let session_count: i64 = st
                .db
                .conn()
                .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
                .unwrap();
            let run_count: i64 = st
                .db
                .conn()
                .query_row("SELECT COUNT(*) FROM task_runs", [], |row| row.get(0))
                .unwrap();
            assert_eq!(session_count, 0, "{mode}");
            assert_eq!(run_count, 0, "{mode}");
        }
    }

    #[tokio::test]
    async fn scheduled_agent_task_ignores_global_plan_default() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let task = scheduled::create_task(
            &app_state.db,
            &json!({ "title": "Agent schedule", "prompt": "run this" }),
        )
        .unwrap();
        app_state
            .db
            .set_setting("app", &json!({ "defaultMode": "plan" }))
            .unwrap();
        let state = Arc::new(Mutex::new(app_state));

        let result = handle_request(
            state.clone(),
            "scheduled.run",
            json!({ "id": task.id }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(result["task"]["mode"], "agent");
        let st = state.lock().await;
        let mode = sessions::session_mode(&st.db, result["sessionId"].as_str().unwrap()).unwrap();
        assert_eq!(mode.as_deref(), Some("agent"));
        assert!(result["runId"].as_str().is_some());
    }

    #[tokio::test]
    async fn begin_turn_reports_agent_busy_without_creating_a_duplicate() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Busy".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let first = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));

        let (tx, _rx) = mpsc::unbounded_channel();
        let error = handle_request(
            state.clone(),
            "session.beginTurn",
            json!({ "sessionId": session.id }),
            tx,
        )
        .await
        .unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "AGENT_BUSY");

        let st = state.lock().await;
        let running: i64 = st
            .db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM turns
                 WHERE session_id = ?1 AND status = 'running'",
                [&session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(running, 1);
        drop(st);
        let st = state.lock().await;
        sessions::end_turn(&st.db, &first, "aborted", None, None, false).unwrap();
    }

    #[tokio::test]
    async fn smart_stop_rpc_validates_the_unanswered_tail_without_uploading_history() {
        for case in [
            "ok",
            "missing",
            "wrong-role",
            "late-output",
            "late-thinking",
            "late-user",
            "observed-user",
            "late-empty",
            "tool",
            "steering",
            "collaboration",
            "running",
            "oversized",
            "long-id",
        ] {
            let data_dir = tempfile::tempdir().unwrap();
            let mut app_state = AppState::open(data_dir.path()).unwrap();
            app_state.handshook = true;
            let session =
                sessions::create_session(&app_state.db, None, None, None, None, None).unwrap();
            let mut rows = vec![
                json!({"id":"old", "role":"user", "content":"retained history", "createdAt":"2025-05-01T00:00:00Z"}),
                json!({"id":"target", "role":"user", "content":"draft", "createdAt":"2025-05-01T00:00:01Z"}),
                json!({"id":"empty", "role":"assistant", "content":"", "createdAt":"2025-05-01T00:00:02Z"}),
            ];
            match case {
                "wrong-role" => rows[1]["role"] = json!("assistant"),
                "late-output" => rows[2]["content"] = json!("late answer"),
                "late-thinking" => rows[2]["thinking"] = json!("late reasoning"),
                "tool" => rows[2]["role"] = json!("tool"),
                "steering" => rows[1]["steering"] = json!(true),
                "late-user" | "observed-user" | "late-empty" => rows.push(json!({"id":"late", "role":if case == "late-empty" {"assistant"} else {"user"}, "content":"", "createdAt":"2025-05-01T00:00:03Z"})),
                _ => {}
            }
            for row in rows {
                let message = serde_json::from_value(row).unwrap();
                sessions::append_message(&app_state.db, &session.id, &message, None).unwrap();
            }
            if case == "collaboration" {
                // Seed persisted provenance directly, without forging an append receipt.
                let mut records =
                    crate::transcripts::read_transcript(data_dir.path(), &session.id).unwrap();
                records[1].meta = Some(json!({"sessionMessage":{"messageId":"delivery"}}));
                crate::transcripts::update_message(data_dir.path(), &session.id, &records[1])
                    .unwrap();
            }
            if case == "running" {
                sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
            }
            let before = serde_json::to_value(
                sessions::get_session(&app_state.db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages,
            )
            .unwrap();
            let state = Arc::new(Mutex::new(app_state));
            let target = if case == "missing" {
                "missing"
            } else {
                "target"
            };
            let long_id = "x".repeat(257);
            let ids = match case {
                "oversized" => vec![target; 1025],
                "long-id" => vec![target, long_id.as_str()],
                "observed-user" => vec![target, "empty", "late"],
                _ => vec![target, "empty"],
            };
            let input = json!({"sessionId":session.id, "smartStop":{"targetUserId":target, "expectedTailIds":ids}});
            let result = handle_request(
                state.clone(),
                "session.replaceMessages",
                input,
                mpsc::unbounded_channel().0,
            )
            .await;
            let st = state.lock().await;
            let after = serde_json::to_value(
                sessions::get_session(&st.db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages,
            )
            .unwrap();
            if case == "ok" {
                assert!(result.is_ok(), "{case}: {result:?}");
                assert_eq!(after, json!([before[0]]));
                assert!(
                    sessions::list_message_revisions(&st.db, &session.id, "target")
                        .unwrap()
                        .is_empty()
                );
            } else {
                assert!(result.is_err(), "{case} must fail closed");
                assert_eq!(after, before, "{case} must not mutate history");
            }
        }
    }

    #[tokio::test]
    async fn truncate_from_rpc_cuts_without_shipping_the_kept_prefix() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Large".into()),
            Some("agent".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let turn = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let prefix: sessions::UiMessage = serde_json::from_value(json!({
            "id": "u0",
            "role": "user",
            "content": "earlier",
            "createdAt": "2025-05-01T00:00:00Z"
        }))
        .unwrap();
        let root: sessions::UiMessage = serde_json::from_value(json!({
            "id": "u1",
            "role": "user",
            "content": "retry me",
            "createdAt": "2025-05-01T00:00:01Z"
        }))
        .unwrap();
        sessions::append_message(&app_state.db, &session.id, &prefix, Some(&turn)).unwrap();
        sessions::append_message(&app_state.db, &session.id, &root, Some(&turn)).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let result = handle_request(
            state.clone(),
            "session.truncateFrom",
            json!({ "sessionId": session.id, "fromMessageId": "u1" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["keptCount"], json!(1));
        assert_eq!(result["discardedCount"], json!(1));
        assert_eq!(result["abortedTurnId"], json!(turn));

        let detail = handle_request(
            state.clone(),
            "session.get",
            json!({ "id": session.id, "messageLimit": 10 }),
            tx,
        )
        .await
        .unwrap();
        let messages = detail["session"]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["id"], json!("u0"));

        let missing = handle_request(
            state,
            "session.truncateFrom",
            json!({ "sessionId": session.id, "fromMessageId": "gone" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert_eq!(missing.data.unwrap()["errorCode"], "NOT_FOUND");
    }

    /// D137: the audit row for a tool call must carry the three segments
    /// separately, so "the tool was slow" can be told apart from "the user
    /// took 20s to approve it".
    #[tokio::test]
    async fn tool_execute_audit_records_segmented_timing() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("note.txt"), "hello").unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Timing".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        // Read is low risk, so it auto-allows and never prompts — the run
        // therefore has a zero approval segment by construction.
        let result = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "tc-1",
                "toolName": "Read",
                "args": { "path": "note.txt" },
                "mode": "agent"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], json!(true), "read succeeded: {result}");

        let st = state.lock().await;
        let payload: String = st
            .db
            .conn()
            .query_row(
                "SELECT payload_json FROM audit_log WHERE kind = 'tool_execute' ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let payload: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(payload["toolName"], json!("Read"));
        assert_eq!(payload["prompted"], json!(false));
        // Auto-allowed, so the approval segment is bookkeeping only: assert it
        // is negligible rather than exactly zero, since a loaded test runner
        // can still spend a millisecond there.
        let permission_wait_ms = payload["permissionWaitMs"].as_u64().unwrap();
        assert!(
            permission_wait_ms < 100,
            "auto-allow does not wait: {permission_wait_ms}ms"
        );
        let execute_ms = payload["durationMs"].as_u64().unwrap();
        let overhead_ms = payload["overheadMs"].as_u64().unwrap();
        let total_ms = payload["totalMs"].as_u64().unwrap();
        assert!(
            total_ms >= execute_ms,
            "total {total_ms} covers execution {execute_ms}"
        );
        assert_eq!(
            overhead_ms,
            total_ms - execute_ms - permission_wait_ms,
            "segments add up to the total"
        );
    }

    #[tokio::test]
    async fn outside_paths_prompt_in_plan_and_auto_allows_after_mode_switch() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        let outside = data_dir.path().join("outside");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("note.txt");
        fs::write(&outside_file, "outside content").unwrap();

        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("External path permission".into()),
            Some("plan".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "plan",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let request_state = state.clone();
        let session_id = session.id.clone();
        let path = outside_file.to_string_lossy().into_owned();
        let path_for_request = path.clone();
        let pending = tokio::spawn(async move {
            handle_request(
                request_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "outside-plan-read",
                    "toolName": "Read",
                    "args": { "path": path_for_request },
                    "mode": "agent"
                }),
                notify_tx,
            )
            .await
        });

        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        assert_eq!(
            notification["params"]["reason"],
            "Accesses a path outside the session workspace"
        );
        assert_eq!(notification["params"]["argsPreview"]["path"], path);
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "deny" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let denied = pending.await.unwrap().unwrap();
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["errorCode"], "TOOL_DENIED");

        let request_state = state.clone();
        let session_id = session.id.clone();
        let path_for_request = path.clone();
        let (notify_tx2, mut notify_rx2) = mpsc::unbounded_channel();
        let allowed_pending = tokio::spawn(async move {
            handle_request(
                request_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "outside-plan-read-allowed",
                    "toolName": "Read",
                    "args": { "path": path_for_request },
                    "mode": "agent"
                }),
                notify_tx2,
            )
            .await
        });
        let notification = notify_rx2.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "allow-once" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let allowed = allowed_pending.await.unwrap().unwrap();
        assert_eq!(allowed["ok"], true);
        assert_eq!(allowed["content"]["root"], "external");
        let allowed_content = allowed["content"]["content"].as_str().unwrap();
        assert!(
            allowed_content.contains("outside content"),
            "{allowed_content}"
        );
        assert_eq!(allowed["content"]["tag"].as_str().unwrap().len(), 4);

        sessions::configure_session_with_thinking(
            &state.lock().await.db,
            &session.id,
            "plan",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let auto = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session.id,
                "toolCallId": "outside-plan-auto-read",
                "toolName": "Read",
                "args": { "path": outside_file.to_string_lossy() },
                "mode": "agent"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(auto["ok"], true);
        assert_eq!(auto["content"]["root"], "external");
    }

    #[tokio::test]
    async fn delegate_permission_scope_overrides_session_mode_without_opening_external_paths() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        let outside = data_dir.path().join("outside");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Delegate scope".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        // Session mode is `ask`: without a scope, Write prompts (ADR 0089).
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session.id,
            "agent",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let session_id = session.id.clone();
        let outside_path = outside.join("note.txt").to_string_lossy().into_owned();

        // 1. In-workspace Write under `permissionScope: accept-edits` resolves
        //    without a permission request, despite the session being in `ask`.
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let allowed = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session_id.clone(),
                "toolCallId": "delegate-write-scoped",
                "toolName": "Write",
                "args": { "path": "file.txt", "content": "delegated" },
                "mode": "agent",
                "permissionScope": "accept-edits"
            }),
            notify_tx,
        )
        .await
        .unwrap();
        assert_eq!(allowed["ok"], true);
        assert_eq!(allowed["content"]["root"], "workspace");
        // No permission request may arrive: the scope auto-allowed the write.
        // The channel is dropped with the request, so Ok(None) counts as clean.
        let stray =
            tokio::time::timeout(std::time::Duration::from_millis(100), notify_rx.recv()).await;
        match stray {
            Err(_) | Ok(None) => {}
            Ok(Some(text)) => {
                panic!("scoped in-workspace Write raised an unexpected notification: {text}")
            }
        }

        // 2. The same call without a scope prompts under the session's `ask`.
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let pending_state = state.clone();
        let pending_session_id = session_id.clone();
        let pending = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": pending_session_id,
                    "toolCallId": "delegate-write-unscoped",
                    "toolName": "Write",
                    "args": { "path": "file2.txt", "content": "delegated" },
                    "mode": "agent"
                }),
                notify_tx,
            )
            .await
        });
        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        assert_eq!(
            notification["params"]["reason"],
            "Modifies files in your workspace"
        );
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "allow-once" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(pending.await.unwrap().unwrap()["ok"], true);

        // 3. An external-path Write keeps prompting even under the scope: the
        //    scope only relaxes the session mode, never the path gate.
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let pending_state = state.clone();
        let pending_session_id = session_id.clone();
        let pending_outside_path = outside_path.clone();
        let pending = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": pending_session_id,
                    "toolCallId": "delegate-write-external",
                    "toolName": "Write",
                    "args": { "path": pending_outside_path, "content": "delegated" },
                    "mode": "agent",
                    "permissionScope": "accept-edits"
                }),
                notify_tx,
            )
            .await
        });
        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        assert_eq!(
            notification["params"]["reason"],
            "Accesses a path outside the session workspace"
        );
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "allow-once" }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        let allowed = pending.await.unwrap().unwrap();
        assert_eq!(allowed["ok"], true);
        assert_eq!(allowed["content"]["root"], "external");
    }

    /// Plan and Goal are contract modes, so a delegated `permissionScope` must
    /// not raise their permission surface: the session permission mode still
    /// decides, and the user still sees the prompt.
    #[tokio::test]
    async fn plan_session_ignores_delegate_permission_scope_and_still_prompts() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        let outside = data_dir.path().join("outside");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("note.txt");
        fs::write(&outside_file, "outside content").unwrap();

        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Plan delegate scope".into()),
            Some("plan".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let session_id = session.id.clone();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session_id,
            "plan",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        // 1. An external Read carrying `permissionScope: auto` still asks: the
        //    contract mode keeps the session's `ask` instead of the scope.
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let pending_state = state.clone();
        let pending_session_id = session_id.clone();
        let pending_path = outside_file.to_string_lossy().into_owned();
        let pending = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": pending_session_id,
                    "toolCallId": "plan-scoped-external-read",
                    "toolName": "Read",
                    "args": { "path": pending_path },
                    "mode": "agent",
                    "permissionScope": "auto"
                }),
                notify_tx,
            )
            .await
        });
        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        assert_eq!(
            notification["params"]["reason"],
            "Accesses a path outside the session workspace"
        );
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "deny" }),
            tx.clone(),
        )
        .await
        .unwrap();
        // A denied external Read never touches the file.
        let denied = pending.await.unwrap().unwrap();
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["denied"], true);
        assert_eq!(denied["errorCode"], "TOOL_DENIED");
        assert!(
            denied["content"].get("content").is_none(),
            "denied Read returned content: {denied}"
        );

        // 2. The same delegation on Bash keeps asking under `ask`; the prompt is
        //    denied, so the fixture command never runs.
        let command_shell_id = crate::tools::shell::default_shell_id();
        #[cfg(windows)]
        let plan_scope_bash_command = "[Console]::Out.Write('plan-scope-bash')";
        #[cfg(not(windows))]
        let plan_scope_bash_command = "printf plan-scope-bash";
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let pending_state = state.clone();
        let pending_session_id = session_id.clone();
        let pending = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": pending_session_id,
                    "toolCallId": "plan-scoped-bash",
                    "toolName": "Bash",
                    "args": { "command": plan_scope_bash_command },
                    "expectedCommandShellId": command_shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(command_shell_id),
                    "mode": "agent",
                    "permissionScope": "auto"
                }),
                notify_tx,
            )
            .await
        });
        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        assert_eq!(
            notification["params"]["reason"],
            "Runs a shell command in your workspace"
        );
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state.clone(),
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "deny" }),
            tx,
        )
        .await
        .unwrap();
        let denied = pending.await.unwrap().unwrap();
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["denied"], true);
        assert_eq!(denied["errorCode"], "TOOL_DENIED");
    }

    #[tokio::test]
    async fn builtin_delegate_without_permission_scope_inherits_auto_for_external_glob() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        let outside = data_dir.path().join("outside");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let outside_file = outside.join("delegate-note.txt");
        fs::write(&outside_file, "outside content").unwrap();

        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Auto delegate external glob".into()),
            Some("agent".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let session_id = session.id.clone();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session_id,
            "agent",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let outside_path = outside.to_string_lossy().into_owned();

        // A builtin fixer inherits the parent mode, so the same external Glob
        // that triggered the reported card is allowed in auto without a scope.
        let result = handle_request(
            state,
            "tools.execute",
            json!({
                "sessionId": session_id,
                "toolCallId": "delegate-external-glob-auto",
                "toolName": "Glob",
                "args": { "path": outside_path, "pattern": "**/*", "limit": 10 },
                "mode": "agent"
            }),
            notify_tx,
        )
        .await
        .unwrap();
        assert_eq!(result["ok"], true, "external auto Glob failed: {result}");
        // External Glob results are absolute rather than carrying a root field.
        let canonical_outside_file = crate::workspace::simple_canonicalize(&outside_file).unwrap();
        assert_eq!(
            result["content"]["matches"][0],
            json!(canonical_outside_file.to_string_lossy()),
        );

        let stray =
            tokio::time::timeout(std::time::Duration::from_millis(100), notify_rx.recv()).await;
        match stray {
            Err(_) | Ok(None) => {}
            Ok(Some(text)) => {
                panic!("auto external Glob raised an unexpected notification: {text}")
            }
        }
    }

    #[tokio::test]
    async fn plan_authorization_uses_durable_mode_and_keeps_bash_permission_semantics() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Plan".into()),
            Some("plan".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let session_id = session.id.clone();
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session_id,
            "plan",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();
        let command_shell_id = crate::tools::shell::default_shell_id();
        #[cfg(windows)]
        let plan_bash_command = "[Console]::Out.Write('plan-bash')";
        #[cfg(not(windows))]
        let plan_bash_command = "printf plan-bash";

        for (tool_name, args, expected) in [
            (
                "Write",
                json!({ "path": "ignored.txt", "content": "no" }),
                "WRITE_DISABLED_IN_PLAN",
            ),
            (
                "Edit",
                json!({ "path": "ignored.txt", "tag": "ABCD", "ops": "PUT 1.=1:\n+b\n" }),
                "EDIT_DISABLED_IN_PLAN",
            ),
            ("plugin_demo_run", json!({}), "PLUGIN_DISABLED_IN_PLAN"),
            ("UnknownTool", json!({}), "TOOL_DISABLED_IN_PLAN"),
        ] {
            let result = handle_request(
                state.clone(),
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": format!("{tool_name}-call"),
                    "toolName": tool_name,
                    "args": args,
                    "mode": "agent"
                }),
                tx.clone(),
            )
            .await
            .unwrap();
            assert_eq!(result["errorCode"], expected, "{tool_name}");
            assert_eq!(result["ok"], false);
        }

        let bash = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session_id,
                "toolCallId": "bash-auto",
                "toolName": "Bash",
                "args": { "command": plan_bash_command },
                "expectedCommandShellId": command_shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(command_shell_id),
                "mode": "agent"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(bash["ok"], true);
        assert_eq!(bash["content"]["stdout"], "plan-bash");

        sessions::configure_session_with_thinking(
            &state.lock().await.db,
            &session_id,
            "plan",
            None,
            None,
            None,
            Some("ask"),
        )
        .unwrap();
        #[cfg(windows)]
        let ask_bash_command = "[Console]::Out.Write('ask-bash')";
        #[cfg(not(windows))]
        let ask_bash_command = "printf ask-bash";
        let (notify_tx, mut notify_rx) = mpsc::unbounded_channel();
        let pending_state = state.clone();
        let pending_task = tokio::spawn(async move {
            handle_request(
                pending_state,
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": "bash-ask",
                    "toolName": "Bash",
                    "args": { "command": ask_bash_command },
                    "expectedCommandShellId": command_shell_id,
                    "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(command_shell_id),
                    "mode": "agent"
                }),
                notify_tx,
            )
            .await
        });
        let notification = notify_rx.recv().await.unwrap();
        let notification: Value = serde_json::from_str(&notification).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        let request_id = notification["params"]["requestId"].as_str().unwrap();
        handle_request(
            state,
            "permissions.resolve",
            json!({ "requestId": request_id, "decision": "allow-once" }),
            tx,
        )
        .await
        .unwrap();
        let pending_result = pending_task.await.unwrap().unwrap();
        assert_eq!(pending_result["ok"], true);
    }

    #[tokio::test]
    async fn goal_authorization_reuses_the_durable_contract_mode_hard_deny() {
        let data_dir = tempfile::tempdir().unwrap();
        let project = data_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("Goal".into()),
            Some("goal".into()),
            None,
            None,
            Some(project.to_string_lossy().into_owned()),
        )
        .unwrap();
        let session_id = session.id.clone();
        // `auto` is the strongest permission mode; the deny must still win.
        sessions::configure_session_with_thinking(
            &app_state.db,
            &session_id,
            "goal",
            None,
            None,
            None,
            Some("auto"),
        )
        .unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        for (tool_name, args, expected) in [
            (
                "Write",
                json!({ "path": "ignored.txt", "content": "no" }),
                "WRITE_DISABLED_IN_PLAN",
            ),
            (
                "Edit",
                json!({ "path": "ignored.txt", "tag": "ABCD", "ops": "PUT 1.=1:\n+b\n" }),
                "EDIT_DISABLED_IN_PLAN",
            ),
            ("plugin_demo_run", json!({}), "PLUGIN_DISABLED_IN_PLAN"),
            ("UnknownTool", json!({}), "TOOL_DISABLED_IN_PLAN"),
        ] {
            let result = handle_request(
                state.clone(),
                "tools.execute",
                json!({
                    "sessionId": session_id,
                    "toolCallId": format!("goal-{tool_name}-call"),
                    "toolName": tool_name,
                    "args": args,
                    // A sidecar claiming Agent cannot widen the durable mode.
                    "mode": "agent"
                }),
                tx.clone(),
            )
            .await
            .unwrap();
            assert_eq!(result["errorCode"], expected, "{tool_name}");
            assert_eq!(result["ok"], false);
        }

        // Bash still follows the permission mode rather than the allowlist.
        #[cfg(windows)]
        let goal_bash_command = "[Console]::Out.Write('goal-bash')";
        #[cfg(not(windows))]
        let goal_bash_command = "printf goal-bash";
        let command_shell_id = crate::tools::shell::default_shell_id();
        let bash = handle_request(
            state.clone(),
            "tools.execute",
            json!({
                "sessionId": session_id,
                "toolCallId": "goal-bash-auto",
                "toolName": "Bash",
                "args": { "command": goal_bash_command },
                "expectedCommandShellId": command_shell_id,
                "expectedCommandShellDialect": crate::tools::shell::dialect_for_id(command_shell_id),
                "mode": "agent"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(bash["ok"], true);
        assert_eq!(bash["content"]["stdout"], "goal-bash");
    }

    #[tokio::test]
    async fn provider_model_cache_roundtrips_through_rpc() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let created = handle_request(
            state.clone(),
            "providers.create",
            json!({
                "name": "Local catalog",
                "baseUrl": "http://localhost:11434/v1",
                "authKind": "none",
                "defaultModelId": "model-a"
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        let provider_id = created["provider"]["id"].as_str().unwrap();

        let cached = handle_request(
            state.clone(),
            "providers.cacheModels",
            json!({
                "providerId": provider_id,
                "models": [
                    {
                        "modelId": "model-a",
                        "displayName": "Model A",
                        "capabilities": ["text"]
                    },
                    {
                        "modelId": "model-b",
                        "displayName": "Model B",
                        "capabilities": ["text", "reasoning"]
                    }
                ]
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(cached["cached"], 2);

        let listed = handle_request(
            state,
            "providers.listModels",
            json!({ "providerId": provider_id }),
            tx,
        )
        .await
        .unwrap();
        assert_eq!(listed["models"].as_array().unwrap().len(), 2);
        assert_eq!(listed["models"][1]["modelId"], "model-b");
        assert_eq!(listed["models"][1]["capabilities"][1], "reasoning");
    }

    #[tokio::test]
    async fn inflight_checkpoint_rpc_lifecycle() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session =
            sessions::create_session(&app_state.db, None, None, None, None, None).unwrap();
        let turn = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let saved = handle_request(
            state.clone(),
            "session.saveInflightMessage",
            json!({
                "sessionId": session.id,
                "turnId": turn,
                "message": {
                    "id": "a1",
                    "role": "assistant",
                    "content": "partial reply",
                    "createdAt": "2026-09-04T00:00:00.000Z",
                    "status": "streaming"
                }
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(saved, json!({ "ok": true, "saved": true }));

        // The sidecar is gone: the turn end promotes the checkpoint.
        let ended = handle_request(
            state.clone(),
            "session.endTurn",
            json!({
                "turnId": turn,
                "status": "aborted",
                "errorCode": "TURN_ABORTED",
                "createNotification": false,
                "recoverInflight": true
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(ended["ok"], json!(true));
        assert_eq!(ended["recovered"]["id"], json!("a1"));
        assert_eq!(ended["recovered"]["status"], json!("aborted"));
        assert_eq!(ended["recovered"]["content"], json!("partial reply"));

        let detail = handle_request(
            state.clone(),
            "session.get",
            json!({ "id": session.id }),
            tx.clone(),
        )
        .await
        .unwrap();
        let messages = detail["session"]["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["status"], json!("aborted"));
    }

    #[tokio::test]
    async fn notification_rpc_lifecycle() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let session = sessions::create_session(
            &app_state.db,
            Some("RPC task".into()),
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let turn = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        sessions::end_turn(&app_state.db, &turn, "completed", None, None, true).unwrap();
        let visible_turn = sessions::begin_turn(&app_state.db, &session.id, None, None).unwrap();
        let state = Arc::new(Mutex::new(app_state));
        let (tx, _rx) = mpsc::unbounded_channel();

        let ended_visible = handle_request(
            state.clone(),
            "session.endTurn",
            json!({
                "turnId": visible_turn,
                "status": "completed",
                "createNotification": false
            }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(ended_visible, json!({ "ok": true }));

        let listed = handle_request(
            state.clone(),
            "notification.list",
            json!({ "unreadOnly": true, "limit": 10 }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(listed["unreadCount"], 1);
        assert_eq!(listed["notifications"][0]["kind"], "task.completed");
        assert_eq!(listed["notifications"][0]["sessionTitle"], "RPC task");
        let id = listed["notifications"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let marked = handle_request(
            state.clone(),
            "notification.markRead",
            json!({ "id": id }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(marked, json!({ "ok": true }));
        let marked_all = handle_request(
            state.clone(),
            "notification.markAllRead",
            json!({}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(marked_all, json!({ "ok": true }));
        let cleared = handle_request(state.clone(), "notification.clear", json!({}), tx)
            .await
            .unwrap();
        assert_eq!(cleared, json!({ "ok": true }));

        let remaining: i64 = state
            .lock()
            .await
            .db
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[tokio::test]
    async fn plugin_labels_follow_the_pushed_app_language() {
        let data_dir = tempfile::tempdir().unwrap();
        let mut app_state = AppState::open(data_dir.path()).unwrap();
        app_state.handshook = true;
        let state = Arc::new(Mutex::new(app_state));
        let tx = mpsc::unbounded_channel().0;

        // A concrete app language in settings pins the locale even before the
        // shell pushes one.
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "language": "zh-CN" }),
            tx.clone(),
        )
        .await
        .unwrap();
        {
            let st = state.lock().await;
            assert_eq!(st.plugins.locale(), "zh-CN");
        }

        // `auto` is a setting, not a locale: the shell resolves it, and the
        // host must not start reading `zh-CN` off the raw value.
        handle_request(
            state.clone(),
            "settings.set",
            json!({ "language": "auto" }),
            tx.clone(),
        )
        .await
        .unwrap();
        {
            let st = state.lock().await;
            assert_eq!(st.plugins.locale(), "zh-CN");
        }

        let pushed = handle_request(
            state.clone(),
            "plugins.setLocale",
            json!({ "locale": "en-US" }),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(pushed["locale"], "en-US");
        {
            let st = state.lock().await;
            assert_eq!(st.plugins.locale(), "en-US");
        }

        // Neither an empty value nor `auto` overwrites the resolved locale.
        for value in [
            json!({ "locale": "" }),
            json!({ "locale": "auto" }),
            json!({}),
        ] {
            handle_request(state.clone(), "plugins.setLocale", value, tx.clone())
                .await
                .unwrap();
        }
        let st = state.lock().await;
        assert_eq!(st.plugins.locale(), "en-US");
    }
}
