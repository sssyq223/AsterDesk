use super::{lock_active, ActiveRequestGuard, ActiveRpc, RpcAdmission, RpcRequestPermit};
use std::ops::{Deref, DerefMut};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Mutex, MutexGuard};

pub(super) enum Phase {
    Waiting(Instant),
    Holding(Instant),
}

pub(in crate::rpc) struct RequestState<T> {
    state: Arc<Mutex<T>>,
    request: Arc<ActiveRequestGuard>,
}

impl<T> Clone for RequestState<T> {
    fn clone(&self) -> Self {
        Self {
            state: self.state.clone(),
            request: self.request.clone(),
        }
    }
}

impl RpcRequestPermit {
    pub(in crate::rpc) fn state<T>(&self, state: &Arc<Mutex<T>>) -> RequestState<T> {
        RequestState {
            state: state.clone(),
            request: self._active.clone(),
        }
    }
}

// Dropping a pending lock future also clears its diagnostic entry.
struct Tracking<'a>(&'a ActiveRequestGuard);

impl Tracking<'_> {
    fn update(&self, phase: Option<Phase>) {
        if let Some(record) = lock_active(&self.0.records).get_mut(&self.0.id) {
            record.lock = phase;
        }
    }
}

impl Drop for Tracking<'_> {
    fn drop(&mut self) {
        self.update(None);
    }
}

pub(in crate::rpc) struct StateGuard<'a, T> {
    // Clear the owner before waking the next waiter.
    _tracking: Tracking<'a>,
    inner: MutexGuard<'a, T>,
}

impl<T> Deref for StateGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.inner
    }
}

impl<T> DerefMut for StateGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.inner
    }
}

impl<T> RequestState<T> {
    /// Retain diagnostics, not AppState, for an admitted blocking file job.
    pub(in crate::rpc) fn blocking_diagnostics(&self) -> impl Send + 'static {
        self.request.clone()
    }
    /// Artifact jobs can outlive the originating request. Never retain its
    /// admission guard while waiting for a background command to settle.
    pub(in crate::rpc) fn artifact_state(&self) -> &Arc<Mutex<T>> {
        &self.state
    }
    pub(in crate::rpc) async fn lock(&self) -> StateGuard<'_, T> {
        let tracking = Tracking(self.request.as_ref());
        tracking.update(Some(Phase::Waiting(Instant::now())));
        let inner = self.state.lock().await;
        tracking.update(Some(Phase::Holding(Instant::now())));
        StateGuard {
            _tracking: tracking,
            inner,
        }
    }
}

#[derive(Default, Debug)]
pub(in crate::rpc) struct LockSummary {
    pub(in crate::rpc) holder: Option<String>,
    pub(in crate::rpc) held_ms: u128,
    pub(in crate::rpc) waiters: usize,
    pub(in crate::rpc) oldest_waiter: Option<String>,
    pub(in crate::rpc) wait_ms: u128,
}

fn label(record: &ActiveRpc) -> String {
    match record.activity {
        Some(activity) => format!("{}/{activity}", record.method),
        None => record.method.clone(),
    }
}

impl RpcAdmission {
    pub(in crate::rpc) fn lock_summary(&self) -> LockSummary {
        self.lock_summary_at(Instant::now())
    }

    pub(super) fn lock_summary_at(&self, now: Instant) -> LockSummary {
        let records = lock_active(&self.active.records);
        let mut summary = LockSummary::default();
        let mut oldest = None;
        for record in records.values() {
            match record.lock {
                Some(Phase::Holding(start)) => {
                    summary.holder = Some(label(record));
                    summary.held_ms = now.duration_since(start).as_millis();
                }
                Some(Phase::Waiting(start)) => {
                    summary.waiters += 1;
                    if oldest.is_none_or(|time| start < time) {
                        oldest = Some(start);
                        summary.oldest_waiter = Some(label(record));
                        summary.wait_ms = now.duration_since(start).as_millis();
                    }
                }
                None => {}
            }
        }
        summary
    }
}
