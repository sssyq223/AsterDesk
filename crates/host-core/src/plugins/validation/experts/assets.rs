use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{anyhow, bail, Result};
use regex::Regex;

use crate::plugins::{safe_join, MAX_PACKAGE_BYTES, MAX_PACKAGE_FILES};

const MAX_DOCUMENT_BYTES: u64 = 256 * 1024;

#[derive(Clone, Copy, Hash, PartialEq, Eq, Debug)]
pub(super) enum Asset {
    Module,
    Prompt,
    Skill,
    Avatar,
    Command,
}

enum CheckedAsset {
    Module(PathBuf),
    Text(String),
    Other,
}

pub(super) struct Package<'a> {
    root: PathBuf,
    archive_file: Option<&'a dyn Fn(&Path) -> bool>,
    checked: HashSet<(PathBuf, Asset)>,
}

impl<'a> Package<'a> {
    pub(super) fn new(
        root: &Path,
        archive_file: Option<&'a dyn Fn(&Path) -> bool>,
    ) -> Result<Self> {
        let root = if archive_file.is_some() {
            root.to_owned()
        } else {
            root.canonicalize()
                .map_err(|_| anyhow!("PLUGIN_INVALID: expert package root missing"))?
        };
        Ok(Self {
            root,
            archive_file,
            checked: HashSet::new(),
        })
    }

    pub(super) fn check(&mut self, rel: &str, kind: Asset) -> Result<()> {
        self.validate(rel, kind)
            .map(|_| ())
            .map_err(|e| anyhow!("PLUGIN_INVALID: expert {kind:?} resource: {e}"))
    }

    fn validate(&mut self, rel: &str, kind: Asset) -> Result<CheckedAsset> {
        if rel.is_empty()
            || rel.trim() != rel
            || rel.chars().any(char::is_control)
            || rel == "."
            || rel.ends_with("/.")
            || rel.ends_with("\\.")
            || rel.ends_with(['/', '\\'])
            || rel
                .split(['/', '\\'])
                .any(|s| s != "." && s.ends_with(['.', ' ']))
        {
            bail!("invalid package path");
        }
        let path = safe_join(&self.root, rel)?;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let supported = match kind {
            Asset::Module => matches!(ext.as_str(), "js" | "mjs" | "cjs"),
            Asset::Avatar => matches!(
                ext.as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg"
            ),
            Asset::Skill | Asset::Prompt | Asset::Command => true,
        };
        if !supported {
            bail!("unsupported file extension");
        }
        // Archive review is purely in-memory. Installation revalidates the
        // extracted directory, including file type, containment and contents.
        if let Some(exists) = self.archive_file {
            if !exists(&path) {
                bail!("file missing from package");
            }
            return Ok(CheckedAsset::Other);
        }
        let file = path.canonicalize().map_err(|_| anyhow!("file missing"))?;
        if !file.starts_with(&self.root) {
            bail!("resolves outside the plugin package");
        }
        if matches!(kind, Asset::Module | Asset::Avatar) && file.extension() != path.extension() {
            bail!("resolved file extension mismatch");
        }
        if !self.checked.insert((file.clone(), kind)) {
            return Ok(CheckedAsset::Other);
        }
        if self.checked.len() > MAX_PACKAGE_FILES {
            bail!("too many expert assets");
        }
        let metadata = file.symlink_metadata()?;
        if !metadata.is_file() {
            bail!("expected a regular file");
        }
        if matches!(kind, Asset::Module | Asset::Command) {
            if metadata.len() > MAX_PACKAGE_BYTES {
                bail!("file exceeds package limit");
            }
            return Ok(if kind == Asset::Module {
                CheckedAsset::Module(file)
            } else {
                CheckedAsset::Other
            });
        }
        if metadata.len() > MAX_DOCUMENT_BYTES {
            bail!("file exceeds 256 KiB");
        }
        let handle = open_asset(&file, kind)?;
        let mut bytes = Vec::new();
        handle
            .take(MAX_DOCUMENT_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
            bail!("file exceeds 256 KiB");
        }
        if kind == Asset::Avatar {
            validate_avatar(&ext, &bytes)?;
        } else {
            if bytes.contains(&0) {
                bail!("expected UTF-8 text without NUL");
            }
            let text =
                String::from_utf8(bytes).map_err(|_| anyhow!("expected UTF-8 text without NUL"))?;
            return Ok(CheckedAsset::Text(text));
        }
        Ok(CheckedAsset::Other)
    }
}

fn open_asset(file: &Path, kind: Asset) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let handle = options.open(file)?;
    if matches!(kind, Asset::Prompt | Asset::Module | Asset::Skill) {
        verify_asset_handle(&handle, file)?;
    }
    if !handle.metadata()?.is_file() {
        bail!("expected a regular file");
    }
    Ok(handle)
}

