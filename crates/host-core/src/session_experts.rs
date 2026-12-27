//! A host-only binding. Selection is committed with creation, never patched
//! onto history. Resolving an upgrade is a read, not permission to execute it.
use crate::{
    db::Database,
    plugins::{PluginManager, AGENT_EXPERT},
    sessions::{self, SessionCreateOptions, SessionSummary},
};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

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

struct Declaration {
    latest: String,
    retains_bound: bool,
}

fn declaration(
    manager: &PluginManager,
    project: Option<&str>,
    binding: &Binding,
) -> Result<Declaration, &'static str> {
    let plugin = manager
        .get(&binding.plugin_id)
        .ok_or("plugin_uninstalled")?;
    if !plugin.enabled || plugin.status != "ready" || !plugin.scope.matches(project) {
        return Err("plugin_disabled");
    }
    if !plugin.permissions.iter().any(|p| p == AGENT_EXPERT) {
        return Err("permission_revoked");
    }
    let root = Path::new(plugin.path.as_deref().ok_or("plugin_uninstalled")?);
    let manifest = PluginManager::checked_manifest(root).map_err(|_| "invalid_manifest")?;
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
    let expert = manifest
        .contributes
        .as_ref()
        .and_then(|m| m.get("experts"))
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find(|item| item["id"].as_str() == Some(binding.expert_id.as_str()))
        })
        .ok_or("expert_removed")?;
    let latest = expert["latest"].as_str().ok_or("invalid_manifest")?;
    let versions = expert["versions"]
        .as_object()
        .filter(|v| v.contains_key(latest))
        .ok_or("invalid_manifest")?;
    Ok(Declaration {
        latest: latest.into(),
        retains_bound: versions.contains_key(&binding.bound_version),
    })
}

fn local_project(path: Option<&str>) -> bool {
    !path.is_some_and(|p| {
        p.starts_with("remote-project:") || p.replace('\\', "/").split('/').any(|part| part == "..")
    })
}

pub(crate) fn create(
    db: &Database,
    manager: &PluginManager,
    options: SessionCreateOptions,
    default_title: bool,
    binding: Binding,
) -> Result<SessionSummary> {
    ensure!(
        local_project(options.project_path.as_deref()),
        "INVALID_PARAMS: local project required"
    );
    let tx = db.conn().unchecked_transaction()?;
    let session = sessions::create_session_with_title_source(db, options, default_title)?;
    let current = declaration(manager, session.project_path.as_deref(), &binding)
        .map_err(|reason| anyhow::anyhow!("EXPERT_UNAVAILABLE: {reason}"))?;
    ensure!(
        current.latest == binding.bound_version,
        "EXPERT_VERSION_STALE: select the latest version"
    );
    tx.execute("INSERT INTO session_experts(session_id,plugin_id,expert_id,bound_version) VALUES (?1,?2,?3,?4)",params![session.id,binding.plugin_id,binding.expert_id,binding.bound_version])?;
    tx.commit()?;
    Ok(session)
}

pub(crate) fn resolve(db: &Database, manager: &PluginManager, id: &str) -> Result<Resolution> {
    let session =
        sessions::get_session_summary(db, id)?.context("NOT_FOUND: session unavailable")?;
    if session.personal_assistant
        || id.starts_with("native-pi:")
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
        return Ok(Resolution::Unbound);
    };
    Ok(
        match declaration(manager, session.project_path.as_deref(), &binding) {
            Ok(Declaration {
                latest,
                retains_bound: true,
            }) => Resolution::Exact {
                binding,
                latest_version: latest,
            },
            Ok(Declaration { latest, .. }) => Resolution::Upgraded {
                binding,
                latest_version: latest,
            },
            Err(reason) => Resolution::Unavailable { binding, reason },
        },
    )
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
