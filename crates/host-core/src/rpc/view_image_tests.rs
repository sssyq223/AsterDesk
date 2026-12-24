use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfixture";

async fn fixture(
    permission: &str,
    projectless: bool,
) -> (tempfile::TempDir, Arc<Mutex<AppState>>, String) {
    let data = tempfile::tempdir().unwrap();
    let project = data.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let mut app = AppState::open(data.path()).unwrap();
    app.handshook = true;
    let session = sessions::create_session(
        &app.db,
        None,
        Some("agent".into()),
        None,
        None,
        (!projectless).then(|| project.to_string_lossy().into_owned()),
    )
    .unwrap();
    sessions::configure_session_with_thinking(
        &app.db,
        &session.id,
        "agent",
        None,
        None,
        None,
        Some(permission),
    )
    .unwrap();
    (data, Arc::new(Mutex::new(app)), session.id)
}

async fn execute(
    state: Arc<Mutex<AppState>>,
    session: &str,
    call: &str,
    path: &Path,
    tx: mpsc::UnboundedSender<String>,
) -> Value {
    handle_request(state, "tools.execute", json!({
        "sessionId":session,"toolCallId":call,"toolName":"ViewImage","args":{"path":path},"mode":"agent"
    }), tx).await.unwrap()
}

#[tokio::test]
async fn view_image_full_access_reads_external_images_in_project_and_projectless_sessions() {
    for projectless in [false, true] {
        let (data, state, session) = fixture("auto", projectless).await;
        let path = data.path().join("external.PNG");
        std::fs::write(&path, PNG).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let result = execute(state, &session, "image", &path, tx).await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["content"]["mimeType"], "image/png");
        assert_eq!(result["content"]["size"], PNG.len());
        assert!(rx.try_recv().is_err(), "full access must not prompt");
    }
}

#[tokio::test]
async fn view_image_external_permission_lifecycle() {
    for mode in ["ask", "accept-edits"] {
        for decision in ["allow-once", "allow-session", "deny", "abort"] {
            let (data, state, session) = fixture(mode, false).await;
            let path = data.path().join("external.png");
            std::fs::write(&path, PNG).unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let task = tokio::spawn({
                let state = state.clone();
                let session = session.clone();
                let path = path.clone();
                async move { execute(state, &session, "image", &path, tx).await }
            });
            let notification = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let notification: Value = serde_json::from_str(&notification).unwrap();
            assert_eq!(notification["method"], "permissions.request");
            assert_eq!(notification["params"]["toolName"], "ViewImage");
            assert!(!task.is_finished());
            // The bytes are read after the decision, not staged before approval.
            std::fs::write(&path, b"\x89PNG\r\n\x1a\nafter approval").unwrap();
            if decision == "abort" {
                handle_request(
                    state.clone(),
                    "tools.abort",
                    json!({"sessionId":session,"toolCallId":"image"}),
                    mpsc::unbounded_channel().0,
                )
                .await
                .unwrap();
            } else {
                handle_request(
                    state.clone(),
                    "permissions.resolve",
                    json!({"requestId":notification["params"]["requestId"],"decision":decision}),
                    mpsc::unbounded_channel().0,
                )
                .await
                .unwrap();
            }
            let result = tokio::time::timeout(Duration::from_secs(5), task)
                .await
                .unwrap()
                .unwrap();
            if decision.starts_with("allow-") {
                assert_eq!(result["ok"], true, "{result}");
                assert_eq!(result["content"]["size"], 22);
                if decision == "allow-once" {
                    let next = handle_request(
                        state.clone(),
                        "permissions.evaluate",
                        json!({"sessionId":session,"toolName":"ViewImage","args":{"path":path}}),
                        mpsc::unbounded_channel().0,
                    )
                    .await
                    .unwrap();
                    assert!(next["decision"].is_null(), "Allow once must not persist");
                }
                if decision == "allow-session" {
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    assert_eq!(
                        execute(state.clone(), &session, "next", &path, tx).await["ok"],
                        true
                    );
                    assert!(rx.try_recv().is_err());
                }
            } else {
                assert_eq!(result["ok"], false);
                assert_eq!(
                    result["errorCode"],
                    if decision == "abort" {
                        "TOOL_ABORTED"
                    } else {
                        "TOOL_DENIED"
                    }
                );
                assert!(result["content"].get("data").is_none());
            }
        }
    }
}

