//! Private resource admission and per-access authority; no shared capability registry.
use super::*;
use crate::agent_capabilities::parse_front_matter;

#[derive(Debug, Serialize)]
pub(super) struct Skill {
    #[serde(skip)]
    rel: String,
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Mcp {
    root_path: String,
    servers: Vec<Value>,
    net_domains: Vec<String>,
    any_host: bool,
    settings_defaults: Value,
}

#[derive(Debug, Serialize)]
pub(super) struct Resources {
    skills: Vec<Skill>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mcp: Option<Mcp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) roles: Option<roles::Roles>,
    #[serde(skip)]
    root: PathBuf,
}

fn paths(spec: &Value) -> Vec<&str> {
    spec.get("skills")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

pub(super) fn skill_id(index: usize) -> String {
    format!("expert:{index}")
}

fn summary(index: usize, rel: &str, text: &str) -> Skill {
    let (front, _) = parse_front_matter(text);
    let fallback = Path::new(rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Skill");
    Skill {
        id: skill_id(index),
        rel: rel.to_owned(),
        name: front
            .get("name")
            .filter(|s| !s.trim().is_empty())
            .map_or(fallback, String::as_str)
            .chars()
            .take(120)
            .collect(),
        description: front
            .get("description")
            .map(|s| s.chars().take(400).collect()),
    }
}

pub(super) fn admit(
    manager: &PluginManager,
    root: &Path,
    binding: &Binding,
    spec: &Value,
    roles: Option<roles::Roles>,
) -> Result<Option<Resources>> {
    let skills = paths(spec)
        .iter()
        .enumerate()
        .map(|(i, rel)| {
            let text = PluginManager::expert_skill(root, rel)
                .context("EXPERT_UNAVAILABLE: invalid skill")?;
            Ok(summary(i, rel, &text))
        })
        .collect::<Result<Vec<_>>>()?;
    let servers = spec
        .get("privateMcpServers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if skills.is_empty() && servers.is_empty() && roles.is_none() {
        return Ok(None);
    }
    let mcp = if servers.is_empty() {
        None
    } else {
        let plugin = manager
            .get(&binding.plugin_id)
            .context("EXPERT_UNAVAILABLE: plugin removed")?;
        let manifest = PluginManager::checked_manifest(root)?;
        let net_domains = manifest
            .net
            .as_ref()
            .and_then(|net| net.get("domains"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let mut settings_defaults = serde_json::Map::new();
        if let Some(settings) = manifest
            .contributes
            .as_ref()
            .and_then(|v| v.get("settings"))
            .and_then(Value::as_array)
        {
            for setting in settings {
                if let (Some(key), Some(value)) = (setting["key"].as_str(), setting.get("default"))
                {
                    settings_defaults.insert(key.to_owned(), value.clone());
                }
            }
        }
        Some(Mcp {
            settings_defaults: Value::Object(settings_defaults),
            root_path: root.to_string_lossy().into_owned(),
            servers,
            net_domains,
            any_host: plugin.permissions.iter().any(|p| p == "net.anyHost")
                && manifest.permissions.iter().any(|p| p == "net.anyHost"),
        })
    };
    Ok(Some(Resources {
        skills,
        mcp,
        roles,
        root: root.to_owned(),
    }))
}

// Check execution uses the same live binding, but never grants private resources.
pub(crate) fn authorized_checks(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    turn: &str,
) -> Result<TurnExpert> {
    ensure!(
        crate::plans::live_turn_belongs_to_session(db, id, turn)?,
        "PERMISSION_DENIED: active turn required"
    );
    ensure!(
        matches!(
            sessions::session_mode(db, id)?.as_deref(),
            Some("agent" | "plan" | "goal")
        ),
        "PERMISSION_DENIED: expert check mode required"
    );
    for_turn(db, manager, id)?
        .filter(|e| &e.binding == binding)
        .context("PERMISSION_DENIED: expert binding required")
}

pub(crate) fn authorized(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    turn: &str,
) -> Result<TurnExpert> {
    let expert = authorized_checks(db, manager, id, binding, turn)?;
    ensure!(
        sessions::session_mode(db, id)?.as_deref() == Some("agent"),
        "PERMISSION_DENIED: Agent mode required"
    );
    Ok(expert)
}

pub(crate) fn read_skill(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    turn: &str,
    skill_id: &str,
    role: &str,
) -> Result<Value> {
    let expert = authorized(db, manager, id, binding, turn)?;
    expert.require_role(role, roles::Resource::Skill(skill_id))?;
    // Use the exact validated path that supplied this grant, not a second
    // manifest lookup where the same index could refer to a different file.
    let resources = expert
        .resources
        .context("PERMISSION_DENIED: private skill required")?;
    let skill = resources
        .skills
        .iter()
        .find(|s| s.id == skill_id)
        .context("PERMISSION_DENIED: undeclared skill")?;
    let text = PluginManager::expert_skill(&resources.root, &skill.rel)
        .context("EXPERT_UNAVAILABLE: invalid skill")?;
    let mut value = serde_json::to_value(skill)?;
    value["body"] = Value::String(text);
    Ok(value)
}

pub(super) fn mcp_policy(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    name: &str,
    turn: &str,
    role: &str,
) -> Result<ToolPolicy> {
    let expert = authorized(db, manager, id, binding, turn)?;
    let mut parts = name.splitn(3, ':');
    ensure!(
        parts.next() == Some("mcp"),
        "PERMISSION_DENIED: invalid MCP tool"
    );
    let server = parts
        .next()
        .context("PERMISSION_DENIED: MCP server required")?;
    let tool = parts
        .next()
        .filter(|s| !s.trim().is_empty() && s.len() <= 1024 && !s.chars().any(char::is_control))
        .context("PERMISSION_DENIED: MCP tool required")?;
    expert.require_role(role, roles::Resource::Mcp(server))?;
    let mcp = expert
        .resources
        .and_then(|r| r.mcp)
        .context("PERMISSION_DENIED: private MCP required")?;
    ensure!(
        mcp.servers.iter().any(|s| s["id"].as_str() == Some(server)),
        "PERMISSION_DENIED: undeclared MCP server"
    );
    let display: String = format!("expert_mcp_{server}_{tool}")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    Ok(ToolPolicy {
        wire_name: display,
        risk: "medium",
        grant: approval_key(binding, role, name, "medium"),
    })
}
