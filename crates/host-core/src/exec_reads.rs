use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

/// Ephemeral Host-owned grants. Never persisted or accepted for mutations.
#[derive(Clone)]
pub struct ExecReadScope {
    pub session: String,
    pub call: String,
    pub code: String,
    created: Instant,
    closed: Arc<AtomicBool>,
    pub decision: Arc<Mutex<Option<bool>>>,
}

impl ExecReadScope {
    pub fn active(&self) -> bool {
        !self.closed.load(Ordering::Acquire) && self.created.elapsed() < Duration::from_secs(120)
    }
}

#[derive(Default)]
pub struct ExecReadScopes(HashMap<String, ExecReadScope>);

impl ExecReadScopes {
    pub fn begin(&mut self, session: &str, call: &str, code: &str) -> Result<String, &'static str> {
        self.0.retain(|_, scope| scope.active());
        if self.0.len() >= 128
            || self
                .0
                .values()
                .any(|s| s.session == session && s.call == call)
        {
            return Err("exec scope capacity or duplicate invocation");
        }
        let token = uuid::Uuid::new_v4().to_string();
        self.0.insert(
            token.clone(),
            ExecReadScope {
                session: session.into(),
                call: call.into(),
                code: code.into(),
                created: Instant::now(),
                closed: Arc::new(AtomicBool::new(false)),
                decision: Arc::new(Mutex::new(None)),
            },
        );
        Ok(token)
    }

    pub fn get(&self, token: &str, session: &str) -> Option<ExecReadScope> {
        self.0
            .get(token)
            .filter(|s| s.active() && s.session == session)
            .cloned()
    }

    pub fn end(&mut self, token: &str, session: &str) -> Option<ExecReadScope> {
        if self.0.get(token)?.session != session {
            return None;
        }
        let scope = self.0.remove(token)?;
        scope.closed.store(true, Ordering::Release);
        Some(scope)
    }

    pub fn clear(&mut self) {
        for scope in self.0.values() {
            scope.closed.store(true, Ordering::Release);
        }
        self.0.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revocation_reaches_captured_scopes_without_crossing_session_ownership() {
        let mut scopes = ExecReadScopes::default();
        let token = scopes.begin("owner", "exec", "return 1;").unwrap();
        let captured = scopes.get(&token, "owner").unwrap();
        assert!(scopes.get(&token, "foreign").is_none());
        assert!(scopes.end(&token, "foreign").is_none());
        assert!(scopes.begin("owner", "exec", "return 2;").is_err());
        assert!(captured.active());
        scopes.end(&token, "owner").unwrap();
        assert!(!captured.active());
        let next = scopes.begin("owner", "exec", "return 3;").unwrap();
        let captured = scopes.get(&next, "owner").unwrap();
        scopes.clear();
        assert!(!captured.active());
        assert!(scopes.get(&next, "owner").is_none());
    }

    #[test]
    fn orphaned_scopes_expire_and_capacity_is_bounded() {
        let mut scopes = ExecReadScopes::default();
        let expired = scopes.begin("owner", "exec", "return 1;").unwrap();
        scopes.0.get_mut(&expired).unwrap().created = Instant::now() - Duration::from_secs(121);
        assert!(scopes.get(&expired, "owner").is_none());
        scopes.begin("owner", "exec", "return 2;").unwrap();
        for i in 1..128 {
            scopes
                .begin("owner", &format!("exec-{i}"), "return 1;")
                .unwrap();
        }
        assert!(scopes.begin("owner", "overflow", "return 1;").is_err());
        scopes.clear();
        assert!(scopes.begin("owner", "overflow", "return 1;").is_ok());
    }
}
