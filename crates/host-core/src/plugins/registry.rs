use super::manifest::{validate_plugin_id, StorageIdentity};
use super::permissions::{
    requires_explicit_grant, AGENT_MODEL_CONTEXT, NET_ANY_HOST, PROJECTS_READ,
    SESSION_ARTIFACTS_PREVIEW, SESSION_ARTIFACTS_READ, SESSION_AUTO_TITLE,
};
use super::*;
use std::collections::BTreeSet;

/// Directories holding the plugins this application build ships, if any.
///
/// Electron resolves the packaged location and passes it down, because only it
/// knows whether the app is running from `resources/` or a source checkout.
/// Each entry is either a directory of plugin folders or a single plugin
/// folder; multiple entries are joined with the platform path separator.
fn builtin_plugins_dirs() -> Vec<PathBuf> {
    let Ok(raw) = std::env::var("ASTERDESK_BUILTIN_PLUGINS_DIR") else {
        return Vec::new();
    };
    std::env::split_paths(raw.trim())
        .filter(|path| !path.as_os_str().is_empty() && path.is_dir())
        .collect()
}

/// Candidate plugin folders from every configured bundled-plugin path.
///
/// A path may name a directory of plugin folders or a single plugin folder.
/// Returns `None` when none of the paths can be read as a plugin directory or
/// plugin folder.
fn bundled_plugin_paths(dirs: &[PathBuf]) -> Option<Vec<PathBuf>> {
    let mut entries: Vec<PathBuf> = Vec::new();
    let mut readable = false;
    for dir in dirs {
        if dir.join("manifest.json").is_file() {
            entries.push(dir.clone());
            readable = true;
            continue;
        }
        match fs::read_dir(dir) {
            Ok(read) => {
                entries.extend(read.flatten().map(|entry| entry.path()));
                readable = true;
            }
            // A build without bundled plugins is valid, not an error.
            Err(_) => continue,
        }
    }
    if !readable {
        return None;
    }
    // A broken build with two new aliases must resolve the same way on
    // subsequent launches, independent of directory iteration order.
    entries.sort();
    Some(entries)
}

// Legacy hosts persisted unknown permission strings from unreviewed manifests.
// Keep separate consent markers in the registry only, off the public RPC row.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryRow<T> {
    #[serde(flatten)]
    plugin: T,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    net_any_host_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    agent_expert_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    agent_model_context_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    projects_read_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    session_auto_title_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    session_artifacts_read_approved: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    session_artifacts_preview_approved: bool,
}

pub struct PluginManager {
    pub(crate) data_dir: PathBuf,
    pub(crate) runtime: Vec<PluginSummary>,
    /// Ids this build ships from `resources/plugins` (ADR 0241).
    ///
    /// Recomputed from disk on every launch and never persisted: a plugin this
    /// build stops shipping must stop being protected immediately, whatever the
    /// row that survives it looks like.
    pub(crate) bundled_ids: BTreeSet<String>,
    /// Catalog channel pinned by app settings, and the URL for `custom`.
    pub(crate) market_channel: MarketChannel,
    pub(crate) market_custom_url: Option<String>,
    /// Cancel token of the install currently running, when one is.
    ///
    /// The renderer's cancel action flips it and the download loop reads it.
    /// Only one install runs at a time — the RPC that starts one holds the
    /// state lock — so a single slot is enough.
    pub(crate) install_cancel: Option<CancelToken>,
    /// Locale a row's display fields are resolved against.
    ///
    /// The desktop shell owns the app language — `settings.language`, or the
    /// OS locale while it is `auto` — and pushes it here. Until it does, rows
    /// read English, which is the source language of the plugin contract.
    pub(crate) locale: String,
}

