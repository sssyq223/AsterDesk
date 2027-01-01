use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore, TryAcquireError};

mod state_lock;
pub(super) use state_lock::RequestState;

const MAX_IN_FLIGHT_RPC: usize = 32;
const RESERVED_CONTROL_SLOTS: usize = 4;
const RESERVED_FINALIZATION_SLOTS: usize = 1;
const MAX_RPC_METHOD_LABEL_CHARS: usize = 96;

pub(super) fn bounded_rpc_method_label(method: &str) -> String {
    let mut chars = method.chars();
    let mut label = chars
        .by_ref()
        .take(MAX_RPC_METHOD_LABEL_CHARS)
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    if chars.next().is_some() {
        label.push_str("...");
    }
    label
}

/// Bounds request tasks, including time spent waiting for permissions and locks.
/// The owned permit must live in the request task until its response is sent.
/// Reserved admission does not bypass the global AppState lock.
pub(super) const RPC_ADMISSION_WAIT: Duration = Duration::from_secs(30);
/// Maximum number of ordinary request tasks retained by the RPC dispatcher.
pub(super) const MAX_PENDING_RPC_TASKS: usize = 64;
/// Reserved task capacity keeps cancellation, model selection, and finalization responsive.
pub(super) const MAX_RESERVED_RPC_TASKS: usize = 8;

#[derive(Clone)]
pub(super) struct RpcAdmission {
    general: Arc<Semaphore>,
    control: Arc<Semaphore>,
    finalization: Arc<Semaphore>,
    active: ActiveRequests,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ActiveRpcSummary {
    pub(super) method: String,
    pub(super) activity: Option<&'static str>,
    pub(super) count: usize,
    pub(super) oldest_ms: u128,
}

// Keep the oldest groups readable in the desktop stderr excerpt.
pub(super) fn compact_summary(groups: &[ActiveRpcSummary]) -> String {
    groups
        .iter()
        .map(|group| {
            let activity = group
                .activity
                .map(|name| format!("/{name}"))
                .unwrap_or_default();
            format!(
                "{}{}={}@{}ms",
                group.method, activity, group.count, group.oldest_ms
            )
        })
        .collect::<Vec<_>>()
        .join(",")
}

struct ActiveRpc {
    method: String,
    activity: Option<&'static str>,
    started_at: Instant,
    lock: Option<state_lock::Phase>,
}

#[derive(Clone, Default)]
struct ActiveRequests {
    next_id: Arc<AtomicU64>,
    records: Arc<Mutex<HashMap<u64, ActiveRpc>>>,
}

pub(super) struct RpcRequestPermit {
    // Request states share ownership so deadlines can detach work while its
    // diagnostics remain visible until the detached work finishes.
    _active: Arc<ActiveRequestGuard>,
    _permit: OwnedSemaphorePermit,
}

struct ActiveRequestGuard {
    id: u64,
    records: Arc<Mutex<HashMap<u64, ActiveRpc>>>,
}

impl Drop for ActiveRequestGuard {
    fn drop(&mut self) {
        lock_active(&self.records).remove(&self.id);
    }
}

fn lock_active(
    records: &Mutex<HashMap<u64, ActiveRpc>>,
) -> std::sync::MutexGuard<'_, HashMap<u64, ActiveRpc>> {
    records.lock().unwrap_or_else(|poisoned| {
        tracing::error!("RPC diagnostic registry mutex was poisoned; recovering records");
        poisoned.into_inner()
    })
}

