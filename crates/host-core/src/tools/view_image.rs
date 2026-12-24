//! Bounded image reads behind the ordinary Host tool permission gate.
use super::{ignore_rules, ToolsExecuteResult};
use crate::workspace::{resolve_tool_path_with_external, simple_canonicalize};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const MAX_BYTES: u64 = 16 * 1024 * 1024;
type ImageError = (String, String);

fn error(message: impl Into<String>) -> ImageError {
    ("VIEW_IMAGE_FAILED".into(), message.into())
}

fn resolve_path(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    attachments: &Path,
    input: &str,
    allow_external: bool,
) -> Result<PathBuf, ImageError> {
    let input = input.trim();
    if input.is_empty() {
        return Err(error("An image file path is required."));
    }
    if let Some(relative) = input.strip_prefix("attachments/") {
        return resolve_tool_path_with_external(attachments, None, relative, allow_external)
            .map(|(path, _)| path)
            .map_err(error);
    }
    if Path::new(input).is_absolute() {
        // Preserve image viewing through an authorized root that is itself a
        // directory link. Child links still have to stay in an authorized root.
        if let Ok(path) = simple_canonicalize(Path::new(input)) {
            for root in [workspace, scratch, Some(attachments)]
                .into_iter()
                .flatten()
            {
                if simple_canonicalize(root).is_ok_and(|root| path.starts_with(root)) {
                    return Ok(path);
                }
            }
        }
    }
    let root = workspace
        .or(scratch)
        .ok_or_else(|| error("No session file root is available."))?;
    resolve_tool_path_with_external(root, scratch, input, allow_external)
        .map(|(path, _)| path)
        .map_err(error)
}

pub fn requires_external_permission(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    data_dir: &Path,
    args: &Value,
) -> bool {
    let Some(input) = args.get("path").and_then(Value::as_str) else {
        return false;
    };
    matches!(resolve_path(workspace, scratch, &data_dir.join("attachments"), input, false), Err((_, message)) if message == "PATH_OUTSIDE_WORKSPACE")
}

fn signature_mime_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else {
        None
    }
}

fn is_stored_attachment_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(parent) = path
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
    else {
        return false;
    };
    parent == "attachments"
        && name.len() == 64
        && name
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn mime_type(path: &Path, bytes: &[u8]) -> Result<&'static str, ImageError> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if extension.is_empty() && is_stored_attachment_path(path) {
        // User screenshots are stored content-addressed under
        // attachments/<sha256> with no extension; their bytes are authoritative.
        return signature_mime_type(bytes).ok_or_else(|| {
            error("ViewImage supports PNG, JPEG, WebP and GIF files only. Use BrowserPreview for HTML, or render the document to a supported image first.")
        });
    }
    let expected = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return Err(error("ViewImage supports PNG, JPEG, WebP and GIF files only. Use BrowserPreview for HTML, or render the document to a supported image first.")),
    };
    if signature_mime_type(bytes) != Some(expected) {
        return Err(error("ViewImage file signature does not match its extension; supply a real PNG, JPEG, WebP or GIF image."));
    }
    Ok(expected)
}

fn read_image(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    data_dir: &Path,
    args: &Value,
    allow_external: bool,
) -> Result<Value, ImageError> {
    let input = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| error("An image file path is required."))?;
    let path = resolve_path(
        workspace,
        scratch,
        &data_dir.join("attachments"),
        input,
        allow_external,
    )?;
    if ignore_rules::is_sensitive_path(&path) {
        return Err(ignore_rules::denied_error(input));
    }
    let metadata =
        std::fs::metadata(&path).map_err(|e| error(format!("Image metadata failed: {e}")))?;
    if !metadata.is_file() {
        return Err(error("Image path is not a regular file."));
    }
    let file = File::open(&path).map_err(|e| error(format!("Image open failed: {e}")))?;
    let info = file
        .metadata()
        .map_err(|e| error(format!("Image metadata failed: {e}")))?;
    if !info.is_file() {
        return Err(error("Image path is not a regular file."));
    }
    if info.len() > MAX_BYTES {
        return Err(error(
            "Image exceeds the 16 MiB viewing limit. Resize it first.",
        ));
    }
    // Bound the read itself as well: the file may grow after metadata was read.
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| error(format!("Image read failed: {e}")))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(error(
            "Image exceeds the 16 MiB viewing limit. Resize it first.",
        ));
    }
    let mime = mime_type(&path, &bytes)?;
    Ok(json!({"path":path,"mimeType":mime,"size":bytes.len(),"data":STANDARD.encode(&bytes)}))
}

pub async fn execute(
    workspace: Option<&Path>,
    scratch: Option<&Path>,
    data_dir: &Path,
    args: &Value,
    allow_external: bool,
) -> ToolsExecuteResult {
    let started = Instant::now();
    let workspace = workspace.map(Path::to_path_buf);
    let scratch = scratch.map(Path::to_path_buf);
    let data_dir = data_dir.to_path_buf();
    let args = args.clone();
    let result = tokio::task::spawn_blocking(move || {
        read_image(
            workspace.as_deref(),
            scratch.as_deref(),
            &data_dir,
            &args,
            allow_external,
        )
    })
    .await
    .unwrap_or_else(|e| Err(error(format!("Image reader failed: {e}"))));
    let (ok, content, error_code) = match result {
        Ok(content) => (true, content, None),
        Err((code, message)) => (false, json!({"error":message,"code":code}), Some(code)),
    };
    ToolsExecuteResult {
        tool_call_id: String::new(),
        ok,
        is_error: (!ok).then_some(true),
        content,
        duration_ms: started.elapsed().as_millis() as u64,
        denied: Some(false),
        error_code,
        command_shell_id: None,
    }
}
