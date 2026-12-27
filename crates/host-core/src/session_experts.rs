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

mod state;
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
}

#[derive(Deserialize)]
struct Declaration {
    id: String,
    label: String,
    description: Option<String>,
    latest: String,
    versions: serde_json::Map<String, Value>,
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}

impl Declaration {
    fn prompt(&self, root: &Path, version: &str) -> Result<String> {
        let spec = self
            .versions
            .get(version)
            .and_then(Value::as_object)
            .context("EXPERT_VERSION_STALE: bound version removed")?;
        // Do not reinterpret a capability-bearing or future version as a prompt.
        ensure!(
            self.extra.keys().all(|key| key == "avatar")
                && spec
                    .keys()
                    .all(|key| matches!(key.as_str(), "prompt" | "promptFile")),
            "EXPERT_UNAVAILABLE: unsupported expert"
        );
        PluginManager::expert_prompt(
            root,
            spec.get("prompt").and_then(Value::as_str),
            spec.get("promptFile").and_then(Value::as_str),
        )
        .context("EXPERT_UNAVAILABLE: invalid prompt")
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
    let experts = serde_json::from_value(entries).map_err(|_| "invalid_manifest")?;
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
            if expert.prompt(&root, &expert.latest).is_ok() {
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
        current.prompt(&root, &binding.bound_version)?;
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
    let prompt = expert.prompt(&root, &binding.bound_version)?;
    Ok(Some(TurnExpert {
        binding,
        label: expert.label,
        prompt,
    }))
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
