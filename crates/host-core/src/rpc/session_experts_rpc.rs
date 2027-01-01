//! Internal host calls only. No plugin/renderer passthrough.
use super::*;
use crate::session_experts::{self, Binding, Creation};
use serde::Deserialize;

fn map_error(error: anyhow::Error) -> JsonRpcError {
    let message = error.to_string();
    match message.split_once(':').map(|(code, _)| code) {
        Some("NOT_FOUND") => rpc_err(1007, "Session unavailable", "NOT_FOUND"),
        Some("INVALID_PARAMS" | "INVALID_ARGUMENT") => {
            rpc_err(1002, "Invalid expert session", "INVALID_PARAMS")
        }
        Some("PERMISSION_DENIED") => rpc_err(1003, "Expert access denied", "PERMISSION_DENIED"),
        Some("LIMIT_EXCEEDED") => rpc_err(1002, "Expert state limit exceeded", "LIMIT_EXCEEDED"),
        Some("EXPERT_VERSION_STALE") => {
            rpc_err(1008, "Expert selection is stale", "EXPERT_VERSION_STALE")
        }
        Some("EXPERT_UNAVAILABLE") => rpc_err(1003, "Expert unavailable", "EXPERT_UNAVAILABLE"),
        Some("EXPERT_CONFIRMATION_PENDING") => rpc_err(
            1008,
            "An expert confirmation is pending",
            "EXPERT_CONFIRMATION_PENDING",
        ),
        _ => rpc_err(1000, "Session expert operation failed", "INTERNAL"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApprovalRequest {
    session_id: String,
    binding: Binding,
    name: String,
    args: Value,
    turn_id: String,
    tool_call_id: String,
    // Main supplies the caller from its invocation scope, never from tool args.
    #[serde(default = "main_role")]
    role: String,
}

fn main_role() -> String {
    "main".into()
}

fn require_agent_mode(st: &AppState, session: &str) -> Result<(), JsonRpcError> {
    let mode = sessions::session_mode(&st.db, session).map_err(map_error)?;
    if mode.as_deref() != Some("agent") {
        return Err(rpc_err(
            1003,
            "Expert tools require Agent mode",
            "PLUGIN_DISABLED_IN_PLAN",
        ));
    }
    Ok(())
}

pub(super) struct Approval {
    pub(super) role: String,
    binding: Binding,
    name: String,
    policy: session_experts::ToolPolicy,
}

pub(super) fn prepare_approval(
    st: &AppState,
    params: Value,
) -> Result<(ToolsExecuteParams, Approval), JsonRpcError> {
    let invalid = || rpc_err(1002, "Invalid expert tool request", "INVALID_PARAMS");
    let req: ApprovalRequest = serde_json::from_value(params).map_err(|_| invalid())?;
    if [&req.session_id, &req.name, &req.turn_id, &req.tool_call_id]
        .iter()
        .any(|s| s.trim().is_empty())
        || !req.args.is_object()
    {
        return Err(invalid());
    }
    require_agent_mode(st, &req.session_id)?;
    let policy = session_experts::tool_policy(
        &st.db,
        &st.plugins,
        &req.session_id,
        &req.binding,
        &req.name,
        &req.turn_id,
        &req.role,
    )
    .map_err(map_error)?;
    let p = ToolsExecuteParams {
        session_id: req.session_id,
        tool_call_id: req.tool_call_id,
        turn_id: Some(req.turn_id),
        tool_name: policy.wire_name.clone(),
        args: req.args,
        declared_risk: Some(policy.risk.into()),
        _mode: String::new(),
        exec_scope: None,
        permission_scope: None,
        plan_safe_actions: None,
        expected_command_shell_id: None,
        expected_command_shell_dialect: None,
        timeout_ms: None,
    };
    Ok((
        p,
        Approval {
            binding: req.binding,
            name: req.name,
            role: req.role,
            policy,
        },
    ))
}

impl Approval {
    pub(super) fn grant(&self) -> &str {
        &self.policy.grant
    }

    pub(super) fn recheck(
        &self,
        st: &AppState,
        p: &ToolsExecuteParams,
    ) -> Result<(), JsonRpcError> {
        if st.shutting_down {
            return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
        }
        let live = session_experts::tool_policy(
            &st.db,
            &st.plugins,
            &p.session_id,
            &self.binding,
            &self.name,
            p.turn_id.as_deref().unwrap_or_default(),
            &self.role,
        )
        .map_err(map_error)?;
        if live != self.policy {
            return Err(rpc_err(1003, "Expert tool changed", "PERMISSION_DENIED"));
        }
        require_agent_mode(st, &p.session_id)?;
        audit::append(&st.db, "expert_tool_approved", Some(&p.session_id), json!({
            "role":self.role,"toolName":p.tool_name,"toolCallId":p.tool_call_id,"turnId":p.turn_id
        })).map_err(map_error)
    }
}

pub(super) fn require_ordinary_name(name: &str) -> Result<(), JsonRpcError> {
    if name.starts_with(session_experts::GRANT_PREFIX) {
        return Err(rpc_err(1002, "Reserved tool name", "INVALID_PARAMS"));
    }
    Ok(())
}

pub(super) fn create(
    st: &AppState,
    method: &str,
    params: Value,
    options: sessions::SessionCreateOptions,
    default_title: bool,
) -> Result<sessions::SessionSummary, JsonRpcError> {
    if options.permission_mode.is_some()
        || params
            .get("projectPath")
            .is_some_and(|p| !p.is_null() && !p.is_string())
    {
        return Err(rpc_err(
            1002,
            "Expected a local user session",
            "INVALID_PARAMS",
        ));
    }
    let binding: Binding = serde_json::from_value(params["binding"].clone())
        .map_err(|_| rpc_err(1002, "Expected expert binding", "INVALID_PARAMS"))?;
    let kind = if method == "experts.createSession" {
        Creation::Declaration
    } else {
        Creation::Prompt
    };
    session_experts::create(&st.db, &st.plugins, options, default_title, binding, kind)
        .map_err(map_error)
}

pub(super) fn handles(method: &str) -> bool {
    matches!(
        method,
        "experts.resolve"
            | "experts.list"
            | "experts.forTurn"
            | "experts.resources"
            | "experts.readSkill"
            | "experts.state.list"
            | "experts.state.read"
            | "experts.state.batch"
            | "experts.state.readFile"
            | "experts.state.writeFile"
            | "experts.state.deleteFile"
            | "experts.confirmations.create"
            | "experts.confirmations.get"
            | "experts.confirmations.resolve"
            | "experts.confirmations.interrupt"
            | "experts.confirmations.dismiss"
    )
}

pub(super) fn dispatch(st: &AppState, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    if method == "experts.list" {
        let project = match params.get("projectId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id.as_str()),
            _ => return Err(rpc_err(1002, "Invalid project id", "INVALID_PARAMS")),
        };
        let experts = session_experts::list(&st.db, &st.plugins, project).map_err(map_error)?;
        return Ok(json!({"experts":experts}));
    }
    let id = params["sessionId"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    if let Some(operation) = method.strip_prefix("experts.confirmations.") {
        if st.shutting_down {
            return Err(rpc_err(1001, "host is shutting down", "HOST_SHUTTING_DOWN"));
        }
        return session_experts::confirmations::handle(&st.db, &st.plugins, id, operation, &params)
            .map_err(map_error);
    }
    if matches!(
        method,
        "experts.state.readFile" | "experts.state.writeFile" | "experts.state.deleteFile"
    ) {
        let invalid = || rpc_err(1002, "Invalid expert state file request", "INVALID_PARAMS");
        let count = if method == "experts.state.writeFile" {
            4
        } else {
            3
        };
        if params.as_object().map(|obj| obj.len()) != Some(count) || !params["binding"].is_object()
        {
            return Err(invalid());
        }
        let binding = Binding::deserialize(&params["binding"]).map_err(|_| invalid())?;
        let name = params["name"].as_str().ok_or_else(invalid)?;
        if method == "experts.state.readFile" {
            let content = session_experts::state_read_file(&st.db, &st.plugins, id, &binding, name)
                .map_err(map_error)?;
            return Ok(json!({"content":content}));
        }
        if method == "experts.state.writeFile" {
            let content = params["content"].as_str().ok_or_else(invalid)?;
            session_experts::state_write_file(&st.db, &st.plugins, id, &binding, name, content)
                .map_err(map_error)?;
        } else {
            session_experts::state_delete_file(&st.db, &st.plugins, id, &binding, name)
                .map_err(map_error)?;
        }
        return Ok(json!({"ok":true}));
    }
    if matches!(
        method,
        "experts.state.list" | "experts.state.read" | "experts.state.batch"
    ) {
        let invalid = || rpc_err(1002, "Invalid expert state request", "INVALID_PARAMS");
        let count = if method == "experts.state.list" { 2 } else { 3 };
        if params.as_object().map(|obj| obj.len()) != Some(count) || !params["binding"].is_object()
        {
            return Err(invalid());
        }
        let binding = Binding::deserialize(&params["binding"]).map_err(|_| invalid())?;
        if method == "experts.state.list" {
            let keys = session_experts::state_list(&st.db, &st.plugins, id, &binding)
                .map_err(map_error)?;
            return Ok(json!({"keys":keys}));
        }
        if method == "experts.state.read" {
            let key = params["key"].as_str().ok_or_else(invalid)?;
            let value = session_experts::state_read(&st.db, &st.plugins, id, &binding, key)
                .map_err(map_error)?;
            return Ok(json!({"value":value}));
        }
        let changes = params["changes"].as_array().ok_or_else(invalid)?;
        session_experts::state_batch(&st.db, &st.plugins, id, &binding, changes)
            .map_err(map_error)?;
        return Ok(json!({"ok":true}));
    }
    if matches!(method, "experts.resources" | "experts.readSkill") {
        let invalid = || rpc_err(1002, "Invalid expert resource request", "INVALID_PARAMS");
        let binding: Binding =
            serde_json::from_value(params["binding"].clone()).map_err(|_| invalid())?;
        let turn = params["turnId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(invalid)?;
        if method == "experts.readSkill" {
            let skill_id = params["id"].as_str().ok_or_else(invalid)?;
            let role = match params.get("role") {
                None => "main",
                Some(value) => value.as_str().ok_or_else(invalid)?,
            };
            let skill = session_experts::resources::read_skill(
                &st.db,
                &st.plugins,
                id,
                &binding,
                turn,
                skill_id,
                role,
            )
            .map_err(map_error)?;
            audit::append(
                &st.db,
                "expert_skill_read",
                Some(id),
                json!({"role":role,"skillId":skill_id,"turnId":turn}),
            )
            .map_err(map_error)?;
            return Ok(json!({"skill":skill}));
        }
        let expert =
            session_experts::resources::authorized_checks(&st.db, &st.plugins, id, &binding, turn)
                .map_err(map_error)?;
        return Ok(json!({"expert":expert}));
    }
    if method == "experts.forTurn" {
        let expert = session_experts::for_turn(&st.db, &st.plugins, id).map_err(map_error)?;
        return Ok(json!({"expert":expert}));
    }
    let result = session_experts::resolve(&st.db, &st.plugins, id).map_err(map_error)?;
    Ok(json!(result))
}

#[cfg(test)]
mod tests;
