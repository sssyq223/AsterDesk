use super::*;

/// Resolve only read references, before the ordinary external-path permission
/// and filesystem checks. A link never grants access to the data directory.
pub(super) fn resolve_read_args(
    state: &AppState,
    tool_name: &str,
    args: &mut Value,
) -> Result<(), JsonRpcError> {
    if tool_name != "Read" {
        return Ok(());
    }
    let Some(path) = args.get("path").and_then(Value::as_str) else {
        return Ok(());
    };
    if !path.starts_with("asterdesk:") {
        return Ok(());
    }
    let target =
        parse_id(path).ok_or_else(|| rpc_err(1002, "invalid session link", "INVALID_PARAMS"))?;
    if sessions::get_session_summary(&state.db, target)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
        .is_none()
    {
        return Err(rpc_err(
            1007,
            "referenced session not found",
            "SESSION_NOT_FOUND",
        ));
    }
    let transcript = crate::transcripts::transcript_path(&state.data_dir, target)
        .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    args["path"] = json!(transcript.to_string_lossy());
    Ok(())
}

fn parse_id(link: &str) -> Option<&str> {
    let rest = link.strip_prefix("asterdesk://session/")?;
    let id = if let Some((id, title)) = rest.split_once("?title=") {
        // Titles are display metadata. They can never supply a path or option.
        if !valid_title(title) {
            return None;
        }
        id
    } else {
        rest
    };
    (!id.is_empty()
        && id.len() <= 200
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'))
    .then_some(id)
}

fn valid_title(title: &str) -> bool {
    if title.len() > 24_000
        || title.contains(['#', '&', '?'])
        || title.chars().any(char::is_whitespace)
    {
        return false;
    }
    let mut bytes = Vec::with_capacity(title.len());
    let mut input = title.as_bytes().iter().copied();
    while let Some(byte) = input.next() {
        if byte == b'%' {
            let Some(high) = input.next().and_then(|value| (value as char).to_digit(16)) else {
                return false;
            };
            let Some(low) = input.next().and_then(|value| (value as char).to_digit(16)) else {
                return false;
            };
            bytes.push((high * 16 + low) as u8);
        } else {
            bytes.push(byte);
        }
    }
    std::str::from_utf8(&bytes).is_ok_and(|decoded| {
        decoded.encode_utf16().count() <= 2000
            && !decoded.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn copied_link_resolves_current_store_and_keeps_external_permission() {
        let data = tempfile::tempdir().unwrap();
        let mut app = AppState::open(data.path()).unwrap();
        app.handshook = true;
        let caller = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let target = sessions::create_session(&app.db, None, None, None, None, None).unwrap();
        let path = crate::transcripts::transcript_path(data.path(), &target.id).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            "{\"type\":\"message\",\"text\":\"handoff evidence\"}\n",
        )
        .unwrap();
        let link = format!("asterdesk://session/{}?title=Task%20title", target.id);
        let mut args = json!({"path":link,"offset":0,"limit":12});
        resolve_read_args(&app, "Read", &mut args).unwrap();
        assert_eq!(args["path"], path.to_string_lossy().as_ref());
        assert_eq!(args["limit"], 12);
        let scratch = scratch::session_dir(data.path(), &caller.id).unwrap();
        std::fs::create_dir_all(&scratch).unwrap();
        assert!(requires_external_path_permission(
            Some(scratch.to_str().unwrap()),
            Some(&scratch),
            "Read",
            &args,
            data.path()
        ));
        let state = Arc::new(Mutex::new(app));
        let permission = handle_request(
            state.clone(),
            "permissions.evaluate",
            json!({
                "sessionId":caller.id,"toolName":"Read","args":{"path":link}
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap();
        assert_eq!(permission["externalPathPermission"], true);
        assert_ne!(permission["decision"], "allow");
        for decision in ["deny", "allow-once"] {
            let request_state = state.clone();
            let caller_id = caller.id.clone();
            let request_link = link.clone();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let pending = tokio::spawn(async move {
                handle_request(request_state, "tools.execute", json!({
                    "sessionId":caller_id,"toolName":"Read","toolCallId":format!("reference-{decision}"),
                    "args":{"path":request_link,"offset":0,"limit":1},"mode":"agent"
                }), tx).await
            });
            let notice = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let notice: Value = serde_json::from_str(&notice).unwrap();
            assert_eq!(notice["method"], "permissions.request");
            assert_eq!(
                notice["params"]["argsPreview"]["path"],
                path.to_string_lossy().as_ref()
            );
            handle_request(
                state.clone(),
                "permissions.resolve",
                json!({
                    "requestId":notice["params"]["requestId"],"decision":decision
                }),
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap();
            let result = pending.await.unwrap().unwrap();
            assert_eq!(result["ok"], decision == "allow-once");
            if decision == "allow-once" {
                assert!(result["content"]["content"]
                    .as_str()
                    .unwrap()
                    .contains("handoff evidence"));
                assert_eq!(result["content"]["root"], "external");
            } else {
                assert_eq!(result["errorCode"], "TOOL_DENIED");
            }
        }
        let invalid = handle_request(
            state,
            "tools.execute",
            json!({
                "sessionId":caller.id,"toolName":"Read","toolCallId":"missing-reference",
                "args":{"path":"asterdesk://session/missing"},"mode":"agent"
            }),
            mpsc::unbounded_channel().0,
        )
        .await
        .unwrap_err();
        assert!(invalid.message.contains("not found"));
    }

    #[test]
    fn rejects_traversal_and_does_not_rewrite_mutations() {
        for link in [
            "asterdesk://session/../secrets",
            "asterdesk://session/a%2fb",
            "asterdesk://session/a?path=elsewhere",
            "asterdesk://session/a#b",
            "asterdesk://session/a/b",
            "asterdesk://session/a?title=%ZZ",
            "asterdesk://session/a?title=%00",
            "asterdesk://session/a?title=%FF",
        ] {
            assert!(parse_id(link).is_none(), "{link}");
        }
        let data = tempfile::tempdir().unwrap();
        let app = AppState::open(data.path()).unwrap();
        let mut args = json!({"path":"asterdesk://session/a"});
        resolve_read_args(&app, "Write", &mut args).unwrap();
        assert_eq!(args["path"], "asterdesk://session/a");
    }
}
