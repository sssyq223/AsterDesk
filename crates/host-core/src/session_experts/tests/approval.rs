use super::*;
use crate::{
    rpc::{handle_request, JsonRpcError},
    state::AppState,
};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, Mutex};

const APPROVE: &str = "experts.approveTool";

struct Fixture {
    root: tempfile::TempDir,
    state: Arc<Mutex<AppState>>,
    params: Value,
    tx: mpsc::UnboundedSender<String>,
    rx: mpsc::UnboundedReceiver<String>,
}

impl Fixture {
    fn new(mode: &str, permission: &str) -> Result<Self> {
        let root = tempfile::tempdir()?;
        let mut app = AppState::open(root.path())?;
        app.handshook = true;
        let package = root.path().join("package");
        publish(&package, "v1", true)?;
        let long = "a".repeat(57);
        version(
            root.path(),
            json!({"entry":"expert.mjs", "privateTools":[
                {"name":"read-file","description":"Inspect","risk":"low","planSafeActions":["view"]},
                {"name":"Write","description":"Write","risk":"high"},
                {"name":format!("{long}x"),"description":"First"},
                {"name":format!("{long}y"),"description":"Second"}
            ]}),
        )?;
        app.plugins
            .load_dev_with_grants(&package.to_string_lossy(), Some(&[AGENT_EXPERT.into()]))?;
        let id = create(
            &app.db,
            &app.plugins,
            SessionCreateOptions {
                mode: Some(mode.into()),
                permission_mode: Some(permission.into()),
                ..Default::default()
            },
            true,
            selection("v1"),
            Creation::Prompt,
        )?
        .id;
        let turn = sessions::begin_turn(&app.db, &id, None, None)?;
        let params = json!({"sessionId":id,"binding":selection("v1"),"name":"read-file",
            "args":{"action":"view"},"toolCallId":"call","turnId":turn});
        let (tx, rx) = mpsc::unbounded_channel();
        Ok(Self {
            root,
            state: Arc::new(Mutex::new(app)),
            params,
            tx,
            rx,
        })
    }

    fn call(
        &self,
        method: &'static str,
        params: Value,
    ) -> impl std::future::Future<Output = Result<Value, JsonRpcError>> + 'static {
        let state = self.state.clone();
        let tx = self.tx.clone();
        async move {
            tokio::time::timeout(
                Duration::from_secs(5),
                handle_request(state, method, params, tx),
            )
            .await
            .unwrap()
        }
    }

    async fn card(&mut self) -> Value {
        let message = tokio::time::timeout(Duration::from_secs(3), self.rx.recv())
            .await
            .unwrap()
            .unwrap();
        let notification: Value = serde_json::from_str(&message).unwrap();
        assert_eq!(notification["method"], "permissions.request");
        notification["params"].clone()
    }

    async fn resolve(&self, card: &Value, decision: &str) {
        self.call(
            "permissions.resolve",
            json!({"requestId":card["requestId"], "decision":decision}),
        )
        .await
        .unwrap();
    }
}

fn error(result: Result<Value, JsonRpcError>) -> Value {
    json!(result.unwrap_err())["data"]["errorCode"].clone()
}

#[tokio::test]
async fn expert_auto_requires_live_binding_declaration_and_turn_without_execution() -> Result<()> {
    let f = Fixture::new("agent", "auto")?;
    let mut p = f.params.clone();
    p["name"] = json!("Write");
    assert_eq!(
        f.call(APPROVE, p.clone()).await.unwrap(),
        json!({"ok":true})
    );
    assert!(f.rx.is_empty());
    for (key, value, expected) in [
        ("name", json!("expert_read_file"), "PERMISSION_DENIED"),
        ("name", json!("Bash"), "PERMISSION_DENIED"),
        ("turnId", json!("other"), "PERMISSION_DENIED"),
        ("binding", json!(selection("v2")), "PERMISSION_DENIED"),
        ("toolCallId", json!(" "), "INVALID_PARAMS"),
        ("declaredRisk", json!("low"), "INVALID_PARAMS"),
        ("permissionScope", json!("auto"), "INVALID_PARAMS"),
        ("toolName", json!("Read"), "INVALID_PARAMS"),
    ] {
        let mut bad = p.clone();
        bad[key] = value;
        assert_eq!(error(f.call(APPROVE, bad).await), expected, "{key}");
    }
    version(f.root.path(), json!({"prompt":"No entry"}))?;
    assert_eq!(error(f.call(APPROVE, p).await), "PERMISSION_DENIED");
    Ok(())
}

