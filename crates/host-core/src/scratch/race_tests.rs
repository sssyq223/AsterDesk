use super::cleanup::{pending_dir, remove_entry};
use super::tests::{directory_link, fixture};
use super::*;
use std::sync::{mpsc, Arc};
use tempfile::tempdir;

const WAIT: Duration = Duration::from_secs(10);

#[cfg(windows)]
#[test]
fn quarantine_pins_source_and_destination_parents_before_rename() {
    for root in ["scratch", "scratch-pending", "data"] {
        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let data = dir.path().join("data");
        fs::create_dir(&data).unwrap();
        fixture(&data, "session");
        fs::create_dir(pending_dir(&data)).unwrap();
        let sentinel = outside.path().join("sentinel");
        fs::write(&sentinel, b"outside unchanged").unwrap();
        let cleanup = Cleanup::with_remover(
            &data,
            Box::new(|_, _| Err(io::ErrorKind::PermissionDenied.into())),
        )
        .unwrap();
        let parent = if root == "data" {
            data.clone()
        } else {
            data.join(root)
        };
        let parked = dir.path().join("parked");
        let mut replacement_blocked = false;
        cleanup
            .quarantine_with_hook("session", || {
                replacement_blocked = fs::rename(&parent, &parked).is_err();
                if !replacement_blocked {
                    directory_link(outside.path(), &parent);
                }
            })
            .unwrap();
        drop(cleanup);
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside unchanged");
        assert!(
            replacement_blocked,
            "parent replacement was permitted: {root}"
        );
    }
}

#[cfg(windows)]
#[test]
fn worker_pins_pending_root_and_ancestor_through_claim_and_remove() {
    use super::cleanup::{Hooks, Stage};
    for stage in [Stage::BeforeClaim, Stage::BeforeRemove] {
        for replace_data in [false, true] {
            let dir = tempdir().unwrap();
            let outside = tempdir().unwrap();
            let data = dir.path().join("data");
            let pending = pending_dir(&data);
            fs::create_dir_all(&pending).unwrap();
            let name = format!("{}.pending", uuid::Uuid::new_v4());
            fs::create_dir(pending.join(&name)).unwrap();
            fs::write(pending.join(&name).join("owned"), b"queued").unwrap();
            let sentinel = outside.path().join("sentinel");
            fs::write(&sentinel, b"outside worker boundary").unwrap();
            let parent = if replace_data {
                data.clone()
            } else {
                pending.clone()
            };
            let parked = dir.path().join("parked");
            let target = outside.path().to_path_buf();
            let (attempt_tx, attempt_rx) = mpsc::channel();
            let (done_tx, done_rx) = mpsc::channel();
            let hooks = Hooks {
                worker: Some(Box::new(move |point, _| {
                    if point == stage {
                        let blocked = fs::rename(&parent, &parked).is_err();
                        if !blocked {
                            directory_link(&target, &parent);
                        }
                        attempt_tx.send(blocked).unwrap();
                    }
                })),
            };
            let cleanup = Cleanup::with_hooks(
                &data,
                Box::new(move |parent, name| {
                    remove_entry(parent, name)?;
                    done_tx.send(()).unwrap();
                    Ok(())
                }),
                hooks,
            )
            .unwrap();
            assert!(
                attempt_rx.recv_timeout(WAIT).unwrap(),
                "{stage:?}, data={replace_data}"
            );
            done_rx.recv_timeout(WAIT).unwrap();
            drop(cleanup);
            assert_eq!(fs::read(sentinel).unwrap(), b"outside worker boundary");
            assert_eq!(fs::read_dir(&pending).unwrap().count(), 0);
        }
    }
}

