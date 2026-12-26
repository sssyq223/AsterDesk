//! Disk-backed, coalesced cleanup queue. The AppState owner stops and joins one
//! worker; the worker has no AppState reference and never holds its mutex.

use super::anchored::Directory;
use super::{base_dir, session_dir, warn};
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};

type Remover = Box<dyn FnMut(&Directory, &OsStr) -> io::Result<()> + Send>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Stage {
    BeforeClaim,
    BeforeRemove,
    AfterPass,
}

#[cfg(test)]
type WorkerHook = Box<dyn FnMut(Stage, &Path) + Send>;

#[derive(Default)]
pub(super) struct Hooks {
    #[cfg(test)]
    pub worker: Option<WorkerHook>,
}

impl Hooks {
    fn notify(&mut self, _stage: Stage, _path: &Path) {
        #[cfg(test)]
        if let Some(hook) = self.worker.as_mut() {
            hook(_stage, _path);
        }
    }
}

pub(crate) struct Cleanup {
    pub(super) data_dir: PathBuf,
    wake: mpsc::SyncSender<()>,
    stopping: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

pub(super) fn pending_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("scratch-pending")
}

impl Cleanup {
    pub(crate) fn start(data_dir: &Path) -> io::Result<Self> {
        Self::with_remover(data_dir, Box::new(remove_entry))
    }

    /// A single external-I/O seam for deterministic tests (not a second queue).
    pub(crate) fn with_remover(data_dir: &Path, remove: Remover) -> io::Result<Self> {
        Self::with_hooks(data_dir, remove, Hooks::default())
    }

    pub(super) fn with_hooks(
        data_dir: &Path,
        mut remove: Remover,
        mut hooks: Hooks,
    ) -> io::Result<Self> {
        let data_dir = data_dir.to_path_buf();
        let root = pending_dir(&data_dir);
        let (wake, receiver) = mpsc::sync_channel(1);
        let stopping = Arc::new(AtomicBool::new(false));
        let stop = stopping.clone();
        let worker = thread::Builder::new()
            .name("scratch-cleanup".into())
            .spawn(move || {
                // Entries claimed before a crash, and previous failures, get one
                // retry per process start. They are not retried on later wakes.
                drain(&root, "failed", &stop, remove.as_mut(), &mut hooks);
                drain(&root, "pending", &stop, remove.as_mut(), &mut hooks);
                while receiver.recv().is_ok() {
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    drain(&root, "pending", &stop, remove.as_mut(), &mut hooks);
                }
            })?;
        Ok(Self {
            data_dir,
            wake,
            stopping,
            worker: Some(worker),
        })
    }

    /// The only synchronous removal work: validate and same-volume rename.
    /// A new UUID separates this generation from any reuse of the session id.
    pub(crate) fn remove_session_dir(&self, id: &str) {
        if self.stopping.load(Ordering::Acquire) {
            return;
        }
        if let Err(error) = self.quarantine(id) {
            if error.kind() != io::ErrorKind::NotFound {
                warn("quarantine", &error);
            }
        }
    }

    fn quarantine(&self, id: &str) -> io::Result<()> {
        self.quarantine_with_hook(id, || {})
    }

    pub(super) fn quarantine_with_hook(
        &self,
        id: &str,
        before_rename: impl FnOnce(),
    ) -> io::Result<()> {
        let source = session_dir(&self.data_dir, id).ok_or_else(super::unsafe_path)?;
        let name = source.file_name().ok_or_else(super::unsafe_path)?;
        self.quarantine_child(&base_dir(&self.data_dir), name, before_rename)
    }

    pub(crate) fn remove_artifacts(&self, id: &str) {
        if !super::safe_session_id(id) || self.stopping.load(Ordering::Acquire) {
            return;
        }
        if let Err(error) = self.quarantine_child(
            &self.data_dir.join("session-artifacts"),
            OsStr::new(id),
            || {},
        ) {
            if error.kind() != io::ErrorKind::NotFound {
                warn("artifact quarantine", &error);
            }
        }
    }

    fn quarantine_child(
        &self,
        base: &Path,
        name: &OsStr,
        before_rename: impl FnOnce(),
    ) -> io::Result<()> {
        let source_parent = Directory::open(base)?;
        source_parent.check_entry(name)?;
        let target_parent = Directory::create(&pending_dir(&self.data_dir))?;
        let target = format!("{}.pending", uuid::Uuid::new_v4());
        let target = OsStr::new(&target);
        if target_parent.exists(target)? {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        // Both parent anchors outlive validation, the hook and the mutation.
        before_rename();
        source_parent.rename(name, &target_parent, target)?;
        // Full means a wake is already outstanding; the disk is the queue.
        // No recursive fallback on any failure, including a stopped worker.
        match self.wake.try_send(()) {
            Ok(()) | Err(mpsc::TrySendError::Full(())) => {}
            Err(mpsc::TrySendError::Disconnected(())) => {
                warn("wake", &io::ErrorKind::BrokenPipe.into());
            }
        }
        Ok(())
    }

    /// Stop between entries instead of draining a potentially huge backlog.
    /// Main takes the handle and joins outside the shared AppState mutex.
    pub(crate) fn stop(&mut self) -> Option<JoinHandle<()>> {
        self.stopping.store(true, Ordering::Release);
        let _ = self.wake.try_send(());
        self.worker.take()
    }
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        // Fallback for AppState disposal outside main (including tests).
        // Only the in-progress filesystem call is awaited, never the backlog.
        if let Some(worker) = self.stop() {
            if worker.join().is_err() {
                tracing::warn!("scratch cleanup worker failed");
            }
        }
    }
}

fn drain(
    root: &Path,
    extension: &str,
    stop: &AtomicBool,
    remove: &mut dyn FnMut(&Directory, &OsStr) -> io::Result<()>,
    hooks: &mut Hooks,
) {
    let result = (|| -> io::Result<()> {
        // Held for the scan, claim and complete recursive removal. Windows
        // parent renames fail; Unix mutations remain relative to this fd.
        let parent = Directory::open(root)?;
        for entry in parent.entries()? {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let name = entry?;
            let path = Path::new(&name);
            if path.extension().and_then(|s| s.to_str()) != Some(extension)
                || path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .and_then(|s| uuid::Uuid::parse_str(s).ok())
                    .is_none()
            {
                continue;
            }
            let result = (|| -> io::Result<()> {
                let claimed = path.with_extension("failed");
                let claimed_name = claimed.file_name().ok_or_else(super::unsafe_path)?;
                hooks.notify(Stage::BeforeClaim, &root.join(&name));
                if extension == "pending" {
                    // Claim before I/O. No same-process retry of failures.
                    if parent.exists(claimed_name)? {
                        return Err(io::ErrorKind::AlreadyExists.into());
                    }
                    parent.rename(&name, &parent, claimed_name)?;
                }
                hooks.notify(Stage::BeforeRemove, &root.join(claimed_name));
                parent.check_entry(claimed_name)?;
                remove(&parent, claimed_name)
            })();
            if let Err(error) = result {
                if error.kind() != io::ErrorKind::NotFound {
                    warn("remove", &error);
                }
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        if error.kind() != io::ErrorKind::NotFound {
            warn("scan", &error);
        }
    }
    hooks.notify(Stage::AfterPass, root);
}

pub(super) fn remove_entry(parent: &Directory, name: &OsStr) -> io::Result<()> {
    parent.remove(name)
}