impl crate::plugins::PluginManager {
    /// Read a bounded private document through the same containment and handle checks.
    pub(crate) fn expert_skill(root: &Path, rel: &str) -> Result<String> {
        let CheckedAsset::Text(text) = Package::new(root, None)?.validate(rel, Asset::Skill)?
        else {
            bail!("missing expert skill");
        };
        Ok(text)
    }

    /// Return only the canonical module selected by package validation.
    pub(crate) fn expert_entry(root: &Path, rel: &str) -> Result<String> {
        let CheckedAsset::Module(file) = Package::new(root, None)?.validate(rel, Asset::Module)?
        else {
            bail!("missing expert module");
        };
        if open_asset(&file, Asset::Module)?.metadata()?.len() > MAX_PACKAGE_BYTES {
            bail!("file exceeds package limit");
        }
        let path = file
            .to_str()
            .ok_or_else(|| anyhow!("invalid module path"))?;
        // Node file URLs require a normal drive or UNC path. Only remove the
        // Windows namespace prefix if the resulting path resolves identically.
        #[cfg(windows)]
        if let Some(raw) = path.strip_prefix(r"\\?\") {
            let plain = raw
                .strip_prefix(r"UNC\")
                .map_or_else(|| raw.to_owned(), |tail| format!(r"\\{tail}"));
            if !Path::new(&plain).is_absolute() || Path::new(&plain).canonicalize()? != file {
                bail!("unsafe expert module path");
            }
            return Ok(plain);
        }
        Ok(path.to_owned())
    }

    /// Return the bytes checked on the bounded handle, never reopen an unchecked path.
    pub(crate) fn expert_prompt(
        root: &Path,
        inline: Option<&str>,
        rel: Option<&str>,
    ) -> Result<String> {
        let mut prompt = inline.unwrap_or_default().trim().to_owned();
        if let Some(rel) = rel {
            let CheckedAsset::Text(text) =
                Package::new(root, None)?.validate(rel, Asset::Prompt)?
            else {
                bail!("missing prompt file");
            };
            if !prompt.is_empty() && !text.trim().is_empty() {
                prompt.push_str("\n\n");
            }
            prompt.push_str(text.trim());
        }
        if prompt.is_empty() || prompt.contains('\0') || prompt.len() as u64 > MAX_DOCUMENT_BYTES {
            bail!("invalid expert prompt");
        }
        Ok(prompt)
    }
}

// A parent directory can be swapped between canonicalization and open. Reject
// changed addresses and hard links before admitting a prompt or module.
#[cfg(unix)]
fn verify_asset_handle(handle: &fs::File, expected: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let opened = handle.metadata()?;
    let current = expected.symlink_metadata()?;
    if opened.nlink() != 1
        || opened.dev() != current.dev()
        || opened.ino() != current.ino()
        || expected.canonicalize()? != expected
    {
        bail!("unsafe expert asset file");
    }
    Ok(())
}

#[cfg(windows)]
fn verify_asset_handle(handle: &fs::File, expected: &Path) -> Result<()> {
    use std::os::windows::{ffi::OsStrExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let expected: Vec<_> = expected.as_os_str().encode_wide().collect();
    let mut name = vec![0u16; expected.len() + 1];
    // SAFETY: the file owns a live handle, and both output buffers are valid.
    unsafe {
        if GetFileInformationByHandle(handle.as_raw_handle(), &mut info) == 0
            || info.nNumberOfLinks != 1
            || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || GetFinalPathNameByHandleW(
                handle.as_raw_handle(),
                name.as_mut_ptr(),
                name.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
            ) as usize
                != expected.len()
            || name[..expected.len()] != expected
        {
            bail!("unsafe expert asset file");
        }
    }
    Ok(())
}

fn validate_avatar(ext: &str, bytes: &[u8]) -> Result<()> {
    let valid = match ext {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "svg" => std::str::from_utf8(bytes).is_ok_and(static_svg),
        _ => false,
    };
    if !valid {
        bail!("invalid image signature or unsafe SVG");
    }
    Ok(())
}

// Only static SVG avatars. Reject active elements, event attributes, external
// resources and entity/escape indirection rather than rewriting untrusted XML.
fn static_svg(svg: &str) -> bool {
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?ix) <(?:[\w.-]+:)?(?:script|style|foreignobject|iframe|object|embed|animate\w*|set|image|use)\b | \bon\w+\s*= | \b(?:href|src|base)\s*= | <! | <\?xml-stylesheet | &\x23 | \\ | javascript: | vbscript: | data: | @import | \x00"#
    ).expect("constant SVG pattern")
    });
    static ROOT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:<\?xml\s+[^?]*\?>\s*)?<svg(?:\s|/?>)")
            .expect("constant SVG root pattern")
    });
    static URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)url\s*\(([^)]*)\)").expect("constant SVG URL pattern"));
    ROOT.is_match(svg)
        && !UNSAFE.is_match(svg)
        && URL.captures_iter(svg).all(|c| c[1].trim().starts_with('#'))
}
