//! Private resource admission and per-access authority; no shared capability registry.
use super::*;
use crate::agent_capabilities::parse_front_matter;

#[derive(Debug, Serialize)]
pub(super) struct Skill {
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
}

fn paths(spec: &Value) -> Vec<&str> {
    spec.get("skills")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

fn summary(index: usize, rel: &str, text: &str) -> Skill {
    let (front, _) = parse_front_matter(text);
    let fallback = Path::new(rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Skill");
    Skill {
        id: format!("expert:{index}"),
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
    if skills.is_empty() && servers.is_empty() {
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
    Ok(Some(Resources { skills, mcp }))
}

pub(crate) fn authorized(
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
        sessions::session_mode(db, id)?.as_deref() == Some("agent"),
        "PERMISSION_DENIED: Agent mode required"
    );
    for_turn(db, manager, id)?
        .filter(|e| &e.binding == binding)
        .context("PERMISSION_DENIED: expert binding required")
}

pub(crate) fn read_skill(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    turn: &str,
    skill_id: &str,
) -> Result<Value> {
    authorized(db, manager, id, binding, turn)?;
    let (current, project) =
        session_binding(db, id)?.context("PERMISSION_DENIED: expert required")?;
    ensure!(
        &current == binding,
        "PERMISSION_DENIED: expert binding changed"
    );
    let (root, expert) = declaration(manager, project.as_deref(), binding)
        .map_err(|_| anyhow::anyhow!("EXPERT_UNAVAILABLE: plugin unavailable"))?;
    let spec = &expert.versions[&binding.bound_version];
    let index = skill_id
        .strip_prefix("expert:")
        .and_then(|s| s.parse::<usize>().ok())
        .context("PERMISSION_DENIED: unknown skill")?;
    ensure!(
        skill_id == format!("expert:{index}"),
        "PERMISSION_DENIED: invalid skill"
    );
    let rel = paths(spec)
        .get(index)
        .copied()
        .context("PERMISSION_DENIED: undeclared skill")?;
    let text =
        PluginManager::expert_skill(&root, rel).context("EXPERT_UNAVAILABLE: invalid skill")?;
    let mut value = serde_json::to_value(summary(index, rel, &text))?;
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
        grant: format!(
            "{GRANT_PREFIX}{}:{}:{}:{name}:medium",
            binding.plugin_id, binding.expert_id, binding.bound_version
        ),
    })
}
