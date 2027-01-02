//! Additional fail-closed policy, installed only for a native plugin worker.
use crate::workspace::{self, ToolRoot};
use std::{
    cell::RefCell,
    path::{Component, Path, PathBuf},
    time::{Instant, SystemTime},
};
use tokio::sync::watch;

#[derive(Clone)]
pub(crate) struct Policy {
    pub root: PathBuf,
    data: PathBuf,
    created: SystemTime,
    expires: Instant,
    cancel: watch::Receiver<bool>,
    authority: Option<std::sync::Arc<dyn Fn() -> Result<(), String> + Send + Sync>>,
}

fn protected_name(name: &str) -> bool {
    let name = name.trim_end_matches(['.', ' ']).to_ascii_lowercase();
    matches!(
        name.as_str(),
        ".git"
            | ".ssh"
            | ".aws"
            | ".gnupg"
            | ".kube"
            | ".docker"
            | ".asterdesk"
            | ".pi"
            | "appdata"
            | "library"
            | ".config"
            | ".local"
            | ".cache"
            | "windows"
            | "program files"
            | "program files (x86)"
            | "programdata"
            | "credentials"
            | "credentials.json"
            | "secrets.json"
            | "id_rsa"
            | "id_ed25519"
            | "id_dsa"
            | "id_ecdsa"
            | ".netrc"
            | ".npmrc"
            | ".pypirc"
            | ".git-credentials"
    ) || name.starts_with(".env")
        || [".pem", ".key", ".p12", ".pfx"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
        || name.contains(':')
}

fn check_components(path: &Path, data: &Path) -> Result<(), String> {
    if !path.is_absolute() || path.to_string_lossy().starts_with("\\\\") {
        return Err("Plugin paths must be absolute local paths".into());
    }
    #[cfg(unix)]
    if [
        "/etc", "/proc", "/sys", "/dev", "/usr", "/bin", "/sbin", "/var", "/private",
    ]
    .iter()
    .any(|root| path.starts_with(root))
    {
        return Err("Protected system path".into());
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        if let Component::Normal(name) = component {
            let name = name
                .to_str()
                .ok_or("Non-Unicode plugin paths are unsupported")?;
            if protected_name(name) {
                return Err("Protected plugin file path".into());
            }
        }
        current.push(component);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                #[cfg(windows)]
                let redirected = {
                    use std::os::windows::fs::MetadataExt;
                    metadata.file_attributes() & 0x400 != 0
                };
                #[cfg(not(windows))]
                let redirected = metadata.file_type().is_symlink();
                if redirected || metadata.file_type().is_symlink() {
                    return Err("Symlinks, junctions and reparse points are not allowed".into());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("Plugin path metadata unavailable".into()),
        }
    }
    if workspace::lexically_inside(data, &path.to_string_lossy()) {
        return Err("Application data is not available to plugin runs".into());
    }
    Ok(())
}

pub(crate) fn validate_root(path: &Path, data: &Path) -> Result<(), String> {
    check_components(path, data)?;
    let canonical =
        workspace::simple_canonicalize(path).map_err(|_| "Root must be an existing directory")?;
    check_components(&canonical, data)?;
    if !canonical.is_dir()
        || canonical.parent().is_none()
        || dirs::home_dir()
            .as_ref()
            .is_some_and(|home| canonical == *home)
        || [
            "/etc", "/proc", "/sys", "/dev", "/usr", "/bin", "/sbin", "/Users", "/home",
        ]
        .iter()
        .any(|root| canonical == Path::new(root))
    {
        return Err("Root must be an existing, non-protected project directory".into());
    }
    Ok(())
}

impl Policy {
    pub fn new(
        root: PathBuf,
        data: PathBuf,
        expires: Instant,
        cancel: watch::Receiver<bool>,
    ) -> Result<Self, String> {
        validate_root(&root, &data)?;
        let created = std::fs::metadata(&root)
            .and_then(|m| m.created())
            .map_err(|_| "Root identity unavailable")?;
        let data = workspace::simple_canonicalize(&data)
            .map_err(|_| "Application data root unavailable")?;
        Ok(Self {
            root,
            data,
            created,
            expires,
            cancel,
            authority: None,
        })
    }
    pub fn cancelled(&self) -> bool {
        *self.cancel.borrow() || Instant::now() >= self.expires
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.cancelled() {
            return Err("Plugin run ended or expired".into());
        }
        validate_root(&self.root, &self.data)?;
        if std::fs::metadata(&self.root).and_then(|m| m.created()).ok() != Some(self.created) {
            return Err("Captured root identity changed".into());
        }
        Ok(())
    }
    pub fn with_authority(
        mut self,
        check: impl Fn() -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        self.authority = Some(std::sync::Arc::new(check));
        self
    }
    pub fn check(&self, path: &Path) -> Result<(), String> {
        // Only worker copies have this callback; lease validation itself stays non-recursive.
        if let Some(authority) = &self.authority {
            authority()?;
        }
        self.validate()?;
        check_components(path, &self.data)?;
        workspace::resolve_in_workspace(&self.root, &path.to_string_lossy())?;
        Ok(())
    }
}

thread_local! { static ACTIVE: RefCell<Option<Policy>> = const { RefCell::new(None) }; }

// A worker-local guard cannot cross an await or leak into a reused pool thread.
pub(crate) struct Guard(Option<Policy>, std::marker::PhantomData<std::rc::Rc<()>>);
pub(crate) fn install(policy: Option<Policy>) -> Guard {
    Guard(
        ACTIVE.with(|active| active.replace(policy)),
        std::marker::PhantomData,
    )
}
impl Drop for Guard {
    fn drop(&mut self) {
        ACTIVE.with(|active| active.replace(self.0.take()));
    }
}
pub(crate) fn current() -> Option<Policy> {
    ACTIVE.with(|active| active.borrow().clone())
}

pub(crate) fn resolve_tool_path_with_external(
    workspace_root: &Path,
    scratch: Option<&Path>,
    input: &str,
    allow_external: bool,
) -> Result<(PathBuf, ToolRoot), String> {
    if let Some(policy) = current() {
        let raw = if Path::new(input).is_absolute() {
            PathBuf::from(input)
        } else {
            workspace_root.join(input)
        };
        policy.check(&raw)?;
        let result =
            workspace::resolve_tool_path_with_external(workspace_root, None, input, false)?;
        policy.check(&result.0)?;
        Ok(result)
    } else {
        workspace::resolve_tool_path_with_external(workspace_root, scratch, input, allow_external)
    }
}

pub(crate) fn check(path: &Path) -> Result<(), (String, String)> {
    if let Some(policy) = current() {
        policy
            .check(path)
            .map_err(|message| ("PLUGIN_AGENT_DENIED".into(), message))?;
    }
    Ok(())
}
