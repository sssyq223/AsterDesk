use super::*;
use crate::scratch::Cleanup;
use std::fs;
use std::sync::mpsc as sync_mpsc;

/// Real service path, real DB/transcripts and queue; only slow filesystem I/O
/// is controlled. A queued backlog and a reused session path stay independent.
#[tokio::test]
async fn session_delete_remains_responsive_while_scratch_cleanup_is_blocked() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    let (entered_tx, mut entered_rx) = mpsc::unbounded_channel();
    let (release_tx, release_rx) = sync_mpsc::sync_channel(1);
    let (done_tx, mut done_rx) = mpsc::unbounded_channel();
    let mut first = true;
    app.scratch_cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            let path = parent.path().join(name);
            if first {
                first = false;
                entered_tx.send(path.to_path_buf()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            }
            parent.remove(name)?;
            done_tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    let state = Arc::new(Mutex::new(app));
    let (tx, _rx) = mpsc::unbounded_channel();
    let created = handle_request(state.clone(), "session.create", json!({}), tx.clone())
        .await
        .unwrap();
    let id = created["session"]["id"].as_str().unwrap();
    let scratch = crate::scratch::session_dir(dir.path(), id).unwrap();
    fs::create_dir_all(scratch.join(".pi/plan")).unwrap();
    fs::write(scratch.join(".pi/plan/checkpoint.md"), "old plan").unwrap();
    let removed = tokio::time::timeout(
        Duration::from_secs(5),
        handle_request(
            state.clone(),
            "session.delete",
            json!({"id": id}),
            tx.clone(),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(removed, json!({"ok": true}));
    let pending = tokio::time::timeout(Duration::from_secs(5), entered_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(!scratch.exists());
    assert!(pending.join(".pi/plan/checkpoint.md").exists());
    let listed = tokio::time::timeout(
        Duration::from_secs(5),
        handle_request(state.clone(), "session.list", json!({}), tx.clone()),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!listed.to_string().contains(id));
    // Reusing the source path cannot redirect an older queued deletion.
    fs::create_dir_all(&scratch).unwrap();
    fs::write(scratch.join("replacement"), "new generation").unwrap();
    for _ in 0..16 {
        let created = handle_request(state.clone(), "session.create", json!({}), tx.clone())
            .await
            .unwrap();
        let next = created["session"]["id"].as_str().unwrap();
        let path = crate::scratch::session_dir(dir.path(), next).unwrap();
        fs::create_dir_all(&path).unwrap();
        let removed = tokio::time::timeout(
            Duration::from_secs(5),
            handle_request(
                state.clone(),
                "session.delete",
                json!({"id": next}),
                tx.clone(),
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(removed["ok"], true);
        assert!(!path.exists());
    }
    release_tx.send(()).unwrap();
    for _ in 0..17 {
        tokio::time::timeout(Duration::from_secs(5), done_rx.recv())
            .await
            .unwrap()
            .unwrap();
    }
    assert!(!pending.exists());
    assert_eq!(
        fs::read_to_string(scratch.join("replacement")).unwrap(),
        "new generation"
    );
    let worker = state.lock().await.scratch_cleanup.stop().unwrap();
    tokio::task::spawn_blocking(move || worker.join().unwrap())
        .await
        .unwrap();
}
