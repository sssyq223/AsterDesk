use std::sync::Arc;

use tokio::sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError};

const MAX_IN_FLIGHT_RPC: usize = 32;
const RESERVED_CONTROL_SLOTS: usize = 4;

/// Bounds request tasks, including time spent waiting for permissions and locks.
/// The owned permit must live in the request task until its response is sent.
/// Reserved admission does not bypass the global AppState lock or impose a timeout.
pub(super) struct RpcAdmission {
    general: Arc<Semaphore>,
    control: Arc<Semaphore>,
}

impl RpcAdmission {
    pub(super) fn new() -> Self {
        Self {
            general: Arc::new(Semaphore::new(MAX_IN_FLIGHT_RPC - RESERVED_CONTROL_SLOTS)),
            control: Arc::new(Semaphore::new(RESERVED_CONTROL_SLOTS)),
        }
    }

    pub(super) fn try_acquire(
        &self,
        method: &str,
    ) -> Result<OwnedSemaphorePermit, TryAcquireError> {
        self.general.clone().try_acquire_owned().or_else(|error| {
            if uses_control_reserve(method) {
                self.control.clone().try_acquire_owned()
            } else {
                Err(error)
            }
        })
    }
}

fn uses_control_reserve(method: &str) -> bool {
    matches!(
        method,
        // Replies/cancellation release requests already holding general slots.
        "permissions.resolve" | "tools.abort" | "plugins.resolveExecution"
        // Model selection and its required local metadata follow-ups. No history
        // reads, arbitrary tool execution, or broad domain-prefix exemptions.
        | "session.configure" | "settings.get" | "providers.list"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;
    use tokio::task::JoinSet;

    const CONTROL_METHODS: [&str; 6] = [
        "permissions.resolve",
        "tools.abort",
        "session.configure",
        "settings.get",
        "providers.list",
        "plugins.resolveExecution",
    ];

    fn fill_general(admission: &RpcAdmission) -> Vec<OwnedSemaphorePermit> {
        (0..28)
            .map(|_| admission.try_acquire("tools.execute").unwrap())
            .collect()
    }

    #[tokio::test]
    async fn waiting_tasks_leave_room_for_permission_and_model_configuration() {
        let admission = RpcAdmission::new();
        let mut tasks = JoinSet::new();
        let mut replies = Vec::new();
        // Model pending permissions/queues with explicit replies, not sleeps.
        // Acquire before spawning and hold through completion, exactly as serve does.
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
        assert_eq!(tasks.len(), 28);
        for reply in replies {
            reply.send(()).unwrap();
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap();
        }
        assert_eq!(fill_general(&admission).len(), 28);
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
    }

    #[test]
    fn controls_prefer_general_and_total_never_exceeds_32() {
        let admission = RpcAdmission::new();
        let first = admission.try_acquire("session.configure").unwrap();
        let general: Vec<_> = (0..27)
            .map(|_| admission.try_acquire("tools.execute").unwrap())
            .collect();
        assert!(admission.try_acquire("tools.execute").is_err());
        let reserve: Vec<_> = (0..4)
            .map(|_| admission.try_acquire("permissions.resolve").unwrap())
            .collect();
        for method in CONTROL_METHODS {
            assert!(admission.try_acquire(method).is_err(), "{method}");
        }
        drop(first);
        let general_replacement = admission.try_acquire("settings.get").unwrap();
        assert!(admission.try_acquire("providers.list").is_err());
        drop(reserve);
        assert!(admission.try_acquire("tools.execute").is_err());
        assert!(admission.try_acquire("plugins.resolveExecution").is_ok());
        drop((general, general_replacement));
        assert_eq!(fill_general(&admission).len(), 28);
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
                let _recovered = admission.try_acquire(method).unwrap();
                assert!(admission.try_acquire("session.configure").is_err());
            }
        }
    }
}
