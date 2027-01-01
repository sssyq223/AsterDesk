//! Ephemeral coordination for lock-free context-strategy file scans.
//! No persisted generation, history cache, file lock or transcript ownership.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

#[derive(Default)]
struct Entry {
    readers: Vec<Weak<AtomicBool>>,
    writers: usize,
}
impl Entry {
    fn invalidate(&mut self) {
        self.readers.retain(|reader| {
            if let Some(changed) = reader.upgrade() {
                changed.store(true, Ordering::Release);
                true
            } else {
                false
            }
        });
    }
}
type Registry = HashMap<PathBuf, Entry>;
static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(Default::default)
}
fn lock() -> MutexGuard<'static, Registry> {
    registry().lock().unwrap_or_else(|poisoned| {
        tracing::error!("transcript observation registry poisoned; invalidating scans");
        let mut guard = poisoned.into_inner();
        for entry in guard.values_mut() {
            entry.invalidate();
        }
        guard
    })
}

/// Mutations mark observers before touching canonical bytes, including failed
/// writes and subsequent rollback. The scope never holds a lock during I/O.
/// Entries exist only while a writer or admitted scan is alive.
pub(super) struct Mutation {
    path: PathBuf,
}
impl Mutation {
    pub(super) fn begin(path: &Path) -> Self {
        let mut guard = lock();
        let entry = guard.entry(path.to_owned()).or_default();
        entry.invalidate();
        entry.writers += 1;
        Self {
            path: path.to_owned(),
        }
    }
}
impl Drop for Mutation {
    fn drop(&mut self) {
        let mut guard = lock();
        if let Some(entry) = guard.get_mut(&self.path) {
            entry.invalidate();
            entry.writers -= 1;
            if entry.writers == 0 && entry.readers.is_empty() {
                guard.remove(&self.path);
            }
        }
    }
}

pub(crate) struct Observation {
    path: PathBuf,
    changed: Arc<AtomicBool>,
}
impl Observation {
    /// Called in the short AppState preparation lock. A writer outside that
    /// lock is also detected: registering during its scope starts invalid.
    pub(crate) fn begin(path: &Path) -> Self {
        let mut guard = lock();
        let entry = guard.entry(path.to_owned()).or_default();
        let changed = Arc::new(AtomicBool::new(entry.writers != 0));
        entry.readers.push(Arc::downgrade(&changed));
        Self {
            path: path.to_owned(),
            changed,
        }
    }
    pub(crate) fn changed(&self) -> bool {
        self.changed.load(Ordering::Acquire)
    }
    /// The caller holds AppState for final authorization and SQL commit. Keep
    /// this tiny registry lock until that commit linearizes so even a native
    /// writer outside AppState cannot enter the scan-to-commit window.
    pub(crate) fn commit<T>(&self, action: impl FnOnce() -> T) -> Option<T> {
        let guard = lock();
        if self.changed() || guard.get(&self.path).is_none_or(|entry| entry.writers != 0) {
            return None;
        }
        Some(action())
    }
}
impl Drop for Observation {
    fn drop(&mut self) {
        let mut guard = lock();
        if let Some(entry) = guard.get_mut(&self.path) {
            entry.readers.retain(|reader| {
                !reader.ptr_eq(&Arc::downgrade(&self.changed)) && reader.strong_count() != 0
            });
            if entry.writers == 0 && entry.readers.is_empty() {
                guard.remove(&self.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn observations_are_invalidated_by_failed_writes_and_do_not_accumulate() {
        let path = PathBuf::from("observation-test.jsonl");
        for _ in 0..2000 {
            let first = Observation::begin(&path);
            let writer = Mutation::begin(&path);
            assert!(first.commit(|| ()).is_none());
            let second = Observation::begin(&path);
            assert!(second.commit(|| ()).is_none());
            drop(writer);
            assert!(first.commit(|| ()).is_none());
            assert!(second.commit(|| ()).is_none());
            drop((first, second));
            assert!(!lock().contains_key(&path));
        }
        let valid = Observation::begin(&path);
        assert_eq!(valid.commit(|| 7), Some(7));
        drop(valid);
        assert!(!lock().contains_key(&path));
    }
}
