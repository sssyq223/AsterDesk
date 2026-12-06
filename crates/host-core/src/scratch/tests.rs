use super::cleanup::{pending_dir, remove_entry};
use super::*;
use std::sync::{mpsc, Arc, Mutex};
use tempfile::tempdir;

const WAIT: Duration = Duration::from_secs(10);

#[test]
fn rejects_unsafe_session_ids() {
    let dir = tempdir().unwrap();
    for id in ["", "../evil", "a/b", "a\\b", "CON", "nul", "COM1", "LPT9"] {
        assert!(session_dir(dir.path(), id).is_none(), "{id}");
    }
    assert!(session_dir(dir.path(), "0b0e9a52-1_ok").is_some());
}

pub(super) fn fixture(root: &Path, id: &str) -> PathBuf {
    let path = session_dir(root, id).unwrap();
    fs::create_dir_all(path.join("sub")).unwrap();
    fs::write(path.join("sub/sentinel"), id).unwrap();
    path
}

#[test]
fn sweep_preserves_orphan_plan_contracts() {
    let dir = tempdir().unwrap();
    let orphan = fixture(dir.path(), "orphan-plan");
    fs::create_dir_all(orphan.join(".pi/plan")).unwrap();
    fs::write(orphan.join(".pi/plan/checkpoint.md"), "plan").unwrap();
    let cleanup = Cleanup::start(dir.path()).unwrap();
    sweep(&cleanup, &HashSet::new());
    assert_eq!(
        fs::read_to_string(orphan.join(".pi/plan/checkpoint.md")).unwrap(),
        "plan"
    );
    cleanup.remove_session_dir("orphan-plan");
    assert!(
        !orphan.exists(),
        "explicit deletion still removes contracts"
    );
}

#[test]
fn sweep_uses_thirty_days_and_preserves_live_contracts() {
    let dir = tempdir().unwrap();
    let now = SystemTime::now();
    let mut live = HashSet::new();
    for (id, age) in [("recent", 8), ("boundary", 30), ("stale", 31), ("plan", 90)] {
        let path = fixture(dir.path(), id);
        if id == "plan" {
            fs::create_dir(path.join(".pi")).unwrap();
        }
        directory_file(&path)
            .set_times(fs::FileTimes::new().set_modified(now - Duration::from_secs(age * 86400)))
            .unwrap();
        live.insert(id.to_string());
    }
    let orphan = fixture(dir.path(), "orphan");
    let cleanup = Cleanup::start(dir.path()).unwrap();
    sweep_inner(&cleanup, &live, now).unwrap();
    for id in ["recent", "boundary", "plan"] {
        assert!(session_dir(dir.path(), id).unwrap().exists(), "{id}");
    }
    assert!(!session_dir(dir.path(), "stale").unwrap().exists());
    assert!(!orphan.exists());
}

#[test]
fn failed_rename_leaves_source_and_no_recursive_fallback() {
    let dir = tempdir().unwrap();
    let source = fixture(dir.path(), "live");
    fs::write(pending_dir(dir.path()), "not a directory").unwrap();
    let cleanup = Cleanup::start(dir.path()).unwrap();
    cleanup.remove_session_dir("live");
    cleanup.remove_session_dir("../escape");
    assert_eq!(
        fs::read_to_string(source.join("sub/sentinel")).unwrap(),
        "live"
    );
    assert_eq!(
        fs::read_to_string(pending_dir(dir.path())).unwrap(),
        "not a directory"
    );
}

#[test]
fn restart_recovers_pending_and_failed_entries_and_regular_files() {
    let dir = tempdir().unwrap();
    let root = pending_dir(dir.path());
    fs::create_dir(&root).unwrap();
    for extension in ["pending", "failed"] {
        let path = root.join(format!("{}.{}", uuid::Uuid::new_v4(), extension));
        fs::create_dir_all(path.join("nested")).unwrap();
        fs::write(path.join("nested/file"), "old").unwrap();
    }
    fs::write(
        root.join(format!("{}.pending", uuid::Uuid::new_v4())),
        "file",
    )
    .unwrap();
    fs::write(root.join("unowned"), "keep").unwrap();
    let (tx, rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            remove_entry(parent, name)?;
            tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    for _ in 0..3 {
        rx.recv_timeout(WAIT).unwrap();
    }
    drop(cleanup);
    assert_eq!(fs::read_dir(root).unwrap().count(), 1);
}

#[test]
fn failed_removal_is_not_retried_on_wake_but_is_recovered_on_restart() {
    let dir = tempdir().unwrap();
    fixture(dir.path(), "first");
    fixture(dir.path(), "second");
    let attempts = Arc::new(Mutex::new(Vec::new()));
    let recorded = attempts.clone();
    let (tx, rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            recorded.lock().unwrap().push(parent.path().join(name));
            tx.send(()).unwrap();
            Err(io::ErrorKind::PermissionDenied.into())
        }),
    )
    .unwrap();
    cleanup.remove_session_dir("first");
    rx.recv_timeout(WAIT).unwrap();
    cleanup.remove_session_dir("second");
    rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert_eq!(attempts.lock().unwrap().len(), 2);
    let (tx, rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            remove_entry(parent, name)?;
            tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    rx.recv_timeout(WAIT).unwrap();
    rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert_eq!(fs::read_dir(pending_dir(dir.path())).unwrap().count(), 0);
}