#[tokio::test]
async fn expert_contract_modes_deny_even_auto_and_plan_safe_actions() -> Result<()> {
    for mode in ["plan", "goal"] {
        let f = Fixture::new(mode, "auto")?;
        assert_eq!(
            error(f.call(APPROVE, f.params.clone()).await),
            "PLUGIN_DISABLED_IN_PLAN"
        );
        assert!(f.rx.is_empty());
    }
    Ok(())
}

#[tokio::test]
async fn expert_permissions_share_cards_but_not_grants_or_dispatch() -> Result<()> {
    let mut f = Fixture::new("agent", "ask")?;
    let p = f.params.clone();
    let id = p["sessionId"].as_str().unwrap();
    f.state
        .lock()
        .await
        .session_grants
        .insert(id.into(), vec!["expert_read_file".into()]);
    let pending = tokio::spawn(f.call(APPROVE, p.clone()));
    let card = f.card().await;
    assert_eq!(card["toolName"], "expert_read_file");
    assert_eq!(card["risk"], "medium");
    assert_eq!(card["argsPreview"], p["args"]);
    assert_eq!(card["toolCallId"], p["toolCallId"]);
    f.resolve(&card, "allow-session").await;
    assert_eq!(pending.await?.unwrap(), json!({"ok":true}));
    f.state
        .lock()
        .await
        .session_grants
        .get_mut(id)
        .unwrap()
        .retain(|g| g != "expert_read_file");
    assert_eq!(
        f.call(APPROVE, p.clone()).await.unwrap(),
        json!({"ok":true})
    );
    // Caller flags must not turn ordinary execution into approval-only success.
    let ordinary = json!({"sessionId":id,"toolCallId":"ordinary","toolName":"expert_read_file",
        "mode":"agent","args":{},"approvalOnly":true,"binding":p["binding"]});
    let pending = tokio::spawn(f.call("tools.execute", ordinary));
    let card = f.card().await;
    f.resolve(&card, "deny").await;
    assert_eq!(pending.await?.unwrap()["errorCode"], "TOOL_DENIED");
    let mut high = p.clone();
    high["name"] = json!("Write");
    let pending = tokio::spawn(f.call(APPROVE, high));
    let card = f.card().await;
    assert_eq!(card["toolName"], "expert_Write");
    assert_eq!(card["risk"], "high");
    f.resolve(&card, "deny").await;
    assert_eq!(error(pending.await?), "TOOL_DENIED");
    let mut long = p.clone();
    long["name"] = json!(format!("{}y", "a".repeat(57)));
    let pending = tokio::spawn(f.call(APPROVE, long));
    let card = f.card().await;
    assert_eq!(card["toolName"], format!("expert_{}_1", "a".repeat(55)));
    assert_eq!(card["risk"], "medium");
    f.resolve(&card, "allow-once").await;
    assert_eq!(pending.await?.unwrap(), json!({"ok":true}));
    assert!(f.rx.is_empty());
    Ok(())
}

#[tokio::test]
async fn expert_pending_abort_and_ended_turn_never_grant() -> Result<()> {
    let mut f = Fixture::new("agent", "ask")?;
    let p = f.params.clone();
    let pending = tokio::spawn(f.call(APPROVE, p.clone()));
    let _card = f.card().await;
    assert_eq!(error(f.call(APPROVE, p.clone()).await), "TOOL_BUSY");
    let abort = f
        .call(
            "tools.abort",
            json!({"sessionId":p["sessionId"],"toolCallId":p["toolCallId"]}),
        )
        .await
        .unwrap();
    assert_eq!(abort["found"], true);
    assert_eq!(error(pending.await?), "TOOL_ABORTED");
    let pending = tokio::spawn(f.call(APPROVE, p.clone()));
    let card = f.card().await;
    sessions::end_turn(
        &f.state.lock().await.db,
        p["turnId"].as_str().unwrap(),
        "completed",
        None,
        None,
        false,
    )?;
    f.resolve(&card, "allow-session").await;
    assert_eq!(error(pending.await?), "PERMISSION_DENIED");
    let st = f.state.lock().await;
    assert!(st.session_grants.is_empty());
    assert!(st.permissions.pending_requests(None).is_empty());
    assert!(st.active_bash_cancellations.is_empty());
    Ok(())
}
