//! Admission of declarative session experts. No module or server is started here.
use std::collections::HashSet;
use std::path::Path;

use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};

use super::{array_of, is_contrib_id, require_permission, PluginManifest};
use crate::plugins::permissions::AGENT_EXPERT;
use assets::{Asset, Package};

mod assets;
mod mcp;
#[cfg(test)]
mod tests;

const MAX_EXPERTS: usize = 16;
const MAX_VERSIONS: usize = 16;
const MAX_PRIVATE_TOOLS: usize = 32;
const MAX_PRIVATE_MCP_SERVERS: usize = 8;
const MAX_LOCAL_SUBAGENTS: usize = 16;
const MAX_CHECKS: usize = 16;

type Object = Map<String, Value>;

fn reserved(s: &str) -> bool {
    matches!(s, "__proto__" | "constructor" | "prototype")
}

fn version_key(s: &str) -> bool {
    s.len() <= 64
        && !reserved(s)
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn expert_id(s: &str) -> bool {
    version_key(s)
        && s.as_bytes()[0].is_ascii_lowercase()
        && !s.bytes().any(|c| c.is_ascii_uppercase())
}

fn object<'a>(value: &'a Value, label: &str) -> Result<&'a Object> {
    value
        .as_object()
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: {label} must be an object"))
}

fn text<'a>(obj: &'a Object, field: &str) -> Result<&'a str> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or_else(|| anyhow!("PLUGIN_INVALID: expert {field} must be a non-empty string"))
}

fn optional_list<'a>(obj: &'a Object, field: &str) -> Result<&'a [Value]> {
    match obj.get(field) {
        Some(value) => array_of(value, field),
        None => Ok(&[]),
    }
}

fn strings(obj: &Object, field: &str) -> Result<()> {
    for value in optional_list(obj, field)? {
        if !value
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
        {
            bail!("PLUGIN_INVALID: expert {field} entries must be non-empty strings");
        }
    }
    Ok(())
}

/// Each list has a version-local namespace. Only tools and MCP servers also
/// receive wire names, where `-` and `_` are indistinguishable.
fn declarations<'a>(
    obj: &'a Object,
    field: &str,
    key: &str,
    limit: usize,
    mut check: impl FnMut(&Object) -> Result<()>,
) -> Result<HashSet<&'a str>> {
    let entries = optional_list(obj, field)?;
    if entries.len() > limit {
        bail!("PLUGIN_INVALID: expert {field} exceeds limit of {limit}");
    }
    let mut names = HashSet::new();
    let mut wire_names = HashSet::new();
    for value in entries {
        let item = object(value, field)?;
        let name = text(item, key)?;
        if !is_contrib_id(name) || reserved(name) || !names.insert(name) {
            bail!("PLUGIN_INVALID: invalid or duplicate expert {field} {key}");
        }
        if matches!(field, "privateTools" | "privateMcpServers")
            && !wire_names.insert(name.replace('-', "_"))
        {
            bail!("PLUGIN_INVALID: expert {field} wire name collision");
        }
        check(item).map_err(|e| anyhow!("{field}.{name}: {e}"))?;
    }
    Ok(names)
}

fn validate_tool(tool: &Object) -> Result<()> {
    text(tool, "description")?;
    if tool
        .get("risk")
        .is_some_and(|v| !matches!(v.as_str(), Some("low" | "medium" | "high")))
    {
        bail!("invalid tool risk");
    }
    if let Some(schema) = tool.get("schema") {
        object(schema, "schema")?;
    }
    strings(tool, "planSafeActions")
}

fn validate_check(check: &Object) -> Result<()> {
    let applies = optional_list(check, "appliesTo")?;
    if applies.is_empty()
        || applies
            .iter()
            .any(|v| !matches!(v.as_str(), Some("delivery" | "planDraft" | "goalStage")))
    {
        bail!("invalid or empty appliesTo");
    }
    if check.get("required").is_some_and(|v| !v.is_boolean()) {
        bail!("required must be a boolean");
    }
    if let Some(timeout) = check.get("timeoutMs") {
        if !timeout.as_f64().is_some_and(|n| n.is_finite() && n > 0.0) {
            bail!("timeoutMs must be positive and finite");
        }
    }
    Ok(())
}

fn validate_modes(modes: &Object) -> Result<()> {
    let valid = |v: &Value| matches!(v.as_str(), Some("agent" | "ptc"));
    let allowed = modes
        .get("allowed")
        .map(|v| array_of(v, "baseModes.allowed"))
        .transpose()?;
    if allowed.is_some_and(|list| list.is_empty() || !list.iter().all(valid)) {
        bail!("invalid baseModes.allowed");
    }
    if let Some(preferred) = modes.get("preferred") {
        if !valid(preferred) || allowed.is_some_and(|list| !list.contains(preferred)) {
            bail!("baseModes.preferred must be an allowed mode");
        }
    }
    Ok(())
}

