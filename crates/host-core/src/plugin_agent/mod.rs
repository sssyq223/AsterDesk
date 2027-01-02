//! Disposable file-execution capabilities for independent plugin runs.
use crate::{
    state::AppState,
    tools::{self, HashlineStore},
    workspace,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::watch;

pub(crate) mod files;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Begin {
    pub plugin_id: String,
    pub run_id: String,
    pub root: Option<String>,
    pub paths: Option<Vec<String>>,
    pub read_only: bool,
    #[serde(default)]
    pub tools: Vec<String>,
    pub timeout_ms: u64,
}

pub(crate) struct Lease {
    pub id: String,
    pub plugin: String,
    pub owner_stamp: (Option<String>, Option<String>, String),
    pub run: String,
    pub workspace: Option<PathBuf>,
    pub policy: Option<files::Policy>,
    pub tools: Vec<String>,
    pub expires: Instant,
    pub cancel: watch::Sender<bool>,
    pub hashline: HashlineStore,
    pub busy: Arc<tokio::sync::Mutex<()>>,
    calls: Mutex<HashSet<String>>,
}

impl Lease {
    pub fn active(&self) -> bool {
        !*self.cancel.borrow() && Instant::now() < self.expires
    }
    pub fn stop(&self) {
        self.cancel.send_replace(true);
    }
    pub fn admit_call(&self, id: &str, name: &str) -> Result<(), String> {
        if !self.active() || !self.tools.iter().any(|tool| tool == name) {
            return Err("Tool is not authorized by this lease".into());
        }
        let mut calls = self
            .calls
            .lock()
            .map_err(|_| "Run call state unavailable")?;
        if id.is_empty() || id.len() > 512 || calls.len() >= 1024 || !calls.insert(id.into()) {
            return Err("Invalid, duplicate or excessive toolCallId".into());
        }
        Ok(())
    }
    pub fn definitions(&self) -> Value {
        Value::Array(
            tools::builtin_tool_defs()
                .as_array()
                .into_iter()
                .flatten()
                .filter(|def| {
                    def["name"]
                        .as_str()
                        .is_some_and(|name| self.tools.iter().any(|tool| tool == name))
                })
                .cloned()
                .collect(),
        )
    }
}

#[derive(Default)]
pub(crate) struct Leases(HashMap<String, Arc<Lease>>);
impl Leases {
    pub fn get(&self, id: &str) -> Option<Arc<Lease>> {
        self.0.get(id).cloned()
    }
    pub fn end(&mut self, id: &str) {
        if let Some(lease) = self.0.remove(id) {
            lease.stop();
        }
    }
    pub fn clear(&mut self) {
        for lease in self.0.values() {
            lease.stop();
        }
        self.0.clear();
    }
    pub fn insert(&mut self, lease: Arc<Lease>) -> Result<(), String> {
        self.0.retain(|_, entry| {
            if entry.active() {
                true
            } else {
                entry.stop();
                false
            }
        });
        if self.0.len() >= 32
            || self
                .0
                .values()
                .filter(|entry| entry.plugin == lease.plugin)
                .count()
                >= 4
        {
            return Err("Plugin run lease capacity exceeded".into());
        }
        if self
            .0
            .values()
            .any(|entry| entry.plugin == lease.plugin && entry.run == lease.run)
        {
            return Err("Plugin runId is already active".into());
        }
        self.0.insert(lease.id.clone(), lease);
        Ok(())
    }
}
impl Drop for Leases {
    fn drop(&mut self) {
        self.clear();
    }
}

fn same_root(left: &Path, right: &Path) -> bool {
    let Ok(left) = workspace::simple_canonicalize(left) else {
        return false;
    };
    workspace::lexically_inside(&left, &right.to_string_lossy())
        && workspace::lexically_inside(right, &left.to_string_lossy())
}

fn root(state: &AppState, input: &str) -> Result<PathBuf, String> {
    let path = Path::new(input);
    files::validate_root(path, &state.data_dir)?;
    let canonical = workspace::simple_canonicalize(path).map_err(|_| "Workspace is unavailable")?;
    let current = state
        .workspace
        .path
        .as_deref()
        .ok_or("No current workspace")?;
    if !same_root(Path::new(current), &canonical) {
        return Err("Captured root does not match the current workspace".into());
    }
    let registered = state
        .db
        .list_projects()
        .map_err(|_| "Project authorization unavailable")?
        .iter()
        .any(|project| same_root(Path::new(&project.path), &canonical));
    if !registered {
        return Err("Workspace is not an authorized project".into());
    }
    Ok(canonical)
}

pub(crate) fn authorize(state: &AppState, lease: &Lease) -> Result<(), String> {
    if state.shutting_down || !lease.active() {
        return Err("Plugin run lease ended or expired".into());
    }
    let plugin = state
        .plugins
        .get(&lease.plugin)
        .ok_or("Plugin is not installed")?;
    if (
        plugin.updated_at.clone(),
        plugin.path.clone(),
        plugin.version.clone(),
    ) != lease.owner_stamp
    {
        return Err("Plugin installation or grants changed".into());
    }
    if !plugin.enabled
        || plugin.status != "ready"
        || !plugin.scope.matches(state.workspace.path.as_deref())
    {
        return Err("Plugin is disabled or inactive".into());
    }
    let path = plugin
        .path
        .as_deref()
        .ok_or("Plugin package is unavailable")?;
    let manifest = crate::plugins::PluginManager::checked_manifest(Path::new(path))
        .map_err(|_| "Plugin package is unavailable")?;
    if manifest.id != lease.plugin {
        return Err("Plugin identity changed".into());
    }
    let has = |permission: &str| {
        plugin.permissions.iter().any(|p| p == permission)
            && manifest.permissions.iter().any(|p| p == permission)
    };
    if !has("agent.run")
        || (!lease.tools.is_empty() && !has("agent.run.project"))
        || (lease
            .tools
            .iter()
            .any(|t| matches!(t.as_str(), "Write" | "Edit"))
            && !has("agent.run.project.write"))
    {
        return Err("Plugin run permission denied".into());
    }
    if let Some(workspace) = &lease.workspace {
        if root(state, &workspace.to_string_lossy())? != *workspace {
            return Err("Captured workspace changed".into());
        }
    }
    if let Some(policy) = &lease.policy {
        policy.validate()?;
    }
    Ok(())
}

pub(crate) fn begin(state: &mut AppState, input: Begin) -> Result<Arc<Lease>, String> {
    if input.plugin_id.is_empty()
        || input.plugin_id.len() > 256
        || input.run_id.is_empty()
        || input.run_id.len() > 512
        || !(1..=300_000).contains(&input.timeout_ms)
    {
        return Err("Invalid plugin/run identity or timeoutMs (1..300000)".into());
    }
    if input.tools.len() > 5
        || input.tools.iter().any(|tool| !tools::is_native_file(tool))
        || input.tools.iter().collect::<HashSet<_>>().len() != input.tools.len()
    {
        return Err("Only Read, Glob, Grep, Write and Edit are supported".into());
    }
    if input.read_only
        && input
            .tools
            .iter()
            .any(|tool| matches!(tool.as_str(), "Write" | "Edit"))
    {
        return Err("readOnly runs cannot request Write or Edit".into());
    }
    if !input.tools.is_empty() && input.root.is_none() {
        return Err("File tools require a captured workspace root".into());
    }
    let workspace = input
        .root
        .as_deref()
        .map(|path| root(state, path))
        .transpose()?;
    let restricted = match &input.paths {
        Some(paths) if paths.len() != 1 || paths[0].trim().is_empty() => {
            return Err("paths must contain exactly one existing directory".into())
        }
        Some(paths) => {
            let workspace = workspace
                .as_ref()
                .ok_or("paths require a captured workspace root")?;
            let raw = if Path::new(&paths[0]).is_absolute() {
                PathBuf::from(&paths[0])
            } else {
                workspace.join(&paths[0])
            };
            files::validate_root(&raw, &state.data_dir)?;
            Some(workspace::resolve_in_workspace(workspace, &paths[0])?)
        }
        None => workspace.clone(),
    };
    let expires = Instant::now() + Duration::from_millis(input.timeout_ms);
    let plugin = state
        .plugins
        .get(&input.plugin_id)
        .ok_or("Plugin is not installed")?;
    let (cancel, receiver) = watch::channel(false);
    let policy = restricted
        .map(|path| files::Policy::new(path, state.data_dir.clone(), expires, receiver))
        .transpose()?;
    let lease = Arc::new(Lease {
        owner_stamp: (plugin.updated_at, plugin.path, plugin.version),
        id: uuid::Uuid::new_v4().to_string(),
        plugin: input.plugin_id,
        run: input.run_id,
        workspace,
        policy,
        tools: input.tools,
        expires,
        cancel,
        hashline: HashlineStore::new(),
        busy: Arc::new(tokio::sync::Mutex::new(())),
        calls: Mutex::new(HashSet::new()),
    });
    authorize(state, &lease)?;
    state.plugin_agent.insert(lease.clone())?;
    Ok(lease)
}