fn directory_file(path: &Path) -> fs::File {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x02000000); // FILE_FLAG_BACKUP_SEMANTICS
    }
    #[cfg(not(windows))]
    options.write(false);
    options.open(path).unwrap()
}

#[test]
fn stop_leaves_backlog_durable_and_restart_finishes_it() {
    let dir = tempdir().unwrap();
    fixture(dir.path(), "first");
    fixture(dir.path(), "queued");
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let mut cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            entered_tx.send(()).unwrap();
            release_rx.recv_timeout(WAIT).unwrap();
            remove_entry(parent, name)
        }),
    )
    .unwrap();
    cleanup.remove_session_dir("first");
    entered_rx.recv_timeout(WAIT).unwrap();
    cleanup.remove_session_dir("queued");
    let worker = cleanup.stop().unwrap();
    assert!(cleanup.stop().is_none());
    release_tx.send(()).unwrap();
    worker.join().unwrap();
    drop(cleanup);
    assert_eq!(fs::read_dir(pending_dir(dir.path())).unwrap().count(), 1);
    let (done_tx, done_rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            remove_entry(parent, name)?;
            done_tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    done_rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert_eq!(fs::read_dir(pending_dir(dir.path())).unwrap().count(), 0);
}

#[cfg(any(unix, windows))]
pub(super) fn directory_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        // Junction creation does not require Developer Mode or symlink privilege.
        let output = std::process::Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(output.status.success(), "junction fixture creation failed");
    }
}

#[cfg(any(unix, windows))]
#[test]
fn linked_cleanup_roots_and_entries_preserve_exact_outside_sentinel() {
    for kind in ["data", "scratch", "session", "pending"] {
        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let sentinel = outside.path().join("sentinel");
        fs::write(&sentinel, b"outside must remain byte-for-byte intact").unwrap();
        let data = if kind == "data" {
            let linked = dir.path().join("linked-data");
            fs::create_dir(outside.path().join("scratch")).unwrap();
            directory_link(outside.path(), &linked);
            linked
        } else {
            dir.path().to_path_buf()
        };
        match kind {
            "scratch" => directory_link(outside.path(), &base_dir(&data)),
            "session" => {
                fs::create_dir(base_dir(&data)).unwrap();
                directory_link(outside.path(), &session_dir(&data, "session").unwrap());
            }
            "pending" => {
                fixture(&data, "session");
                directory_link(outside.path(), &pending_dir(&data));
                // A valid-looking pending name outside must not be consumed.
                fs::write(
                    outside
                        .path()
                        .join(format!("{}.pending", uuid::Uuid::new_v4())),
                    b"outside queue",
                )
                .unwrap();
            }

            _ => {}
        }
        let cleanup = Cleanup::start(&data).unwrap();
        sweep(&cleanup, &HashSet::new());
        cleanup.remove_session_dir("session");
        drop(cleanup);
        assert_eq!(
            fs::read(&sentinel).unwrap(),
            b"outside must remain byte-for-byte intact",
            "{kind}"
        );
        if kind == "pending" {
            assert!(session_dir(&data, "session").unwrap().exists());
            assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 2);
        }
    }
}

#[cfg(any(unix, windows))]
#[test]
fn nested_link_is_unlinked_without_following_outside_directory() {
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let source = fixture(dir.path(), "session");
    let sentinel = outside.path().join("sentinel");
    fs::write(&sentinel, b"outside stays").unwrap();
    directory_link(outside.path(), &source.join("nested-link"));
    let (tx, rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            remove_entry(parent, name)?;
            tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    cleanup.remove_session_dir("session");
    rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert!(!source.exists());
    assert_eq!(fs::read(&sentinel).unwrap(), b"outside stays");
}

#[cfg(windows)]
#[test]
fn locked_source_rename_is_left_intact_and_can_be_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = tempdir().unwrap();
    let source = fixture(dir.path(), "session");
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(0x02000000)
        .open(&source)
        .unwrap();
    let cleanup = Cleanup::start(dir.path()).unwrap();
    cleanup.remove_session_dir("session");
    assert_eq!(
        fs::read_to_string(source.join("sub/sentinel")).unwrap(),
        "session"
    );
    drop(lock);
    cleanup.remove_session_dir("session");
    assert!(!source.exists());
}

#[test]
fn repeated_delete_and_regular_file_root_are_safe() {
    let dir = tempdir().unwrap();
    fs::create_dir(base_dir(dir.path())).unwrap();
    let source = session_dir(dir.path(), "file").unwrap();
    fs::write(&source, b"temporary file").unwrap();
    let (tx, rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            remove_entry(parent, name)?;
            tx.send(()).unwrap();
            Ok(())
        }),
    )
    .unwrap();
    cleanup.remove_session_dir("file");
    cleanup.remove_session_dir("file");
    rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert!(!source.exists());
    assert_eq!(fs::read_dir(pending_dir(dir.path())).unwrap().count(), 0);
}
