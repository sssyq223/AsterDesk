//! At most two admitted/queued/running strategy scans per Host. No wait queue.
//! Weak job registrations disappear on completion, including detached timeout cleanup.
use super::{LeaseIdentity, OperationIdentity};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError};

pub(crate) struct ContextStrategyScans {
    slots: Arc<Semaphore>,
    running: Mutex<Vec<Weak<Job>>>,
}
impl Default for ContextStrategyScans {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(2)),
            running: Mutex::new(Vec::new()),
        }
    }
}
pub(crate) struct Job {
    session: String,
    lease: LeaseIdentity,
    operation: OperationIdentity,
    pub(crate) cancelled: Arc<AtomicBool>,
    _permit: OwnedSemaphorePermit,
}
impl ContextStrategyScans {
    pub(crate) fn admit(
        &self,
        session: &str,
        lease: LeaseIdentity,
        operation: OperationIdentity,
    ) -> Result<Arc<Job>, TryAcquireError> {
        let permit = self.slots.clone().try_acquire_owned()?;
        let job = Arc::new(Job {
            session: session.to_owned(),
            lease,
            operation,
            cancelled: Arc::new(AtomicBool::new(false)),
            _permit: permit,
        });
        let mut running = self.running.lock().unwrap_or_else(|poisoned| {
            tracing::error!("strategy scan registry poisoned; cancelling retained jobs");
            let guard = poisoned.into_inner();
            for job in guard.iter().filter_map(Weak::upgrade) {
                job.cancelled.store(true, Ordering::Release);
            }
            guard
        });
        running.retain(|job| job.strong_count() != 0);
        running.push(Arc::downgrade(&job));
        Ok(job)
    }
    pub(crate) fn cancel(
        &self,
        session: &str,
        lease: LeaseIdentity,
        operation: Option<OperationIdentity>,
    ) {
        let mut running = self.running.lock().unwrap_or_else(|poisoned| {
            tracing::error!("strategy scan registry poisoned during cleanup");
            poisoned.into_inner()
        });
        running.retain(|job| {
            let Some(job) = job.upgrade() else {
                return false;
            };
            if job.session == session
                && job.lease == lease
                && operation.is_none_or(|op| op == job.operation)
            {
                job.cancelled.store(true, Ordering::Release);
            }
            true
        });
    }
    #[cfg(test)]
    pub(crate) fn available_permits(&self) -> usize {
        self.slots.available_permits()
    }
}