#[tokio::test]
async fn view_image_contained_roots_formats_limits_and_sensitive_paths() {
    let (data, state, session) = fixture("ask", false).await;
    let scratch = scratch::session_dir(data.path(), &session).unwrap();
    let attachments = data.path().join("attachments");
    std::fs::create_dir_all(&scratch).unwrap();
    std::fs::create_dir_all(&attachments).unwrap();
    let project = data.path().join("project");
    let (tx, mut rx) = mpsc::unbounded_channel();
    for root in [&project, &scratch, &attachments] {
        let path = root.join("pixel.PNG");
        std::fs::write(&path, PNG).unwrap();
        let result = execute(state.clone(), &session, "contained", &path, tx.clone()).await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["content"]["mimeType"], "image/png");
    }
    for (name, bytes, mime) in [
        ("photo.jpg", &b"\xff\xd8\xffdata"[..], "image/jpeg"),
        ("old.gif", &b"GIF87adata"[..], "image/gif"),
        ("new.gif", &b"GIF89adata"[..], "image/gif"),
        ("pixel.webp", &b"RIFF1234WEBPdata"[..], "image/webp"),
    ] {
        let path = project.join(name);
        std::fs::write(&path, bytes).unwrap();
        let result = execute(state.clone(), &session, "format", &path, tx.clone()).await;
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(result["content"]["mimeType"], mime);
    }
    for path in [Path::new("pixel.PNG"), Path::new("attachments/pixel.PNG")] {
        assert_eq!(
            execute(state.clone(), &session, "relative", path, tx.clone()).await["ok"],
            true
        );
    }
    assert!(rx.try_recv().is_err(), "contained reads must not prompt");
    for (name, bytes) in [
        ("empty.png", &b""[..]),
        ("short.png", &PNG[..4]),
        ("page.html", &b"<!doctype html>"[..]),
        ("disguised.png", &b"<html>"[..]),
        ("vector.svg", &b"<svg/>"[..]),
        ("mismatch.jpg", PNG),
        ("legacy.bmp", &b"BMdata"[..]),
    ] {
        let path = project.join(name);
        std::fs::write(&path, bytes).unwrap();
        let result = execute(state.clone(), &session, "invalid", &path, tx.clone()).await;
        assert_eq!(result["ok"], false, "{name}: {result}");
        assert!(result["content"].get("data").is_none());
    }
    let huge = project.join("huge.png");
    std::fs::File::create(&huge)
        .unwrap()
        .set_len(tools::view_image::MAX_BYTES + 1)
        .unwrap();
    assert_eq!(
        execute(state.clone(), &session, "huge", &huge, tx.clone()).await["ok"],
        false
    );
    assert_eq!(
        execute(state.clone(), &session, "directory", &project, tx.clone()).await["ok"],
        false
    );
    let sensitive = project.join(".git/objects/pixel.png");
    std::fs::create_dir_all(sensitive.parent().unwrap()).unwrap();
    std::fs::write(&sensitive, PNG).unwrap();
    assert_eq!(
        execute(state.clone(), &session, "sensitive", &sensitive, tx.clone()).await["errorCode"],
        "WORKSPACE_PATH_DENIED"
    );
    for path in [
        Path::new("../external.png"),
        Path::new("attachments/../external.png"),
    ] {
        let evaluated = handle_request(
            state.clone(),
            "permissions.evaluate",
            json!({"sessionId":session,"toolName":"ViewImage","args":{"path":path}}),
            tx.clone(),
        )
        .await
        .unwrap();
        assert_eq!(evaluated["externalPathPermission"], true);
    }
    std::fs::write(data.path().join("external.png"), PNG).unwrap();
    let args = json!({"path":"attachments/../external.png"});
    assert!(
        !tools::view_image::execute(Some(&project), Some(&scratch), data.path(), &args, false)
            .await
            .ok
    );
    assert!(
        tools::view_image::execute(Some(&project), Some(&scratch), data.path(), &args, true)
            .await
            .ok
    );
}

