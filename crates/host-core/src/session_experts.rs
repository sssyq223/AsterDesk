//! A host-only binding. Selection is committed with creation, never patched
//! onto history. Resolving an upgrade is a read, not permission to execute it.
use crate::{
    db::Database,
    plugins::{PluginManager, PluginSummary, AGENT_EXPERT},
    sessions::{self, SessionCreateOptions, SessionSummary},
};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) mod confirmations;
pub(crate) mod resources;
mod roles;
mod state;
pub(crate) use state::{
    state_batch, state_delete_file, state_list, state_read, state_read_file, state_write_file,
};
#[cfg(test)]
mod tests;

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    plugin_id: String,
    expert_id: String,
    bound_version: String,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Resolution {
    Unbound,
    Exact {
        binding: Binding,
        latest_version: String,
    },
    Upgraded {
        binding: Binding,
        latest_version: String,
    },
    Unavailable {
        binding: Binding,
        reason: &'static str,
    },
}

#[derive(Debug, Serialize)]
pub(crate) struct Choice {
    binding: Binding,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct TurnExpert {
    binding: Binding,
    label: String,
    prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    execution: Option<Execution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resources: Option<resources::Resources>,
}
impl Admission {
    /// Contract modes admit the expert check module, never its private resources.
    fn retain_checks_only(&mut self) {
        self.roles = None;
        if let Some(execution) = self.execution.as_mut() {
            if execution.checks.is_empty() {
                self.execution = None;
            } else {
                execution.private_tools.clear();
            }
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Execution {
    entry: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace: Option<Value>,
    private_tools: Vec<PrivateTool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    checks: Vec<DeliveryCheck>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeliveryCheck {
    id: String,
    applies_to: Vec<CheckSurface>,
    #[serde(skip_serializing_if = "Option::is_none")]
    required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
enum CheckSurface {
    Delivery,
    PlanDraft,
    GoalStage,
}

// Only these validated declaration fields cross the internal execution boundary.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PrivateTool {
    name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    risk: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    schema: Option<serde_json::Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_safe_actions: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Declaration {
    id: String,
    #[serde(skip)]
    workspace: Option<Value>,
    label: String,
    description: Option<String>,
    latest: String,
    versions: serde_json::Map<String, Value>,
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}

struct Admission {
    prompt: String,
    execution: Option<Execution>,
    roles: Option<roles::Roles>,
}

impl Declaration {
    fn admission(&self, root: &Path, version: &str) -> Result<Admission> {
        let declaration = self
            .versions
            .get(version)
            .context("EXPERT_VERSION_STALE: bound version removed")?;
        let spec = declaration
            .as_object()
            .context("EXPERT_UNAVAILABLE: invalid declaration")?;
        let entry = spec.get("entry").and_then(Value::as_str);
        ensure!(
            self.extra.keys().all(|key| key == "avatar")
                && spec.keys().all(|key| matches!(
                    key.as_str(),
                    "prompt"
                        | "promptFile"
                        | "skills"
                        | "privateMcpServers"
                        | "roles"
                        | "subagents"
                ) || (entry.is_some()
                    && matches!(key.as_str(), "entry" | "privateTools" | "checks"))),
            "EXPERT_UNAVAILABLE: unsupported expert"
        );
        let execution = if let Some(rel) = entry {
            let entry = PluginManager::expert_entry(root, rel)
                .context("EXPERT_UNAVAILABLE: invalid entry")?;
            let private_tools = spec
                .get("privateTools")
                .map(Vec::<PrivateTool>::deserialize)
                .transpose()
                .context("EXPERT_UNAVAILABLE: invalid private tools")?
                .unwrap_or_default();
            // General package validation checks identifiers, uniqueness and count.
            // Admit only the exact surface supported by this executable host.
            let mut checks = Vec::new();
            if let Some(raw) = spec.get("checks") {
                checks = Vec::<DeliveryCheck>::deserialize(raw)
                    .context("EXPERT_UNAVAILABLE: invalid delivery checks")?;
                ensure!(
                    !checks.is_empty()
                        && checks.iter().all(|c| {
                            c.id != confirmations::LOOP_GUARD
                                && !c.applies_to.is_empty()
                                && c.applies_to
                                    .iter()
                                    .collect::<std::collections::HashSet<_>>()
                                    .len()
                                    == c.applies_to.len()
                                && c.timeout_ms != Some(0)
                        }),
                    "EXPERT_UNAVAILABLE: invalid delivery checks"
                );
                for check in &mut checks {
                    check.timeout_ms = check.timeout_ms.map(|ms| ms.min(120_000));
                }
            }
            Some(Execution {
                entry,
                workspace: self.workspace.clone(),
                private_tools,
                checks,
            })
        } else {
            None
        };
        let has_resources = ["skills", "privateMcpServers"].iter().any(|key| {
            spec.get(*key)
                .and_then(Value::as_array)
                .is_some_and(|v| !v.is_empty())
        });
        let roles = roles::admit(root, declaration)?;
        let prompt = if (execution.is_some() || has_resources || roles.is_some())
            && !spec.contains_key("prompt")
            && !spec.contains_key("promptFile")
        {
            String::new()
        } else {
            PluginManager::expert_prompt(
                root,
                spec.get("prompt").and_then(Value::as_str),
                spec.get("promptFile").and_then(Value::as_str),
            )
            .context("EXPERT_UNAVAILABLE: invalid prompt")?
        };
        Ok(Admission {
            prompt,
            execution,
            roles,
        })
    }
}

fn declarations(
    plugin: PluginSummary,
    project: Option<&str>,
) -> Result<(PathBuf, Vec<Declaration>), &'static str> {
    if !plugin.enabled || plugin.status != "ready" || !plugin.scope.matches(project) {
        return Err("plugin_disabled");
    }
    if !plugin.permissions.iter().any(|p| p == AGENT_EXPERT) {
        return Err("permission_revoked");
    }
    let root = PathBuf::from(plugin.path.ok_or("plugin_uninstalled")?);
    let manifest = PluginManager::checked_manifest(&root).map_err(|_| "invalid_manifest")?;
    if manifest.id != plugin.id
        || manifest.version != plugin.version
        || manifest.schema_version != 1
    {
        return Err("invalid_manifest");
    }
    if !manifest.permissions.iter().any(|p| p == AGENT_EXPERT) {
        return Err("permission_revoked");
    }
    if manifest.permissions.iter().any(|p| p == "net.anyHost")
        && !plugin.permissions.iter().any(|p| p == "net.anyHost")
    {
        return Err("permission_revoked");
    }
    let entries = manifest
        .contributes
        .and_then(|mut value| value.get_mut("experts").map(Value::take))
        .ok_or("expert_removed")?;
    let mut experts: Vec<Declaration> =
        serde_json::from_value(entries).map_err(|_| "invalid_manifest")?;
    // A fresh manifest can narrow but never expand the registered grant.
    if plugin.permissions.iter().any(|p| p == "fs.read")
        && manifest.permissions.iter().any(|p| p == "fs.read")
        && manifest.fs == plugin.fs
    {
        if let (Some(root), Some(read)) = (
            project.filter(|p| Path::new(p).is_absolute()),
            plugin.fs.as_ref().and_then(|fs| fs.get("read")),
        ) {
            for expert in &mut experts {
                expert.workspace = Some(serde_json::json!({"root":root,"read":read}));
            }
        }
    }
    Ok((root, experts))
}

fn declaration(
    manager: &PluginManager,
    project: Option<&str>,
    binding: &Binding,
) -> Result<(PathBuf, Declaration), &'static str> {
    let plugin = manager
        .get(&binding.plugin_id)
        .ok_or("plugin_uninstalled")?;
    let (root, experts) = declarations(plugin, project)?;
    let expert = experts
        .into_iter()
        .find(|item| item.id == binding.expert_id)
        .ok_or("expert_removed")?;
    Ok((root, expert))
}

fn local_project(path: Option<&str>) -> bool {
    !path.is_some_and(|p| {
        let path = p.trim().replace('\\', "/");
        path.starts_with("remote-project:")
            || path.contains('\0')
            || path.split('/').any(|part| part == "..")
    })
}

pub(crate) fn list(
    db: &Database,
    manager: &PluginManager,
    project_id: Option<&str>,
) -> Result<Vec<Choice>> {
    let project = project_id
        .map(|raw| {
            let id = raw
                .parse::<i64>()
                .ok()
                .filter(|id| *id > 0 && id.to_string() == raw)
                .context("INVALID_PARAMS: invalid project id")?;
            db.project_path(id)?
                .context("INVALID_PARAMS: unknown project")
        })
        .transpose()?;
    ensure!(
        local_project(project.as_deref()),
        "INVALID_PARAMS: local project required"
    );
    let mut choices = Vec::new();
    for plugin in manager.list() {
        let plugin_id = plugin.id.clone();
        let Ok((root, experts)) = declarations(plugin, project.as_deref()) else {
            continue;
        };
        for expert in experts {
            if expert.admission(&root, &expert.latest).is_ok() {
                choices.push(Choice {
                    binding: Binding {
                        plugin_id: plugin_id.clone(),
                        expert_id: expert.id,
                        bound_version: expert.latest,
                    },
                    label: expert.label,
                    description: expert.description,
                });
            }
        }
    }
    Ok(choices)
}

pub(crate) enum Creation {
    Declaration,
    Prompt,
}

pub(crate) fn create(
    db: &Database,
    manager: &PluginManager,
    options: SessionCreateOptions,
    default_title: bool,
    binding: Binding,
    kind: Creation,
) -> Result<SessionSummary> {
    ensure!(
        local_project(options.project_path.as_deref()),
        "INVALID_PARAMS: local project required"
    );
    let tx = db.conn().unchecked_transaction()?;
    let session = sessions::create_session_with_title_source(db, options, default_title)?;
    ensure!(
        local_project(session.project_path.as_deref()),
        "INVALID_PARAMS: local project required"
    );
    let (root, current) = declaration(manager, session.project_path.as_deref(), &binding)
        .map_err(|reason| anyhow::anyhow!("EXPERT_UNAVAILABLE: {reason}"))?;
    ensure!(
        current.latest == binding.bound_version,
        "EXPERT_VERSION_STALE: select the latest version"
    );
    if matches!(kind, Creation::Prompt) {
        current.admission(&root, &binding.bound_version)?;
    }
    tx.execute("INSERT INTO session_experts(session_id,plugin_id,expert_id,bound_version) VALUES (?1,?2,?3,?4)",params![session.id,binding.plugin_id,binding.expert_id,binding.bound_version])?;
    tx.commit()?;
    Ok(session)
}

fn session_binding(db: &Database, id: &str) -> Result<Option<(Binding, Option<String>)>> {
    let session =
        sessions::get_session_summary(db, id)?.context("NOT_FOUND: session unavailable")?;
    if id.starts_with("native-pi:")
        || id.starts_with("remote:")
        || !local_project(session.project_path.as_deref())
    {
        bail!("NOT_FOUND: session unavailable");
    }
    let Some(binding) = db
        .conn()
        .query_row(
            "SELECT plugin_id,expert_id,bound_version FROM session_experts WHERE session_id=?1",
            [id],
            |r| {
                Ok(Binding {
                    plugin_id: r.get(0)?,
                    expert_id: r.get(1)?,
                    bound_version: r.get(2)?,
                })
            },
        )
        .optional()?
    else {
        return Ok(None);
    };
    if session.personal_assistant {
        bail!("NOT_FOUND: session unavailable");
    }
    Ok(Some((binding, session.project_path)))
}

pub(crate) fn resolve(db: &Database, manager: &PluginManager, id: &str) -> Result<Resolution> {
    let Some((binding, project)) = session_binding(db, id)? else {
        return Ok(Resolution::Unbound);
    };
    Ok(match declaration(manager, project.as_deref(), &binding) {
        Ok((_, expert)) if expert.versions.contains_key(&binding.bound_version) => {
            Resolution::Exact {
                binding,
                latest_version: expert.latest,
            }
        }
        Ok((_, expert)) => Resolution::Upgraded {
            binding,
            latest_version: expert.latest,
        },
        Err(reason) => Resolution::Unavailable { binding, reason },
    })
}

pub(crate) fn for_turn(
    db: &Database,
    manager: &PluginManager,
    id: &str,
) -> Result<Option<TurnExpert>> {
    let Some((binding, project)) = session_binding(db, id)? else {
        return Ok(None);
    };
    let (root, expert) = declaration(manager, project.as_deref(), &binding)
        .map_err(|reason| anyhow::anyhow!("EXPERT_UNAVAILABLE: {reason}"))?;
    let mut admission = expert.admission(&root, &binding.bound_version)?;
    let checks_only = matches!(
        sessions::session_mode(db, id)?.as_deref(),
        Some("plan" | "goal")
    );
    if checks_only {
        admission.retain_checks_only();
    }
    let Admission {
        prompt,
        execution,
        roles,
    } = admission;
    let resources = if checks_only {
        None
    } else {
        resources::admit(
            manager,
            &root,
            &binding,
            &expert.versions[&binding.bound_version],
            roles,
        )?
    };
    Ok(Some(TurnExpert {
        binding,
        label: expert.label,
        prompt,
        execution,
        resources,
    }))
}

#[derive(PartialEq, Eq)]
pub(crate) struct ToolPolicy {
    pub wire_name: String,
    pub risk: &'static str,
    pub grant: String,
}

// A private grant is tied to the original declaration, not its (possibly
// truncated) display name. This namespace is not a callable tool name.
pub(crate) const GRANT_PREFIX: &str = "expert:";

// A session decision for one role must never authorize another. Keep the
// original main key; '=' cannot appear in a declared JS name or the MCP prefix.
fn approval_key(binding: &Binding, role: &str, name: &str, risk: &str) -> String {
    let scope = if role == "main" {
        String::new()
    } else {
        format!("role={role}:")
    };
    format!(
        "{GRANT_PREFIX}{}:{}:{}:{scope}{name}:{risk}",
        binding.plugin_id, binding.expert_id, binding.bound_version
    )
}

pub(crate) fn tool_policy(
    db: &Database,
    manager: &PluginManager,
    id: &str,
    binding: &Binding,
    name: &str,
    turn: &str,
    role: &str,
) -> Result<ToolPolicy> {
    ensure!(
        crate::plans::live_turn_belongs_to_session(db, id, turn)?,
        "PERMISSION_DENIED: active turn required"
    );
    if name.starts_with("mcp:") {
        return resources::mcp_policy(db, manager, id, binding, name, turn, role);
    }
    let expert = for_turn(db, manager, id)?
        .filter(|expert| &expert.binding == binding)
        .context("PERMISSION_DENIED: expert binding required")?;
    expert.require_role(role, roles::Resource::Tool(name))?;
    let execution = expert
        .execution
        .context("PERMISSION_DENIED: executable expert binding required")?;
    // Mirror sessionExpertTools in the runtime. Manifest IDs are ASCII.
    let mut used = std::collections::HashSet::new();
    for tool in execution.private_tools {
        let base = format!("expert_{}", tool.name.replace('-', "_"));
        let mut wire_name = base.clone();
        wire_name.truncate(64);
        let mut i = 1;
        while !used.insert(wire_name.clone()) {
            let suffix = format!("_{i}");
            wire_name.clone_from(&base);
            wire_name.truncate(64 - suffix.len());
            wire_name.push_str(&suffix);
            i += 1;
        }
        if tool.name == name {
            let risk = if tool.risk.as_deref() == Some("high") {
                "high"
            } else {
                "medium"
            };
            let grant = approval_key(binding, role, name, risk);
            return Ok(ToolPolicy {
                wire_name,
                risk,
                grant,
            });
        }
    }
    bail!("PERMISSION_DENIED: undeclared expert tool")
}

pub(crate) fn copy_for_fork(tx: &Transaction<'_>, source: &str, child: &str) -> Result<()> {
    if tx.execute(
        "INSERT INTO session_experts(session_id,plugin_id,expert_id,bound_version)
        SELECT ?2,plugin_id,expert_id,bound_version FROM session_experts WHERE session_id=?1",
        params![source, child],
    )? == 0
    {
        return Ok(());
    }
    tx.execute("INSERT INTO session_expert_kv(session_id,key,value_json) SELECT ?2,key,value_json FROM session_expert_kv WHERE session_id=?1",params![source,child])?;
    tx.execute("INSERT INTO session_expert_files(session_id,name,contents) SELECT ?2,name,contents FROM session_expert_files WHERE session_id=?1",params![source,child])?;
    Ok(())
}