impl PluginManager {
    /// Build a manager against a specific catalog channel.
    ///
    /// The channel is applied before the first catalog fetch so a non-default
    /// source configured in settings is honoured on the very first launch, not
    /// only after an explicit refresh.
    pub fn new(
        data_dir: &Path,
        market_channel: MarketChannel,
        market_custom_url: Option<String>,
    ) -> Self {
        let mut mgr = Self {
            data_dir: data_dir.to_path_buf(),
            runtime: Vec::new(),
            bundled_ids: BTreeSet::new(),
            market_channel,
            market_custom_url,
            install_cancel: None,
            locale: "en".into(),
        };
        let _ = mgr.ensure_dirs();
        let _ = mgr.ensure_default_catalog();
        let _ = mgr.reload_from_disk();
        let _ = mgr.sync_builtin_dirs(&builtin_plugins_dirs());
        mgr
    }

    /// Reconcile against a single bundled-plugin directory (or a single plugin
    /// folder). Kept for callers that pass one path directly.
    pub fn sync_builtin(&mut self, dir: Option<&Path>) -> Result<()> {
        let dirs: Vec<PathBuf> = dir.into_iter().map(Path::to_path_buf).collect();
        self.sync_builtin_dirs(&dirs)
    }

    /// Reconcile the registry with the plugins this application build ships.
    ///
    /// Bundled plugins are not installed by the user and cannot be uninstalled,
    /// but they are ordinary plugins in every other respect — the whole point of
    /// ADR 0104 is that first-party panel surfaces go through the same
    /// contribution channel third parties use. Their row is therefore rebuilt
    /// from the shipped manifest on every launch (so an app update refreshes the
    /// version and contributions), while the two pieces of state the *user*
    /// owns — whether it is enabled, and its activation scope — are carried
    /// across. A bundled plugin that disappears from a newer build leaves the
    /// registry with it.
    ///
    /// The user *may* update a bundled plugin from the marketplace (ADR 0241).
    /// Their copy is not state to discard: it stays registered for as long as
    /// this build does not ship something newer, so an update survives the next
    /// launch while a stale install cannot hold an app update back.
    ///
    /// Each entry in `dirs` may be a directory of plugin folders or a single
    /// plugin folder; entries are processed in sorted path order.
    pub fn sync_builtin_dirs(&mut self, dirs: &[PathBuf]) -> Result<()> {
        let mut shipped: Vec<PluginSummary> = Vec::new();
        let mut reserved = BTreeSet::new();
        if let Some(entries) = bundled_plugin_paths(dirs) {
            for path in entries {
                if !path.join("manifest.json").exists() {
                    continue;
                }
                let manifest = match Self::read_manifest(&path) {
                    Ok(manifest) => manifest,
                    // A malformed bundled plugin is a build defect. Skip it
                    // rather than refusing to start the whole host.
                    Err(_) => continue,
                };
                if shipped.iter().any(|plugin| plugin.id == manifest.id) {
                    tracing::warn!(plugin = %manifest.id, "skipping duplicate bundled plugin");
                    continue;
                }
                let previous = self.runtime.iter().find(|p| p.id == manifest.id);
                // Reconcile an identity already present in an older registry
                // without turning startup into an admission check or migration.
                if previous.is_none() {
                    if let Err(error) = validate_plugin_id(&manifest.id) {
                        tracing::warn!(plugin = %manifest.id, %error, "skipping bundled plugin");
                        continue;
                    }
                    let mut conflicts = self.plugin_identity_conflicts(&manifest.id).peekable();
                    if let Some(other) = conflicts.peek() {
                        tracing::warn!(plugin = %manifest.id, other = %other.id, "skipping bundled plugin with conflicting storage");
                        reserved.extend(
                            conflicts
                                .filter(|p| p.source == "builtin")
                                .map(|p| p.id.clone()),
                        );
                        continue;
                    }
                    let identity = StorageIdentity::of(&manifest.id);
                    if let Some(other) = shipped
                        .iter()
                        .find(|p| p.id != manifest.id && identity.conflicts_with(&p.id))
                    {
                        tracing::warn!(plugin = %manifest.id, other = %other.id, "skipping bundled plugin with conflicting storage");
                        continue;
                    }
                }
                let now = Utc::now().to_rfc3339();
                let enabled = previous
                    .map(|p| p.enabled)
                    .unwrap_or(manifest.enabled_by_default.unwrap_or(true));
                shipped.push(PluginSummary {
                    id: manifest.id.clone(),
                    name: manifest.name.clone(),
                    version: manifest.version.clone(),
                    enabled,
                    scope: previous.map(|p| p.scope.clone()).unwrap_or_default(),
                    source: "builtin".into(),
                    bundled: true,
                    status: if enabled {
                        "ready".into()
                    } else {
                        "disabled".into()
                    },
                    error_message: None,
                    // Shipping a declaration is not a user grant. Carry forward
                    // only permissions already granted to this bundled plugin.
                    permissions: manifest
                        .permissions
                        .iter()
                        .filter(|p| {
                            !requires_explicit_grant(p)
                                || previous.is_some_and(|old| {
                                    old.source == "builtin" && old.permissions.contains(p)
                                })
                        })
                        .cloned()
                        .collect(),
                    path: Some(path.to_string_lossy().to_string()),
                    capabilities: derive_capabilities(&manifest),
                    description: manifest.description.clone(),
                    author: manifest.author.clone(),
                    installed_at: previous
                        .and_then(|p| p.installed_at.clone())
                        .or(Some(now.clone())),
                    updated_at: Some(now),
                    marketplace: None,
                    auto_update: None,
                    update_available: None,
                    // A bundled plugin has no publisher to yank it; its
                    // lifecycle is the application's own release cycle.
                    yanked: None,
                    ui: manifest.ui.clone(),
                    fs: manifest.fs.clone(),
                    settings: derive_settings(&manifest),
                    context_strategies: Vec::new(),
                    i18n: manifest.i18n.clone(),
                });
            }
        }

        self.bundled_ids = shipped.iter().map(|p| p.id.clone()).collect();
        self.drop_missing_builtin(&shipped, &reserved);
        for summary in shipped {
            // An install the user made over a bundled plugin is theirs to keep:
            // it stays registered unless this build ships something newer.
            let user_copy = self
                .runtime
                .iter()
                .find(|p| p.id == summary.id && p.source != "builtin")
                .filter(|p| compare_plugin_versions(&p.version, &summary.version) != Ordering::Less)
                .cloned();
            self.runtime.retain(|p| p.id != summary.id);
            self.runtime.push(match user_copy {
                Some(existing) => PluginSummary {
                    bundled: true,
                    ..existing
                },
                None => summary,
            });
        }
        // What this build ships decides the flag, not what the row says: a
        // plugin dropped from a newer build stops being bundled on the same
        // launch that drops it.
        let bundled_ids = self.bundled_ids.clone();
        for plugin in &mut self.runtime {
            plugin.bundled = bundled_ids.contains(&plugin.id);
        }
        self.save()
    }

