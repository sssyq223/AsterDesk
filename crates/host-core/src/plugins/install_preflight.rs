//! Archive admission and extraction share the same validated, borrowed entries.

use super::manifest::parse_manifest;
use super::*;

pub(super) fn archive_paths_ignore_case(staging_parent: &Path) -> bool {
    // New staging directories inherit the lookup mode of their nearest
    // existing parent. Do not create a probe entry before admission.
    for dir in staging_parent.ancestors().filter(|dir| dir.is_dir()) {
        #[cfg(windows)]
        if let Some(ignore_case) = windows_directory_ignores_case(dir) {
            return ignore_case;
        }
        // If the filesystem offers no native query, use existing names only.
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        let names: std::collections::HashSet<_> =
            entries.flatten().map(|entry| entry.file_name()).collect();
        for name in &names {
            let Some(name) = name.to_str() else { continue };
            let mut alternate = name.to_ascii_uppercase();
            if alternate == name {
                alternate.make_ascii_lowercase();
            }
            if alternate != name && !names.contains(std::ffi::OsStr::new(&alternate)) {
                return fs::symlink_metadata(dir.join(alternate)).is_ok();
            }
        }
    }
    false
}

#[cfg(windows)]
fn windows_directory_ignores_case(dir: &Path) -> Option<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};

    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_CASE_SENSITIVE_INFO: i32 = 23;
    const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 1;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandleEx(
            file: std::os::windows::io::RawHandle,
            info_class: i32,
            info: *mut u32,
            size: u32,
        ) -> i32;
    }

    let directory = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
        .ok()?;
    let mut flags = 0;
    // SAFETY: The live directory handle is valid and FILE_CASE_SENSITIVE_INFO
    // is a single ULONG. The call writes at most the size of `flags`.
    let queried = unsafe {
        GetFileInformationByHandleEx(
            directory.as_raw_handle(),
            FILE_CASE_SENSITIVE_INFO,
            &mut flags,
            4,
        )
    };
    (queried != 0).then_some(flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR == 0)
}

pub(super) struct ZipEntry<'a> {
    path: PathBuf,
    is_dir: bool,
    data: &'a [u8],
}

pub(super) fn zip_entries(bytes: &[u8]) -> Result<Vec<ZipEntry<'_>>> {
    if bytes.len() < 22 {
        bail!("PLUGIN_INVALID: zip too small");
    }
    let mut entries = Vec::new();
    let mut total_bytes = 0u64;
    let mut offset = 0usize;
    while offset + 30 <= bytes.len() {
        let sig = read_u32(bytes, offset)?;
        if sig == 0x02014b50 || sig == 0x06054b50 {
            break;
        }
        if sig != 0x04034b50 {
            bail!("PLUGIN_INVALID: bad zip local header");
        }
        let method = read_u16(bytes, offset + 8)?;
        let comp_size = read_u32(bytes, offset + 18)? as usize;
        let uncomp_size = read_u32(bytes, offset + 22)? as u64;
        let name_len = read_u16(bytes, offset + 26)? as usize;
        let extra_len = read_u16(bytes, offset + 28)? as usize;
        let name_start = offset + 30;
        let name_end = name_start + name_len;
        if name_end + extra_len + comp_size > bytes.len() {
            bail!("PLUGIN_INVALID: zip entry truncated");
        }
        let name = std::str::from_utf8(&bytes[name_start..name_end])
            .map_err(|_| anyhow!("PLUGIN_INVALID: zip name not utf8"))?;
        if method != 0 {
            bail!("PLUGIN_INVALID: only store-compressed piplug supported");
        }
        let data_start = name_end + extra_len;
        let data_end = data_start + comp_size;
        let data = &bytes[data_start..data_end];
        total_bytes += uncomp_size;
        if total_bytes > MAX_PACKAGE_BYTES {
            bail!("PLUGIN_INVALID: package exceeds 50MB limit");
        }
        if entries.len() >= MAX_PACKAGE_FILES {
            bail!("PLUGIN_INVALID: too many files in package");
        }
        entries.push(ZipEntry {
            path: safe_join(Path::new(""), name)?,
            is_dir: name.ends_with('/'),
            data,
        });
        offset = data_end;
    }
    Ok(entries)
}

pub(super) fn zip_manifest(
    entries: &[ZipEntry<'_>],
    ignore_case: bool,
) -> Result<(PathBuf, PluginManifest)> {
    let mut wrapped = None;
    let mut ambiguous = false;
    // Later entries replace earlier files during extraction. A root manifest
    // wins over a wrapper, just as it did when discovering the root on disk.
    for entry in entries.iter().rev().filter(|entry| !entry.is_dir) {
        let Some(name) = entry.path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let is_manifest =
            name == "manifest.json" || (ignore_case && name.eq_ignore_ascii_case("manifest.json"));
        if !is_manifest {
            continue;
        }
        let Some(parent) = entry.path.parent() else {
            continue;
        };
        match parent.components().count() {
            0 => return Ok((parent.into(), parse_manifest(entry.data)?)),
            1 => match wrapped {
                None => wrapped = Some((parent, entry.data)),
                Some((root, _)) if root != parent => {
                    if !ignore_case || !root.as_os_str().eq_ignore_ascii_case(parent.as_os_str()) {
                        ambiguous = true;
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
    if ambiguous {
        bail!("PLUGIN_INVALID: multiple plugin roots in package");
    }
    let (root, raw) =
        wrapped.ok_or_else(|| anyhow!("PLUGIN_INVALID: manifest.json missing in package"))?;
    Ok((root.into(), parse_manifest(raw)?))
}

/// Review a package without extracting it or probing relative entries on disk.
pub(super) fn validate_zip_manifest(
    entries: &[ZipEntry<'_>],
    root: &Path,
    manifest: &PluginManifest,
    ignore_case: bool,
) -> Result<()> {
    let key = |path: &Path| {
        let mut path = path.to_path_buf();
        if ignore_case {
            path.as_mut_os_str().make_ascii_lowercase();
        }
        path
    };
    let files: std::collections::HashSet<_> = entries
        .iter()
        .filter(|entry| !entry.is_dir)
        .map(|entry| key(&entry.path))
        .collect();
    let exists = |path: &Path| files.contains(&key(path));
    PluginManager::validate_manifest(manifest, |entry| Ok(exists(&safe_join(root, entry)?)))?;
    super::validation::validate_contributions_with(root, manifest, exists)
}

pub(super) fn extract_zip_entries(entries: &[ZipEntry<'_>], dest: &Path) -> Result<()> {
    fs::create_dir_all(dest)?;
    for entry in entries {
        let path = dest.join(&entry.path);
        if entry.is_dir {
            fs::create_dir_all(path)?;
        } else {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(path, entry.data)?;
        }
    }
    Ok(())
}