#[cfg(any(unix, windows))]
#[test]
fn worker_claims_and_rejects_queued_link_before_test_shutdown() {
    use super::cleanup::{Hooks, Stage};
    use std::sync::atomic::{AtomicUsize, Ordering};
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let pending = pending_dir(dir.path());
    fs::create_dir(&pending).unwrap();
    let queued = pending.join(format!("{}.pending", uuid::Uuid::new_v4()));
    let sentinel = outside.path().join("sentinel");
    fs::write(&sentinel, b"queued link outside sentinel").unwrap();
    directory_link(outside.path(), &queued);
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    let (pass_tx, pass_rx) = mpsc::channel();
    let cleanup = Cleanup::with_hooks(
        dir.path(),
        Box::new(move |parent, name| {
            counted.fetch_add(1, Ordering::SeqCst);
            remove_entry(parent, name)
        }),
        Hooks {
            worker: Some(Box::new(move |stage, _| {
                if stage == Stage::AfterPass {
                    pass_tx.send(()).unwrap();
                }
            })),
        },
    )
    .unwrap();
    // Both startup passes finished before Drop can request cancellation. The
    // renamed link proves the worker reached the queued entry and rejected it.
    pass_rx.recv_timeout(WAIT).unwrap();
    pass_rx.recv_timeout(WAIT).unwrap();
    assert!(fs::symlink_metadata(&queued).is_err());
    assert!(is_link(
        &fs::symlink_metadata(queued.with_extension("failed")).unwrap()
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        fs::read(&sentinel).unwrap(),
        b"queued link outside sentinel"
    );
    drop(cleanup);
}

#[cfg(any(unix, windows))]
#[test]
fn worker_rejects_entry_replaced_with_link_after_claim() {
    use super::cleanup::{Hooks, Stage};
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let pending = pending_dir(dir.path());
    fs::create_dir(&pending).unwrap();
    let queued = pending.join(format!("{}.pending", uuid::Uuid::new_v4()));
    fs::create_dir(&queued).unwrap();
    fs::write(queued.join("owned"), b"original queued tree").unwrap();
    let sentinel = outside.path().join("sentinel");
    fs::write(&sentinel, b"replacement outside sentinel").unwrap();
    let target = outside.path().to_path_buf();
    let parked = dir.path().join("parked");
    let parked_for_hook = parked.clone();
    let (pass_tx, pass_rx) = mpsc::channel();
    let cleanup = Cleanup::with_hooks(
        dir.path(),
        Box::new(remove_entry),
        Hooks {
            worker: Some(Box::new(move |stage, path| {
                if stage == Stage::BeforeRemove {
                    fs::rename(path, &parked_for_hook).unwrap();
                    directory_link(&target, path);
                }
                if stage == Stage::AfterPass {
                    pass_tx.send(()).unwrap();
                }
            })),
        },
    )
    .unwrap();
    pass_rx.recv_timeout(WAIT).unwrap();
    pass_rx.recv_timeout(WAIT).unwrap();
    assert_eq!(
        fs::read(&sentinel).unwrap(),
        b"replacement outside sentinel"
    );
    assert_eq!(
        fs::read(parked.join("owned")).unwrap(),
        b"original queued tree"
    );
    assert!(is_link(
        &fs::symlink_metadata(queued.with_extension("failed")).unwrap()
    ));
    drop(cleanup);
}

#[cfg(unix)]
#[test]
fn quarantine_uses_original_parent_descriptors_after_parent_replacement() {
    for replace_source in [true, false] {
        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let source = fixture(dir.path(), "session");
        let outside_source = fixture(outside.path(), "session");
        let sentinel = outside_source.join("sub/sentinel");
        fs::write(&sentinel, b"outside descriptor boundary").unwrap();
        fs::create_dir(pending_dir(dir.path())).unwrap();
        let cleanup = Cleanup::with_remover(
            dir.path(),
            Box::new(|_, _| Err(io::ErrorKind::PermissionDenied.into())),
        )
        .unwrap();
        let parent = if replace_source {
            base_dir(dir.path())
        } else {
            pending_dir(dir.path())
        };
        let parked = dir.path().join("parked");
        cleanup
            .quarantine_with_hook("session", || {
                fs::rename(&parent, &parked).unwrap();
                directory_link(outside.path(), &parent);
            })
            .unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside descriptor boundary");
        if replace_source {
            assert!(!parked.join("session").exists());
        } else {
            assert!(!source.exists());
            assert_eq!(fs::read_dir(&parked).unwrap().count(), 1);
        }
        drop(cleanup);
    }
}

#[cfg(unix)]
#[test]
fn worker_uses_original_pending_descriptor_through_claim_and_remove() {
    use super::cleanup::{Hooks, Stage};
    for boundary in [Stage::BeforeClaim, Stage::BeforeRemove] {
        let dir = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let pending = pending_dir(dir.path());
        fs::create_dir(&pending).unwrap();
        let queued_name = format!("{}.pending", uuid::Uuid::new_v4());
        fs::create_dir(pending.join(&queued_name)).unwrap();
        let outside_queued = outside.path().join(&queued_name);
        fs::create_dir(&outside_queued).unwrap();
        let sentinel = outside_queued.join("sentinel");
        fs::write(&sentinel, b"outside worker descriptor").unwrap();
        let parked = dir.path().join("parked");
        let parked_for_hook = parked.clone();
        let pending_for_hook = pending.clone();
        let target = outside.path().to_path_buf();
        let (done_tx, done_rx) = mpsc::channel();
        let cleanup = Cleanup::with_hooks(
            dir.path(),
            Box::new(move |parent, name| {
                remove_entry(parent, name)?;
                done_tx.send(()).unwrap();
                Ok(())
            }),
            Hooks {
                worker: Some(Box::new(move |stage, _| {
                    if stage == boundary {
                        fs::rename(&pending_for_hook, &parked_for_hook).unwrap();
                        directory_link(&target, &pending_for_hook);
                    }
                })),
            },
        )
        .unwrap();
        done_rx.recv_timeout(WAIT).unwrap();
        assert_eq!(fs::read(&sentinel).unwrap(), b"outside worker descriptor");
        assert_eq!(fs::read_dir(parked).unwrap().count(), 0);
        drop(cleanup);
    }
}

#[cfg(any(unix, windows))]
#[test]
fn worker_removal_does_not_follow_entry_replaced_after_metadata_validation() {
    let dir = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let pending = pending_dir(dir.path());
    fs::create_dir(&pending).unwrap();
    let queued = pending.join(format!("{}.pending", uuid::Uuid::new_v4()));
    fs::create_dir(queued).unwrap();
    let sentinel = outside.path().join("sentinel");
    fs::write(&sentinel, b"post-validation replacement sentinel").unwrap();
    let target = outside.path().to_path_buf();
    let parked = dir.path().join("parked");
    let (done_tx, done_rx) = mpsc::channel();
    let cleanup = Cleanup::with_remover(
        dir.path(),
        Box::new(move |parent, name| {
            let result = parent.remove_with_hook(name, || {
                let path = parent.path().join(name);
                fs::rename(&path, &parked).unwrap();
                directory_link(&target, &path);
            });
            done_tx.send(()).unwrap();
            result
        }),
    )
    .unwrap();
    done_rx.recv_timeout(WAIT).unwrap();
    drop(cleanup);
    assert_eq!(
        fs::read(sentinel).unwrap(),
        b"post-validation replacement sentinel"
    );
}