    /// Forget missing bundled rows, but keep storage reservations until an
    /// explicit uninstall even if no replacement is shipped in this build.
    fn drop_missing_builtin(&mut self, shipped: &[PluginSummary], reserved: &BTreeSet<String>) {
        self.runtime.retain_mut(|p| {
            if p.source != "builtin" || shipped.iter().any(|plugin| plugin.id == p.id) {
                return true;
            }
            if p.path.is_none() || reserved.contains(&p.id) {
                // The resource directory may now contain the replacement;
                // keep the identity and preferences, never load from it.
                p.path = None;
                return true;
            }
            false
        });
    }

    pub(crate) fn ensure_dirs(&self) -> Result<()> {
        for rel in [
            "plugins/installed",
            "plugins/disabled",
            "plugins/data",
            "plugins/logs",
            "plugins/cache/download",
            "plugins/cache/backup",
            "plugins/market",
        ] {
            fs::create_dir_all(self.data_dir.join(rel))?;
        }
        Ok(())
    }

    pub(crate) fn registry_path(&self) -> PathBuf {
        self.data_dir.join("plugins/registry.json")
    }

    pub(crate) fn catalog_path(&self) -> PathBuf {
        self.data_dir.join("plugins/market/catalog.json")
    }

    pub(crate) fn installed_dir(&self, id: &str) -> PathBuf {
        self.data_dir
            .join("plugins/installed")
            .join(sanitize_id(id))
    }

