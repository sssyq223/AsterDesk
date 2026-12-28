//! Project validated manifest grants once, for both discovery and invocation.
use super::*;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Roles {
    main: Grant,
    inherit_global: bool,
    local: Vec<Local>,
}

#[derive(Debug, Default, Serialize)]
struct Grant {
    tools: Vec<String>,
    mcp: Vec<String>,
    skills: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Local {
    name: String,
    description: String,
    #[serde(default)]
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    builtin_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_level: Option<String>,
    #[serde(skip_deserializing)]
    grant: Grant,
}

fn entries(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

// Manifest validation has already rejected unknown role names and references.
// Project in declaration order, so duplicates never create additional grants
// and a subset of skills keeps the same IDs as the full catalog.
fn grant(spec: &Value, name: &str, inline: &Value) -> Grant {
    let all = name == "main"
        && spec["roles"]
            .as_object()
            .is_none_or(|roles| roles.is_empty());
    let explicit = &spec["roles"][name];
    let allowed = |field: &str| {
        entries(&explicit[field])
            .iter()
            .chain(entries(&inline[field]))
            .filter_map(Value::as_str)
            .collect::<HashSet<_>>()
    };
    let named = |field: &str, list: &str, key: &str| {
        let names = allowed(field);
        entries(&spec[list])
            .iter()
            .filter_map(|v| v[key].as_str())
            .filter(|s| all || names.contains(s))
            .map(str::to_owned)
            .collect()
    };
    let skills = allowed("skills");
    Grant {
        tools: named("tools", "privateTools", "name"),
        mcp: named("mcp", "privateMcpServers", "id"),
        skills: entries(&spec["skills"])
            .iter()
            .enumerate()
            .filter(|(_, rel)| all || rel.as_str().is_some_and(|s| skills.contains(s)))
            .map(|(i, _)| resources::skill_id(i))
            .collect(),
    }
}

pub(super) fn admit(root: &Path, spec: &Value) -> Result<Option<Roles>> {
    if spec.get("roles").is_none() && spec.get("subagents").is_none() {
        return Ok(None);
    }
    let agents = &spec["subagents"];
    let mut local = Vec::new();
    for item in entries(&agents["local"]) {
        let mut agent =
            Local::deserialize(item).context("EXPERT_UNAVAILABLE: invalid local agent")?;
        if item.get("prompt").is_some() || item.get("promptFile").is_some() {
            agent.prompt = PluginManager::expert_prompt(
                root,
                item["prompt"].as_str(),
                item["promptFile"].as_str(),
            )
            .context("EXPERT_UNAVAILABLE: invalid local prompt")?;
        }
        agent.grant = grant(spec, &agent.name, item);
        local.push(agent);
    }
    Ok(Some(Roles {
        main: grant(spec, "main", &Value::Null),
        inherit_global: agents["inheritGlobal"].as_bool().unwrap_or(true),
        local,
    }))
}

pub(super) enum Resource<'a> {
    Tool(&'a str),
    Mcp(&'a str),
    Skill(&'a str),
}

impl TurnExpert {
    pub(super) fn require_role(&self, role: &str, resource: Resource<'_>) -> Result<()> {
        let Some(roles) = self.resources.as_ref().and_then(|r| r.roles.as_ref()) else {
            ensure!(role == "main", "PERMISSION_DENIED: unknown expert role");
            return Ok(());
        };
        let grant = if role == "main" {
            &roles.main
        } else {
            &roles
                .local
                .iter()
                .find(|a| a.name == role)
                .context("PERMISSION_DENIED: unknown expert role")?
                .grant
        };
        let (names, name) = match resource {
            Resource::Tool(name) => (&grant.tools, name),
            Resource::Mcp(name) => (&grant.mcp, name),
            Resource::Skill(name) => (&grant.skills, name),
        };
        ensure!(
            names.iter().any(|n| n == name),
            "PERMISSION_DENIED: resource not granted to expert role"
        );
        Ok(())
    }
}
