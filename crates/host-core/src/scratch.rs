//! Per-session scratch paths and startup eligibility (D114 / UP-09).
//! Recursive removal belongs to the owned cleanup worker, never an RPC lock.

mod anchored;
mod cleanup;
#[cfg(test)]
mod race_tests;
#[cfg(test)]
mod tests;
pub(crate) use cleanup::Cleanup;

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

pub(crate) fn safe_session_id(id: &str) -> bool {
    let upper = id.to_ascii_uppercase();
    !id.is_empty()
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        && !matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
}

pub fn base_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("scratch")
}

pub fn session_dir(data_dir: &Path, session_id: &str) -> Option<PathBuf> {
    safe_session_id(session_id).then(|| base_dir(data_dir).join(session_id))
}

/// Lazily create only the scratch parent and session child. Reuse the owned
/// directory boundary: reject links/reparse points and create Unix dirs as 0700.
pub fn ensure_directory(path: &Path) -> io::Result<bool> {
    let Some(parent) = path.parent() else {
        return Ok(false);
    };
    let mut pinned = Vec::new();
    for directory in [parent, path] {
        match fs::symlink_metadata(directory) {
            Ok(metadata) if is_link(&metadata) || !metadata.is_dir() => return Ok(false),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        match anchored::Directory::create(directory) {
            Ok(handle) => pinned.push(handle),
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::InvalidInput | io::ErrorKind::NotADirectory
                ) =>
            {
                return Ok(false);
            }
            #[cfg(unix)]
            Err(error) if error.raw_os_error() == Some(libc::ELOOP) => return Ok(false),
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

fn unsafe_path() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "unsafe scratch cleanup path")
}

/// Check every component, including the configured data directory's ancestors.
/// Cleanup roots must be real directories, not symlinks, junctions or files.
fn check_directory(path: &Path) -> io::Result<()> {
    for component in path.ancestors() {
        if component.as_os_str().is_empty() {
            continue;
        }
        let metadata = fs::symlink_metadata(component)?;
        if is_link(&metadata) || !metadata.is_dir() {
            return Err(unsafe_path());
        }
    }
    Ok(())
}

fn check_entry(path: &Path) -> io::Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path)?;
    if is_link(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
        return Err(unsafe_path());
    }
    Ok(metadata)
}

fn warn(operation: &'static str, error: &io::Error) {
    // Error Display can contain user-controlled paths. Log only classifications.
    tracing::warn!(operation, kind = ?error.kind(), os_code = ?error.raw_os_error(), "scratch cleanup deferred");
}

/// Called only during startup, before RPC admission. Eligibility and rename are
/// adjacent: a worker never acts on a stale live-session/mtime snapshot. Only
/// metadata/list/rename work runs here; recursive deletion runs on the worker.
pub fn sweep(cleanup: &Cleanup, live_session_ids: &HashSet<String>) {
    if let Err(error) = sweep_inner(cleanup, live_session_ids, SystemTime::now()) {
        if error.kind() != io::ErrorKind::NotFound {
            warn("sweep", &error);
        }
    }
}

fn sweep_inner(cleanup: &Cleanup, live: &HashSet<String>, now: SystemTime) -> io::Result<()> {
    let base = base_dir(&cleanup.data_dir);
    check_directory(&base)?;
    for entry in fs::read_dir(&base)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| safe_session_id(name)) else {
            continue;
        };
        let Ok(metadata) = check_entry(&entry.path()) else {
            continue;
        };
        // Preserve contracts even for an orphan. Any .pi entry (including a
        // link or unreadable entry) conservatively prevents automatic cleanup.
        if metadata.is_dir() {
            match fs::symlink_metadata(entry.path().join(".pi")) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                _ => continue,
            }
        }
        let stale = metadata
            .modified()
            .ok()
            .and_then(|mtime| now.duration_since(mtime).ok())
            .is_some_and(|age| age > MAX_AGE);
        if !live.contains(name) || stale {
            cleanup.remove_session_dir(name);
        }
    }
    Ok(())
}