    pub(crate) fn data_dir_for(&self, id: &str) -> PathBuf {
        self.data_dir.join("plugins/data").join(sanitize_id(id))
    }

    /// Revalidate a registered package without following a replaced manifest.
    pub(crate) fn checked_manifest(root: &Path) -> Result<PluginManifest> {
        let manifest = super::manifest::read_package_manifest(root)?;
        Self::validate_manifest(&manifest, |entry| Ok(root.join(entry).is_file()))?;
        validate_contributions(root, &manifest)?;
        Ok(manifest)
    }

    pub fn list(&self) -> Vec<PluginSummary> {
        self.runtime
            .iter()
            .map(|plugin| plugin.localized(&self.locale))
            .collect()
    }

    /// Registry rows reserve storage even when disabled or written by older
    /// hosts. Exact ids are not aliases of themselves, so a valid reinstall
    /// keeps its existing directory, unless another raw id already shares it.
    pub(super) fn ensure_plugin_identity_available(&self, id: &str) -> Result<()> {
        validate_plugin_id(id)?;
        if let Some(other) = self.plugin_identity_conflicts(id).next() {
            bail!(
                "PLUGIN_INVALID: id {id} would share storage with registered plugin {}",
                other.id
            );
        }
        Ok(())
    }

    fn plugin_identity_conflicts<'a>(
        &'a self,
        id: &'a str,
    ) -> impl Iterator<Item = &'a PluginSummary> {
        let identity = StorageIdentity::of(id);
        self.runtime
            .iter()
            .filter(move |p| p.id != id && identity.conflicts_with(&p.id))
    }

    pub fn get(&self, id: &str) -> Option<PluginSummary> {
        self.runtime
            .iter()
            .find(|p| p.id == id)
            .map(|plugin| plugin.localized(&self.locale))
    }

    /// Follow the app language pushed down by the desktop shell.
    ///
    /// Stored rows keep the author's own strings; only reads are resolved, so
    /// switching language never rewrites the registry.
    pub fn set_locale(&mut self, locale: &str) {
        let next = locale.trim();
        // `auto` is a setting, not a locale: the desktop shell resolves it
        // before pushing. Storing it would only make every lookup read English.
        if next.is_empty() || next.eq_ignore_ascii_case("auto") {
            return;
        }
        if next != self.locale {
            self.locale = next.to_string();
        }
    }

    /// Locale a row's display text is resolved against.
    pub fn locale(&self) -> &str {
        &self.locale
    }

    pub fn reload_from_disk(&mut self) -> Result<()> {
        let path = self.registry_path();
        if !path.exists() {
            self.runtime.clear();
            return Ok(());
        }
        let raw = fs::read_to_string(path)?;
        let rows: Vec<RegistryRow<PluginSummary>> = serde_json::from_str(&raw).unwrap_or_default();
        self.runtime = rows
            .into_iter()
            .map(|mut row| {
                row.plugin.permissions.retain(|p| match p.as_str() {
                    NET_ANY_HOST => row.net_any_host_approved,
                    AGENT_EXPERT => row.agent_expert_approved,
                    AGENT_MODEL_CONTEXT => row.agent_model_context_approved,
                    PROJECTS_READ => row.projects_read_approved,
                    SESSION_AUTO_TITLE => row.session_auto_title_approved,
                    SESSION_ARTIFACTS_READ => row.session_artifacts_read_approved,
                    SESSION_ARTIFACTS_PREVIEW => row.session_artifacts_preview_approved,
                    _ => true,
                });
                row.plugin
            })
            .collect();
        for plugin in &mut self.runtime {
            let Some(plugin_path) = plugin.path.as_deref() else {
                continue;
            };
            let manifest_path = Path::new(plugin_path).join("manifest.json");
            let Ok(manifest_raw) = fs::read_to_string(manifest_path) else {
                continue;
            };
            let Ok(manifest) = serde_json::from_str::<PluginManifest>(&manifest_raw) else {
                continue;
            };
            plugin.settings = derive_settings(&manifest);
            plugin.i18n = manifest.i18n.clone();
        }
        Ok(())
    }

    pub(crate) fn save(&self) -> Result<()> {
        let path = self.registry_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let rows: Vec<_> = self
            .runtime
            .iter()
            .map(|plugin| RegistryRow {
                plugin,
                net_any_host_approved: plugin.permissions.iter().any(|p| p == NET_ANY_HOST),
                agent_expert_approved: plugin.permissions.iter().any(|p| p == AGENT_EXPERT),
                agent_model_context_approved: plugin
                    .permissions
                    .iter()
                    .any(|p| p == AGENT_MODEL_CONTEXT),
                projects_read_approved: plugin.permissions.iter().any(|p| p == PROJECTS_READ),
                session_auto_title_approved: plugin
                    .permissions
                    .iter()
                    .any(|p| p == SESSION_AUTO_TITLE),
                session_artifacts_read_approved: plugin
                    .permissions
                    .iter()
                    .any(|p| p == SESSION_ARTIFACTS_READ),
                session_artifacts_preview_approved: plugin
                    .permissions
                    .iter()
                    .any(|p| p == SESSION_ARTIFACTS_PREVIEW),
            })
            .collect();
        fs::write(path, serde_json::to_string_pretty(&rows)?)?;
        Ok(())
    }

    pub(crate) fn upsert_summary(&mut self, summary: PluginSummary) -> Result<PluginSummary> {
        self.runtime.retain(|p| p.id != summary.id);
        // The row is stored as the author wrote it and localized on the way
        // out, so every reader of this summary gets the same treatment as
        // `list()` and `get()`.
        let response = summary.localized(&self.locale);
        self.runtime.push(summary);
        self.save()?;
        Ok(response)
    }

    #[cfg(test)]
    pub fn load_dev(&mut self, plugin_path: &str) -> Result<PluginSummary> {
        self.load_dev_with_grants(plugin_path, None)
    }

    pub fn load_dev_with_grants(
        &mut self,
        plugin_path: &str,
        granted: Option<&[String]>,
    ) -> Result<PluginSummary> {
        let path = PathBuf::from(plugin_path);
        let manifest = Self::read_manifest(&path)?;
        self.ensure_plugin_identity_available(&manifest.id)?;
        for permission in &manifest.permissions {
            if requires_explicit_grant(permission)
                && !granted.is_some_and(|g| g.contains(permission))
            {
                bail!("PLUGIN_PERMISSION_DENIED: missing grant for {permission}");
            }
        }
        let now = Utc::now().to_rfc3339();
        let summary = PluginSummary {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            enabled: true,
            scope: self.get(&manifest.id).map(|p| p.scope).unwrap_or_default(),
            source: "dev".into(),
            bundled: false,
            status: "ready".into(),
            error_message: None,
            permissions: manifest.permissions.clone(),
            path: Some(path.to_string_lossy().to_string()),
            capabilities: derive_capabilities(&manifest),
            description: manifest.description.clone(),
            author: manifest.author.clone(),
            installed_at: Some(now.clone()),
            updated_at: Some(now),
            marketplace: None,
            auto_update: Some(false),
            update_available: None,
            yanked: None,
            ui: manifest.ui.clone(),
            fs: manifest.fs.clone(),
            settings: derive_settings(&manifest),
            context_strategies: Vec::new(),
            i18n: manifest.i18n.clone(),
        };
        self.upsert_summary(summary)
    }

    pub fn set_enabled(&mut self, id: &str, enabled: bool) -> Result<Option<PluginSummary>> {
        if let Some(plugin) = self.runtime.iter_mut().find(|p| p.id == id) {
            plugin.enabled = enabled;
            plugin.status = if enabled {
                "ready".into()
            } else {
                "disabled".into()
            };
            plugin.updated_at = Some(Utc::now().to_rfc3339());
            let out = plugin.localized(&self.locale);
            self.save()?;
            return Ok(Some(out));
        }
        Ok(None)
    }

    /// Move a plugin between "everywhere" and "these projects". Kept separate
    /// from `set_enabled` so switching a plugin off never discards its list.
    pub fn set_scope(&mut self, id: &str, scope: ActivationScope) -> Result<Option<PluginSummary>> {
        if let Some(plugin) = self.runtime.iter_mut().find(|p| p.id == id) {
            plugin.scope = scope.normalized();
            plugin.updated_at = Some(Utc::now().to_rfc3339());
            let out = plugin.localized(&self.locale);
            self.save()?;
            return Ok(Some(out));
        }
        Ok(None)
    }

    pub fn set_auto_update(&mut self, id: &str, enabled: bool) -> Result<Option<PluginSummary>> {
        if let Some(plugin) = self.runtime.iter_mut().find(|p| p.id == id) {
            plugin.auto_update = Some(enabled);
            plugin.updated_at = Some(Utc::now().to_rfc3339());
            let out = plugin.localized(&self.locale);
            self.save()?;
            return Ok(Some(out));
        }
        Ok(None)
    }

    pub fn uninstall(&mut self, id: &str) -> Result<bool> {
        let existing = self.get(id);
        // A bundled plugin is part of the application, so there is nothing to
        // remove and its files are not ours to delete. Disabling is the
        // supported way to turn one off (ADR 0104).
        //
        // The id decides this, not the row: a bundled plugin the user updated
        // from the marketplace stays uninstallable even though it now lives
        // under `plugins/installed` and carries a marketplace source (ADR 0241).
        if self.bundled_ids.contains(id) {
            bail!("PLUGIN_INVALID: a bundled plugin cannot be uninstalled; disable it instead");
        }
        let before = self.runtime.len();
        self.runtime.retain(|p| p.id != id);
        self.save()?;
        if let Some(plugin) = existing {
            if plugin.source != "dev" {
                let installed = self.installed_dir(id);
                if installed.exists() {
                    let _ = fs::remove_dir_all(installed);
                }
            }
            // Default policy: delete plugin private data on uninstall.
            let data = self.data_dir_for(id);
            if data.exists() {
                let _ = fs::remove_dir_all(data);
            }
            let log = self
                .data_dir
                .join("plugins/logs")
                .join(format!("{}.log", sanitize_id(id)));
            let _ = fs::remove_file(log);
        }
        Ok(self.runtime.len() < before)
    }

    pub fn grant_permissions(
        &mut self,
        id: &str,
        permissions: Vec<String>,
    ) -> Result<Option<PluginSummary>> {
        if let Some(plugin) = self.runtime.iter_mut().find(|p| p.id == id) {
            for perm in permissions {
                if !plugin.permissions.iter().any(|p| p == &perm) {
                    plugin.permissions.push(perm);
                }
            }
            plugin.updated_at = Some(Utc::now().to_rfc3339());
            let out = plugin.localized(&self.locale);
            self.save()?;
            return Ok(Some(out));
        }
        Ok(None)
    }

    pub fn revoke_permissions(
        &mut self,
        id: &str,
        permissions: Vec<String>,
    ) -> Result<Option<PluginSummary>> {
        if let Some(plugin) = self.runtime.iter_mut().find(|p| p.id == id) {
            plugin
                .permissions
                .retain(|p| !permissions.iter().any(|x| x == p));
            plugin.updated_at = Some(Utc::now().to_rfc3339());
            let out = plugin.localized(&self.locale);
            self.save()?;
            return Ok(Some(out));
        }
        Ok(None)
    }
}