#[tokio::test]
async fn view_image_directory_link_escape_requires_external_permission() {
    let (data, state, session) = fixture("ask", false).await;
    let outside = data.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("pixel.png"), PNG).unwrap();
    for parent in [
        data.path().join("project"),
        scratch::session_dir(data.path(), &session).unwrap(),
        data.path().join("attachments"),
    ] {
        std::fs::create_dir_all(&parent).unwrap();
        let link = parent.join("escape");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap()
            .status
            .success());
        let evaluated = handle_request(state.clone(), "permissions.evaluate", json!({"sessionId":session,"toolName":"ViewImage","args":{"path":link.join("pixel.png")}}), mpsc::unbounded_channel().0).await.unwrap();
        assert_eq!(evaluated["externalPathPermission"], true, "{evaluated}");
        assert!(evaluated["decision"].is_null());
        // Changing the target between classification and execution still cannot
        // turn an unapproved read into an external read.
        let denied = tools::view_image::execute(
            Some(&parent),
            None,
            data.path(),
            &json!({"path":link.join("pixel.png")}),
            false,
        )
        .await;
        assert!(!denied.ok);
    }
    let storage = data.path().join("storage");
    let alias = data.path().join("storage-alias");
    std::fs::create_dir_all(storage.join("attachments")).unwrap();
    std::fs::write(storage.join("attachments/pixel.png"), PNG).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&storage, &alias).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&alias)
        .arg(&storage)
        .output()
        .unwrap()
        .status
        .success());
    let args = json!({"path":alias.join("attachments/pixel.png")});
    assert!(!tools::view_image::requires_external_permission(
        None, None, &alias, &args
    ));
    assert!(
        tools::view_image::execute(None, None, &alias, &args, false)
            .await
            .ok
    );
}

#[tokio::test]
async fn view_image_reads_extensionless_attachment_blobs_by_signature() {
    let (data, state, session) = fixture("ask", false).await;
    let attachments = data.path().join("attachments");
    std::fs::create_dir_all(&attachments).unwrap();
    // Stored screenshots are content-addressed and carry no file extension.
    let blob = "eb3705bcd93f459420b88235b3df906b37329e0f1da24208d28161dcf695baf2";
    std::fs::write(attachments.join(blob), PNG).unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let result = execute(
        state.clone(),
        &session,
        "blob",
        Path::new(&format!("attachments/{blob}")),
        tx,
    )
    .await;
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(result["content"]["mimeType"], "image/png");
    assert_eq!(result["content"]["size"], PNG.len());
    assert!(rx.try_recv().is_err(), "stored attachments need no prompt");
    // Extensionless bytes that are not a supported image stay rejected.
    std::fs::write(attachments.join("not-an-image"), b"<!doctype html>").unwrap();
    let rejected = execute(
        state.clone(),
        &session,
        "not-image",
        Path::new("attachments/not-an-image"),
        mpsc::unbounded_channel().0,
    )
    .await;
    assert_eq!(rejected["ok"], false, "{rejected}");
    assert!(rejected["content"].get("data").is_none());
    // A supported extension still has to agree with the bytes.
    std::fs::write(attachments.join("mismatch.jpg"), PNG).unwrap();
    let mismatch = execute(
        state,
        &session,
        "mismatch",
        Path::new("attachments/mismatch.jpg"),
        mpsc::unbounded_channel().0,
    )
    .await;
    assert_eq!(mismatch["ok"], false, "{mismatch}");
}