fn validate_prompt(pkg: &mut Package<'_>, obj: &Object) -> Result<()> {
    if obj.get("prompt").is_some_and(|v| !v.is_string()) {
        bail!("prompt must be a string");
    }
    if obj.contains_key("promptFile") {
        pkg.check(text(obj, "promptFile")?, Asset::Prompt)?;
    }
    Ok(())
}

fn validate_version(
    pkg: &mut Package<'_>,
    net: &mut mcp::Network<'_>,
    version: &Object,
) -> Result<()> {
    if version.contains_key("entry") {
        pkg.check(text(version, "entry")?, Asset::Module)?;
    }
    validate_prompt(pkg, version)?;
    if let Some(modes) = version.get("baseModes") {
        validate_modes(object(modes, "baseModes")?)?;
    }
    let mut skills = HashSet::new();
    for skill in optional_list(version, "skills")? {
        let path = skill
            .as_str()
            .ok_or_else(|| anyhow!("skills entries must be paths"))?;
        if !skills.insert(path) {
            bail!("duplicate private skill");
        }
        pkg.check(path, Asset::Skill)?;
    }
    let tools = declarations(
        version,
        "privateTools",
        "name",
        MAX_PRIVATE_TOOLS,
        validate_tool,
    )?;
    let servers = declarations(
        version,
        "privateMcpServers",
        "id",
        MAX_PRIVATE_MCP_SERVERS,
        |server| mcp::validate(pkg, net, server),
    )?;
    let validate_grants = |grant: &Object| -> Result<()> {
        for (field, declared) in [("tools", &tools), ("mcp", &servers), ("skills", &skills)] {
            for value in optional_list(grant, field)? {
                if !value.as_str().is_some_and(|name| declared.contains(name)) {
                    bail!("{field} references an undeclared private resource");
                }
            }
        }
        Ok(())
    };
    let mut local = HashSet::new();
    if let Some(subagents) = version.get("subagents") {
        let subagents = object(subagents, "subagents")?;
        if subagents
            .get("inheritGlobal")
            .is_some_and(|v| !v.is_boolean())
        {
            bail!("subagents.inheritGlobal must be a boolean");
        }
        local = declarations(subagents, "local", "name", MAX_LOCAL_SUBAGENTS, |agent| {
            if text(agent, "name")? == "main" {
                bail!("reserved role name main");
            }
            text(agent, "description")?;
            validate_prompt(pkg, agent)?;
            strings(agent, "builtinTools")?;
            for field in ["model", "thinkingLevel"] {
                if agent.contains_key(field) {
                    text(agent, field)?;
                }
            }
            validate_grants(agent)
        })?;
    }
    if let Some(roles) = version.get("roles") {
        for (role, grant) in object(roles, "roles")? {
            if role != "main" && !local.contains(role.as_str()) {
                bail!("roles references an unknown role");
            }
            validate_grants(object(grant, "role grant")?)?;
        }
    }
    declarations(version, "checks", "id", MAX_CHECKS, validate_check)?;
    Ok(())
}

pub(super) fn validate(
    root: &Path,
    manifest: &PluginManifest,
    raw: &Value,
    archive_file: Option<&dyn Fn(&Path) -> bool>,
) -> Result<()> {
    let entries = array_of(raw, "contributes.experts")?;
    if entries.is_empty() {
        return Ok(());
    }
    if manifest.schema_version != 1 {
        bail!("PLUGIN_INVALID: contributes.experts requires schemaVersion 1");
    }
    require_permission(manifest, AGENT_EXPERT, "session experts")?;
    if entries.len() > MAX_EXPERTS {
        bail!("PLUGIN_INVALID: contributes.experts exceeds limit of {MAX_EXPERTS}");
    }
    let mut pkg = Package::new(root, archive_file)?;
    let mut net = mcp::Network::new(manifest);
    let mut ids = HashSet::new();
    for expert in entries {
        let expert = object(expert, "expert")?;
        let id = text(expert, "id")?;
        if !expert_id(id) || !ids.insert(id) {
            bail!("PLUGIN_INVALID: invalid or duplicate expert id");
        }
        text(expert, "label")?;
        if expert.get("description").is_some_and(|v| !v.is_string()) {
            bail!("PLUGIN_INVALID: expert description must be a string");
        }
        if expert.contains_key("avatar") {
            pkg.check(text(expert, "avatar")?, Asset::Avatar)?;
        }
        let versions = expert
            .get("versions")
            .and_then(Value::as_object)
            .filter(|v| (1..=MAX_VERSIONS).contains(&v.len()))
            .ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: expert {id} requires 1..={MAX_VERSIONS} versions")
            })?;
        if !versions.contains_key(text(expert, "latest")?) {
            bail!("PLUGIN_INVALID: expert {id}.latest not present in versions");
        }
        for (key, version) in versions {
            if !version_key(key) {
                bail!("PLUGIN_INVALID: expert {id} has invalid version key");
            }
            validate_version(&mut pkg, &mut net, object(version, "expert version")?)
                .map_err(|e| anyhow!("PLUGIN_INVALID: experts.{id}.{key}: {e}"))?;
        }
    }
    Ok(())
}