fn summarize_active(
    records: impl IntoIterator<Item = (String, Option<&'static str>, Instant)>,
    now: Instant,
) -> Vec<ActiveRpcSummary> {
    let mut by_activity = HashMap::<(String, Option<&'static str>), (usize, u128)>::new();
    for (method, activity, started_at) in records {
        let elapsed_ms = now.saturating_duration_since(started_at).as_millis();
        let entry = by_activity.entry((method, activity)).or_default();
        entry.0 += 1;
        entry.1 = entry.1.max(elapsed_ms);
    }
    let mut summary = by_activity
        .into_iter()
        .map(
            |((method, activity), (count, oldest_ms))| ActiveRpcSummary {
                method,
                activity,
                count,
                oldest_ms,
            },
        )
        .collect::<Vec<_>>();
    summary.sort_by(|left, right| {
        right
            .oldest_ms
            .cmp(&left.oldest_ms)
            .then_with(|| left.method.cmp(&right.method))
            .then_with(|| left.activity.cmp(&right.activity))
    });
    summary
}

impl ActiveRequests {
    fn track(
        &self,
        method: &str,
        activity: Option<&'static str>,
        permit: OwnedSemaphorePermit,
    ) -> RpcRequestPermit {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        lock_active(&self.records).insert(
            id,
            ActiveRpc {
                method: bounded_rpc_method_label(method),
                activity,
                started_at: Instant::now(),
                lock: None,
            },
        );
        RpcRequestPermit {
            _permit: permit,
            _active: Arc::new(ActiveRequestGuard {
                id,
                records: self.records.clone(),
            }),
        }
    }

    fn summary(&self) -> Vec<ActiveRpcSummary> {
        let now = Instant::now();
        let records = lock_active(&self.records)
            .values()
            .map(|record| (record.method.clone(), record.activity, record.started_at))
            .collect::<Vec<_>>();
        summarize_active(records, now)
    }
}

impl RpcAdmission {
    pub(super) fn new() -> Self {
        Self {
            general: Arc::new(Semaphore::new(
                MAX_IN_FLIGHT_RPC - RESERVED_CONTROL_SLOTS - RESERVED_FINALIZATION_SLOTS,
            )),
            control: Arc::new(Semaphore::new(RESERVED_CONTROL_SLOTS)),
            finalization: Arc::new(Semaphore::new(RESERVED_FINALIZATION_SLOTS)),
            active: ActiveRequests::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn try_acquire(&self, method: &str) -> Result<RpcRequestPermit, TryAcquireError> {
        self.try_acquire_for(method, None)
    }

    pub(super) fn try_acquire_for(
        &self,
        method: &str,
        activity: Option<&'static str>,
    ) -> Result<RpcRequestPermit, TryAcquireError> {
        let permit = self.general.clone().try_acquire_owned().or_else(|error| {
            if uses_control_reserve(method) {
                self.control.clone().try_acquire_owned()
            } else if uses_finalization_reserve(method) {
                self.finalization.clone().try_acquire_owned()
            } else {
                Err(error)
            }
        })?;
        Ok(self.active.track(method, activity, permit))
    }

    pub(super) async fn acquire_for(
        &self,
        method: &str,
        activity: Option<&'static str>,
    ) -> Result<RpcRequestPermit, AcquireError> {
        let permit = if uses_control_reserve(method) {
            match self.general.clone().try_acquire_owned() {
                Ok(permit) => permit,
                Err(TryAcquireError::NoPermits) => self.control.clone().acquire_owned().await?,
                Err(TryAcquireError::Closed) => self.general.clone().acquire_owned().await?,
            }
        } else if uses_finalization_reserve(method) {
            match self.general.clone().try_acquire_owned() {
                Ok(permit) => permit,
                Err(TryAcquireError::NoPermits) => {
                    self.finalization.clone().acquire_owned().await?
                }
                Err(TryAcquireError::Closed) => self.general.clone().acquire_owned().await?,
            }
        } else {
            self.general.clone().acquire_owned().await?
        };
        Ok(self.active.track(method, activity, permit))
    }

    pub(super) fn active_summary(&self) -> Vec<ActiveRpcSummary> {
        self.active.summary()
    }
}

fn uses_control_reserve(method: &str) -> bool {
    matches!(
        method,
        // Replies and cancellation release requests already holding general slots.
        "permissions.resolve" | "tools.abort" | "plugins.resolveExecution"
        | "contextStrategy.cancel" | "contextStrategy.close"
        // Model selection and its required local metadata follow-ups. No history
        // reads, arbitrary tool execution, or broad domain-prefix exemptions.
        | "session.configure" | "settings.get" | "providers.list"
    )
}

fn uses_finalization_reserve(method: &str) -> bool {
    method == "session.endTurn"
}

pub(super) fn uses_reserved_admission(method: &str) -> bool {
    uses_control_reserve(method) || uses_finalization_reserve(method)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::sync::oneshot;
    use tokio::task::JoinSet;

    #[test]
    fn method_labels_are_bounded_and_strip_control_characters() {
        assert_eq!(
            bounded_rpc_method_label("session.get\nsecret"),
            "session.get_secret"
        );
        let long_method = "x".repeat(MAX_RPC_METHOD_LABEL_CHARS + 1);
        let bounded = bounded_rpc_method_label(&long_method);
        assert_eq!(bounded.len(), MAX_RPC_METHOD_LABEL_CHARS + 3);
        assert!(bounded.ends_with("..."));
    }

    const CONTROL_METHODS: [&str; 6] = [
        "permissions.resolve",
        "tools.abort",
        "session.configure",
        "settings.get",
        "providers.list",
        "plugins.resolveExecution",
    ];
    const FINALIZATION_METHODS: [&str; 1] = ["session.endTurn"];

    fn fill_general(admission: &RpcAdmission) -> Vec<RpcRequestPermit> {
        (0..27)
            .map(|_| admission.try_acquire("tools.execute").unwrap())
            .collect()
    }

    #[tokio::test]
    async fn waiting_tasks_leave_room_for_permission_and_model_configuration() {
        let admission = RpcAdmission::new();
        let mut tasks = JoinSet::new();
        let mut replies = Vec::new();
        // Model pending permissions/queues with explicit replies, not sleeps.
        // Hold each admitted request through completion while reserves are exercised.
        while let Ok(permit) = admission.try_acquire("tools.execute") {
            assert!(tasks.len() < 32);
            let (reply, wait) = oneshot::channel::<()>();
            tasks.spawn(async move {
                let _permit = permit;
                wait.await.unwrap();
            });
            replies.push(reply);
        }
        for method in CONTROL_METHODS {
            let permit = admission.try_acquire(method).expect(method);
            drop(permit);
        }
        assert_eq!(tasks.len(), 27);
        for reply in replies {
            reply.send(()).unwrap();
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap();
        }
        assert_eq!(fill_general(&admission).len(), 27);
    }

    #[tokio::test]
    async fn acquire_for_waits_for_general_capacity_and_tracks_the_request() {
        let admission = RpcAdmission::new();
        let holders = fill_general(&admission);
        let admission_for_waiter = admission.clone();
        let waiter = tokio::spawn(async move {
            admission_for_waiter
                .acquire_for("session.get", Some("test"))
                .await
                .unwrap()
        });

        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        drop(holders.into_iter().next());

        let permit = waiter.await.unwrap();
        assert_eq!(admission.active_summary().len(), 1);
        drop(permit);
        assert!(admission.active_summary().is_empty());
    }

    #[tokio::test]
    async fn pending_rpc_task_limit_is_bounded() {
        let gate = Arc::new(Semaphore::new(MAX_PENDING_RPC_TASKS));
        let permits = (0..MAX_PENDING_RPC_TASKS)
            .map(|_| gate.clone().try_acquire_owned().unwrap())
            .collect::<Vec<_>>();

        assert!(gate.try_acquire().is_err());
        drop(permits.into_iter().next());
        assert!(gate.try_acquire().is_ok());
    }

    #[tokio::test]
    async fn acquire_for_uses_control_reserve_when_general_capacity_is_full() {
        let admission = RpcAdmission::new();
        let holders = fill_general(&admission);
        let permit = admission
            .acquire_for("session.configure", Some("test"))
            .await
            .unwrap();

        assert_eq!(
            admission
                .active_summary()
                .iter()
                .map(|entry| entry.count)
                .sum::<usize>(),
            28
        );
        drop(permit);
        drop(holders);
    }

    #[test]
    fn bulk_and_unknown_methods_never_borrow_reserve() {
        let admission = RpcAdmission::new();
        let _general = fill_general(&admission);
        for method in [
            "tools.execute",
            "session.getContext",
            "session.get",
            "session.list",
            "plugins.list",
            "permissions.pending",
            "session.configure.extra",
            "unknown",
        ] {
            assert!(admission.try_acquire(method).is_err(), "{method}");
        }
        for method in CONTROL_METHODS {
            assert!(admission.try_acquire(method).is_ok(), "{method}");
        }
        for method in FINALIZATION_METHODS {
            assert!(admission.try_acquire(method).is_ok(), "{method}");
        }
    }

    #[test]
    fn controls_prefer_general_and_total_never_exceeds_32() {
        let admission = RpcAdmission::new();
        let first = admission.try_acquire("session.configure").unwrap();
        let general: Vec<_> = (0..26)
            .map(|_| admission.try_acquire("tools.execute").unwrap())
            .collect();
        assert!(admission.try_acquire("tools.execute").is_err());
        let reserve: Vec<_> = (0..4)
            .map(|_| admission.try_acquire("permissions.resolve").unwrap())
            .collect();
        for method in CONTROL_METHODS {
            assert!(admission.try_acquire(method).is_err(), "{method}");
        }
        let finalization = admission.try_acquire("session.endTurn").unwrap();
        drop(first);
        let general_replacement = admission.try_acquire("settings.get").unwrap();
        assert!(admission.try_acquire("providers.list").is_err());
        drop(reserve);
        assert!(admission.try_acquire("session.endTurn").is_err());
        assert!(admission.try_acquire("tools.execute").is_err());
        assert!(admission.try_acquire("plugins.resolveExecution").is_ok());
        drop((general, general_replacement, finalization));
        assert_eq!(fill_general(&admission).len(), 27);
    }

    #[test]
    fn active_summary_groups_methods_and_orders_oldest_first() {
        let now = Instant::now();
        let summary = summarize_active(
            [
                (
                    "tools.execute".to_string(),
                    Some("Read"),
                    now - Duration::from_millis(500),
                ),
                (
                    "tools.execute".to_string(),
                    Some("Read"),
                    now - Duration::from_millis(250),
                ),
                (
                    "session.get".to_string(),
                    None,
                    now - Duration::from_millis(4_000),
                ),
                (
                    "tools.execute".to_string(),
                    Some("Bash"),
                    now - Duration::from_millis(1_000),
                ),
            ],
            now,
        );

        assert_eq!(
            compact_summary(&summary),
            "session.get=1@4000ms,tools.execute/Bash=1@1000ms,tools.execute/Read=2@500ms"
        );
        assert_eq!(
            summary,
            [
                ActiveRpcSummary {
                    method: "session.get".into(),
                    activity: None,
                    count: 1,
                    oldest_ms: 4_000,
                },
                ActiveRpcSummary {
                    method: "tools.execute".into(),
                    activity: Some("Bash"),
                    count: 1,
                    oldest_ms: 1_000,
                },
                ActiveRpcSummary {
                    method: "tools.execute".into(),
                    activity: Some("Read"),
                    count: 2,
                    oldest_ms: 500,
                },
            ]
        );
    }

    #[tokio::test]
    async fn lock_diagnostics_distinguish_holder_waiter_and_cancelled_request() {
        let admission = RpcAdmission::new();
        let state = Arc::new(tokio::sync::Mutex::new(()));
        let holder = admission
            .try_acquire_for("tools.execute", Some("Read"))
            .unwrap();
        let waiter = admission.try_acquire("providers.list").unwrap();
        let first = holder.state(&state);
        let second = waiter.state(&state);
        let guard = first.lock().await;
        {
            let pending = second.lock();
            tokio::pin!(pending);
            tokio::select! {
                biased;
                _ = &mut pending => panic!("lock must still be held"),
                _ = std::future::ready(()) => {}
            }
            let snapshot = admission.lock_summary_at(Instant::now() + Duration::from_secs(2));
            assert!(snapshot.held_ms >= 2000);
            assert!(snapshot.wait_ms >= 2000);
            assert_eq!(snapshot.holder.as_deref(), Some("tools.execute/Read"));
            assert_eq!(snapshot.oldest_waiter.as_deref(), Some("providers.list"));
            assert_eq!(snapshot.waiters, 1);
        }
        assert_eq!(admission.lock_summary().waiters, 0);
        drop(guard);
        assert!(admission.lock_summary().holder.is_none());
        let _next = second.lock().await;
        assert_eq!(
            admission.lock_summary().holder.as_deref(),
            Some("providers.list")
        );
    }

    #[test]
    fn active_summary_tracks_only_live_permitted_requests() {
        let admission = RpcAdmission::new();
        let first = admission.try_acquire("session.get").unwrap();
        let second = admission.try_acquire("tools.execute").unwrap();
        assert_eq!(
            admission
                .active_summary()
                .iter()
                .map(|entry| entry.count)
                .sum::<usize>(),
            2
        );

        drop(first);
        let summary = admission.active_summary();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].method, "tools.execute");
        assert_eq!(summary[0].activity, None);
        assert_eq!(summary[0].count, 1);

        drop(second);
        assert!(admission.active_summary().is_empty());
    }

    #[tokio::test]
    async fn task_guards_return_both_pools_on_success_error_and_cancellation() {
        for method in ["tools.execute", "permissions.resolve"] {
            for outcome in ["success", "error", "cancel", "cancel-before-poll"] {
                let admission = RpcAdmission::new();
                let mut general = fill_general(&admission);
                let _reserve: Vec<_> = (0..3)
                    .map(|_| admission.try_acquire("settings.get").unwrap())
                    .collect();
                if method == "tools.execute" {
                    general.pop();
                }
                let permit = admission.try_acquire(method).unwrap();
                // For the general task, fill the last reserved slot as well.
                let _last = (method == "tools.execute")
                    .then(|| admission.try_acquire("settings.get").unwrap());
                assert!(admission.try_acquire("session.configure").is_err());
                let (started, ready) = oneshot::channel();
                let (finish, wait) = oneshot::channel::<()>();
                let mut tasks = JoinSet::new();
                let task = tasks.spawn(async move {
                    let _permit = permit;
                    started.send(()).unwrap();
                    wait.await.unwrap();
                    if outcome == "error" {
                        Err("handler failed")
                    } else {
                        Ok(())
                    }
                });
                if outcome == "cancel-before-poll" {
                    task.abort();
                } else {
                    ready.await.unwrap();
                    assert!(admission.try_acquire("session.configure").is_err());
                    if outcome == "cancel" {
                        task.abort();
                    } else {
                        finish.send(()).unwrap();
                    }
                }
                let result = tasks.join_next().await.unwrap();
                match outcome {
                    "cancel" | "cancel-before-poll" => assert!(result.unwrap_err().is_cancelled()),
                    "error" => assert_eq!(result.unwrap(), Err("handler failed")),
                    _ => assert_eq!(result.unwrap(), Ok(())),
                }
                assert_eq!(
                    admission
                        .active_summary()
                        .iter()
                        .map(|entry| entry.count)
                        .sum::<usize>(),
                    30
                );
                let _recovered = admission.try_acquire(method).unwrap();
                assert!(admission.try_acquire("session.configure").is_err());
            }
        }
    }
}
