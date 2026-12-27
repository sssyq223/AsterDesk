use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    pub main: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Display strings per locale — `{ "en": { name, description, safetyNotes },
    /// "zh-CN": { … } }` — resolved against the application locale whenever a
    /// row is read. The flat `name`/`description` above stay the author's own
    /// language and are the last-resort fallback.
    #[serde(default)]
    pub i18n: Option<PluginI18nMap>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub contributes: Option<Value>,
    #[serde(default)]
    pub ui: Option<PluginUiMeta>,
    #[serde(default)]
    pub fs: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub net: Option<Value>,
    /// First-registration default for bundled plugins. Marketplace/dev
    /// installs still enable after the user grants permissions.
    #[serde(default, rename = "enabledByDefault")]
    pub enabled_by_default: Option<bool>,
}

pub(super) fn parse_manifest(raw: &[u8]) -> Result<PluginManifest> {
    serde_json::from_slice(raw).map_err(|e| anyhow!("PLUGIN_INVALID: {e}"))
}

/// Inspect an untrusted directory package before staging it. Do not use the
/// permissive historical registry reader for this preflight.
pub(super) fn read_package_manifest(path: &Path) -> Result<PluginManifest> {
    let path = path.join("manifest.json");
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            bail!("PLUGIN_INVALID: manifest.json missing")
        }
        Err(error) => {
            return Err(error).with_context(|| format!("inspect manifest {}", path.display()))
        }
    };
    check_package_manifest(&meta)?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A concurrent replacement might otherwise open a symlink or block
        // in open() before the opened handle's type can be checked.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options
        .open(&path)
        .with_context(|| format!("open manifest {}", path.display()))?;
    check_package_manifest(&file.metadata()?)?;
    let mut raw = Vec::new();
    file.take(MAX_PACKAGE_BYTES + 1)
        .read_to_end(&mut raw)
        .with_context(|| format!("read manifest {}", path.display()))?;
    if raw.len() as u64 > MAX_PACKAGE_BYTES {
        bail!("PLUGIN_INVALID: manifest.json exceeds 50MB limit");
    }
    parse_manifest(&raw)
}

fn check_package_manifest(meta: &fs::Metadata) -> Result<()> {
    if !meta.file_type().is_file() {
        bail!("PLUGIN_INVALID: manifest.json must be a regular file, not a symlink");
    }
    if meta.len() > MAX_PACKAGE_BYTES {
        bail!("PLUGIN_INVALID: manifest.json exceeds 50MB limit");
    }
    Ok(())
}
pub(super) fn read_manifest_file(path: &Path) -> Result<PluginManifest> {
    let manifest_path = path.join("manifest.json");
    if !manifest_path.exists() {
        bail!("PLUGIN_INVALID: manifest.json missing");
    }
    let raw = fs::read(&manifest_path)
        .with_context(|| format!("read manifest {}", manifest_path.display()))?;
    parse_manifest(&raw)
}

/// Admission only: reading a registered plugin's manifest must still work for
/// ids written by older hosts. This gate never rewrites an id or a path.
pub(super) fn validate_plugin_id(id: &str) -> Result<()> {
    let Some((stem, _)) = id.split_once('.') else {
        bail!("PLUGIN_INVALID: id must contain at least two dot-separated segments");
    };
    if !id.split('.').all(|segment| {
        !segment.is_empty()
            && segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    }) {
        bail!("PLUGIN_INVALID: id segments must be nonempty and use only ASCII letters, digits, '-' or '_'");
    }
    let stem = stem.to_ascii_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || matches!(
            stem.as_bytes(),
            [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
        );
    if reserved {
        bail!("PLUGIN_INVALID: id must not start with a Windows device name");
    }
    Ok(())
}

pub(super) struct StorageIdentity {
    directory: String,
    partition: String,
}

impl StorageIdentity {
    pub(super) fn of(id: &str) -> Self {
        Self {
            // Historical paths use sanitize_id; Windows ignores case and
            // trailing dots even when those dots were saved in a registry row.
            directory: sanitize_id(id).trim_end_matches('.').to_ascii_lowercase(),
            // Match pluginSessionPartition in Electron. Its JavaScript regex
            // preserves case and ._- and replaces each invalid UTF-16 unit.
            partition: id
                .encode_utf16()
                .map(|unit| match u8::try_from(unit) {
                    Ok(b) if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-') => {
                        char::from(b)
                    }
                    _ => '_',
                })
                .collect(),
        }
    }

    pub(super) fn conflicts_with(&self, id: &str) -> bool {
        let other = Self::of(id);
        self.directory == other.directory || self.partition == other.partition
    }
}

impl PluginManager {
    pub(crate) fn read_manifest(path: &Path) -> Result<PluginManifest> {
        let manifest = read_manifest_file(path)?;
        Self::validate_manifest(&manifest, |entry| Ok(path.join(entry).exists()))?;
        validate_contributions(path, &manifest)?;
        Ok(manifest)
    }

    pub(super) fn validate_manifest(
        manifest: &PluginManifest,
        exists: impl Fn(&str) -> Result<bool>,
    ) -> Result<()> {
        if manifest.id.trim().is_empty() || manifest.main.trim().is_empty() {
            bail!("PLUGIN_INVALID: id/main required");
        }
        if manifest.name.trim().is_empty() || manifest.version.trim().is_empty() {
            bail!("PLUGIN_INVALID: name/version required");
        }
        if !exists(&manifest.main)? {
            bail!("PLUGIN_LOAD_FAILED: main entry missing");
        }
        if let Some(ui) = &manifest.ui {
            if let Some(panel) = &ui.panel {
                if !exists(panel)? {
                    bail!("PLUGIN_INVALID: ui.panel missing");
                }
            }
        }
        if let Some(id) = manifest
            .ui
            .as_ref()
            .and_then(|ui| ui.settings_view.as_ref())
        {
            let views = manifest
                .contributes
                .as_ref()
                .and_then(|value| value.get("views"))
                .and_then(Value::as_array);
            if !views.is_some_and(|views| {
                views
                    .iter()
                    .any(|view| view.get("id").and_then(Value::as_str) == Some(id.as_str()))
            }) {
                bail!("PLUGIN_INVALID: ui.settingsView must reference a contributed view");
            }
            if !manifest
                .permissions
                .iter()
                .any(|permission| permission == "ui.view")
            {
                bail!("PLUGIN_INVALID: ui.settingsView requires ui.view");
            }
        }
        Ok(())
    }
}
