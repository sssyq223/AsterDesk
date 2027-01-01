//! Constant-space replay fences. All transitions run under the AppState lock.
use std::collections::HashMap;
use uuid::Uuid;

const MAX_SESSIONS: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct LeaseIdentity {
    pub(crate) source_generation: u64,
    pub(crate) lease_generation: u64,
    pub(crate) id: Uuid,
}
impl LeaseIdentity {
    fn generation(self) -> (u64, u64) {
        (self.source_generation, self.lease_generation)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct OperationIdentity {
    pub(crate) generation: u64,
    pub(crate) id: Uuid,
}

#[derive(Clone, Default)]
struct OperationFence {
    high: Option<OperationIdentity>,
    cancelled: bool,
    active: Option<OperationIdentity>,
}
impl OperationFence {
    fn begin(&mut self, operation: OperationIdentity) -> bool {
        if let Some(high) = self.high {
            if operation.generation < high.generation
                || (operation.generation == high.generation
                    && (operation != high || self.cancelled))
            {
                return false;
            }
        }
        self.high = Some(operation);
        self.cancelled = false;
        self.active = Some(operation);
        true
    }
    fn cancel(&mut self, operation: OperationIdentity) {
        if self
            .high
            .is_none_or(|high| operation.generation > high.generation)
        {
            self.high = Some(operation);
            self.cancelled = true;
        } else if self.high == Some(operation) {
            self.cancelled = true;
        }
        // A future/foreign cancellation never cancels a different active operation.
        if self.active == Some(operation) {
            self.active = None;
        }
    }
}

struct LeaseFence {
    identity: LeaseIdentity,
    closed: bool,
    operations: OperationFence,
}
impl LeaseFence {
    fn new(identity: LeaseIdentity) -> Self {
        Self {
            identity,
            closed: false,
            operations: OperationFence::default(),
        }
    }
}
struct Binding {
    identity: LeaseIdentity,
    plugin: String,
    strategy: String,
    operations: OperationFence,
}
struct SessionFences {
    newest: LeaseFence,
    binding: Option<Binding>,
}
impl SessionFences {
    // Observe at most one pending acquisition, without invalidating a different
    // active lease. Older generations are rejected forever by the high-water mark.
    fn observe(&mut self, identity: LeaseIdentity) -> Option<&mut LeaseFence> {
        if identity.generation() > self.newest.identity.generation() {
            self.newest = LeaseFence::new(identity);
        }
        (self.newest.identity == identity).then_some(&mut self.newest)
    }
    fn close(&mut self, identity: LeaseIdentity) {
        if let Some(newest) = self.observe(identity) {
            newest.closed = true;
        }
        if self
            .binding
            .as_ref()
            .is_some_and(|binding| binding.identity == identity)
        {
            self.binding = None;
        }
    }
}

#[derive(Default)]
pub(crate) struct ContextStrategyLeases {
    sessions: HashMap<String, SessionFences>,
    // Only the distinct-session safety bound can seal new admissions. There is
    // no per-operation/acquisition history and no normal lifecycle counter.
    sealed_new_sessions: bool,
}
impl ContextStrategyLeases {
    fn session(
        &mut self,
        session: &str,
        identity: LeaseIdentity,
        cleanup: bool,
    ) -> Option<&mut SessionFences> {
        if !self.sessions.contains_key(session)
            && (self.sealed_new_sessions || self.sessions.len() >= MAX_SESSIONS)
        {
            // Never acknowledge an unremembered cleanup then admit its late open.
            self.sealed_new_sessions |= cleanup;
            return None;
        }
        Some(
            self.sessions
                .entry(session.into())
                .or_insert_with(|| SessionFences {
                    newest: LeaseFence::new(identity),
                    binding: None,
                }),
        )
    }
    pub(crate) fn open(
        &mut self,
        session: &str,
        plugin: &str,
        strategy: &str,
        identity: LeaseIdentity,
    ) -> bool {
        let Some(fences) = self.session(session, identity, false) else {
            return false;
        };
        let Some(newest) = fences.observe(identity) else {
            return false;
        };
        if newest.closed {
            return false;
        }
        let operations = newest.operations.clone();
        if let Some(binding) = fences
            .binding
            .as_ref()
            .filter(|binding| binding.identity == identity)
        {
            return binding.plugin == plugin && binding.strategy == strategy;
        }
        fences.binding = Some(Binding {
            identity,
            plugin: plugin.into(),
            strategy: strategy.into(),
            operations,
        });
        true
    }
    pub(crate) fn begin(
        &mut self,
        session: &str,
        plugin: &str,
        strategy: &str,
        identity: LeaseIdentity,
        operation: OperationIdentity,
    ) -> bool {
        let Some(fences) = self.sessions.get_mut(session) else {
            return false;
        };
        let Some(binding) = fences.binding.as_mut() else {
            return false;
        };
        if binding.identity != identity
            || binding.plugin != plugin
            || binding.strategy != strategy
            || !binding.operations.begin(operation)
        {
            return false;
        }
        if fences.newest.identity == identity {
            fences.newest.operations = binding.operations.clone();
        }
        true
    }
    pub(crate) fn active(
        &self,
        session: &str,
        plugin: &str,
        strategy: &str,
        identity: LeaseIdentity,
        operation: OperationIdentity,
    ) -> bool {
        self.sessions
            .get(session)
            .and_then(|fences| fences.binding.as_ref())
            .is_some_and(|binding| {
                binding.identity == identity
                    && binding.plugin == plugin
                    && binding.strategy == strategy
                    && binding.operations.active == Some(operation)
            })
    }
    pub(crate) fn cancel(
        &mut self,
        session: &str,
        identity: LeaseIdentity,
        operation: OperationIdentity,
    ) {
        let Some(fences) = self.session(session, identity, true) else {
            return;
        };
        if let Some(newest) = fences.observe(identity) {
            newest.operations.cancel(operation);
        }
        if let Some(binding) = fences
            .binding
            .as_mut()
            .filter(|binding| binding.identity == identity)
        {
            binding.operations.cancel(operation);
        }
    }
    pub(crate) fn close(&mut self, session: &str, identity: LeaseIdentity) {
        if let Some(fences) = self.session(session, identity, true) {
            fences.close(identity);
        }
    }
    pub(crate) fn remove_session(&mut self, session: &str) {
        self.sessions.remove(session);
    }
    pub(crate) fn remove_plugin(&mut self, plugin: &str) {
        for fences in self.sessions.values_mut() {
            if let Some(binding) = fences
                .binding
                .as_ref()
                .filter(|binding| binding.plugin == plugin)
            {
                fences.close(binding.identity);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn lease(source: u64, generation: u64) -> LeaseIdentity {
        LeaseIdentity {
            source_generation: source,
            lease_generation: generation,
            id: Uuid::new_v4(),
        }
    }
    fn operation(generation: u64) -> OperationIdentity {
        OperationIdentity {
            generation,
            id: Uuid::new_v4(),
        }
    }
    #[test]
    fn context_strategy_long_projection_lifecycle_has_no_lifetime_quota() {
        let mut leases = ContextStrategyLeases::default();
        let lease = lease(1, 1);
        assert!(leases.open("s", "p", "strategy", lease));
        let first = operation(1);
        for projection in 1..=1200 {
            let operation = if projection == 1 {
                first
            } else {
                operation(projection)
            };
            assert!(
                leases.begin("s", "p", "strategy", lease, operation),
                "projection {projection}"
            );
            leases.cancel("s", lease, operation);
            assert!(!leases.active("s", "p", "strategy", lease, operation));
            assert!(!leases.begin("s", "p", "strategy", lease, operation));
            assert!(!leases.begin("s", "p", "strategy", lease, first));
        }
        assert_eq!(leases.sessions.len(), 1);
    }
    #[test]
    fn context_strategy_long_acquisition_lifecycle_has_no_lifetime_quota() {
        let mut leases = ContextStrategyLeases::default();
        let first = lease(1, 1);
        for acquisition in 1..=150 {
            let lease = if acquisition == 1 {
                first
            } else {
                lease(1, acquisition)
            };
            let operation = operation(1);
            assert!(
                leases.open("s", "p", "strategy", lease),
                "acquisition {acquisition}"
            );
            assert!(leases.begin("s", "p", "strategy", lease, operation));
            leases.cancel("s", lease, operation);
            leases.close("s", lease);
            assert!(!leases.open("s", "p", "strategy", lease));
            assert!(!leases.open("s", "p", "strategy", first));
        }
        assert_eq!(leases.sessions.len(), 1);
    }
    #[test]
    fn context_strategy_early_cleanup_and_foreign_cleanup_never_resurrect_or_cancel_another() {
        let mut leases = ContextStrategyLeases::default();
        let old = lease(1, 1);
        let op = operation(1);
        leases.cancel("s", old, op);
        assert!(leases.open("s", "p", "strategy", old));
        assert!(!leases.begin("s", "p", "strategy", old, op));
        let active = operation(2);
        assert!(leases.begin("s", "p", "strategy", old, active));
        let later_op = operation(3);
        leases.cancel("s", old, later_op);
        assert!(leases.active("s", "p", "strategy", old, active));
        assert!(!leases.begin("s", "p", "strategy", old, later_op));
        let closed = lease(1, 2);
        leases.close("s", closed);
        assert!(leases.active("s", "p", "strategy", old, active));
        assert!(!leases.open("s", "p", "strategy", closed));
        let newer = lease(1, 3);
        assert!(leases.open("s", "p", "strategy", newer));
        assert!(leases.begin("s", "p", "strategy", newer, op));
        leases.close("s", closed);
        leases.cancel("s", old, active);
        assert!(leases.active("s", "p", "strategy", newer, op));
        assert!(!leases.open("s", "p", "strategy", old));
        leases.close("before-open", closed);
        assert!(!leases.open("before-open", "p", "strategy", closed));
    }
    #[test]
    fn context_strategy_new_source_cannot_be_replaced_by_delayed_old_source_or_uuid_spoof() {
        let mut leases = ContextStrategyLeases::default();
        let old = lease(1, 100);
        let new = lease(2, 1);
        let op = operation(1);
        assert!(leases.open("s", "p", "strategy", old));
        assert!(leases.open("s", "p", "strategy", new));
        assert!(leases.begin("s", "p", "strategy", new, op));
        assert!(!leases.open("s", "p", "strategy", old));
        assert!(!leases.open("s", "p", "strategy", lease(1, 999)));
        assert!(!leases.open("s", "p", "strategy", lease(2, 1)));
        let forged_op = operation(1);
        leases.cancel("s", new, forged_op);
        assert!(leases.active("s", "p", "strategy", new, op));
        assert!(!leases.begin("s", "p", "strategy", new, forged_op));
        let forged_lease = lease(2, 1);
        leases.close("s", forged_lease);
        leases.cancel("s", forged_lease, op);
        assert!(leases.active("s", "p", "strategy", new, op));
    }
    #[test]
    fn context_strategy_distinct_sessions_remain_bounded_and_cleanup_is_fail_closed() {
        let mut leases = ContextStrategyLeases::default();
        let lease = lease(1, 1);
        for n in 0..MAX_SESSIONS {
            assert!(leases.open(&n.to_string(), "p", "s", lease));
        }
        assert!(!leases.open("overflow", "p", "s", lease));
        leases.remove_session("0");
        assert!(leases.open("overflow", "p", "s", lease));
        leases.close("unremembered", lease);
        leases.remove_session("1");
        assert!(!leases.open("unremembered", "p", "s", lease));
        assert!(leases.open("2", "p", "s", lease));
        leases.remove_plugin("p");
        assert!(leases.sessions.values().all(|f| f.binding.is_none()));
    }
}
