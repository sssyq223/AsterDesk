use super::child_name;
use crate::scratch::{check_entry, is_link, unsafe_path};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions, ReadDir};
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub(crate) struct Directory {
    path: PathBuf,
    // Every ancestor stays pinned, starting at the volume/share root. Opening
    // only the leaf with OPEN_REPARSE_POINT would still follow parent links.
    _parents: Vec<File>,
}

impl Directory {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let path = std::path::absolute(path)?;
        let mut parents = Vec::new();
        for component in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let handle = OpenOptions::new()
                .read(true) // Data/list access is required for share-delete enforcement.
                // Deny DELETE to pin the namespace. Child mutations still work.
                .share_mode(0x1 | 0x2) // FILE_SHARE_READ | FILE_SHARE_WRITE
                .custom_flags(0x00200000 | 0x02000000) // OPEN_REPARSE_POINT | BACKUP_SEMANTICS
                .open(component)?;
            let metadata = handle.metadata()?;
            if is_link(&metadata) || !metadata.is_dir() {
                return Err(unsafe_path());
            }
            parents.push(handle);
        }
        Ok(Self {
            path,
            _parents: parents,
        })
    }

    pub(crate) fn create(path: &Path) -> io::Result<Self> {
        let parent = Self::open(path.parent().ok_or_else(unsafe_path)?)?;
        let name = path.file_name().ok_or_else(unsafe_path)?;
        child_name(name)?;
        let path = parent.path.join(name);
        match fs::create_dir(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        // `parent` remains pinned until the child's handle chain is acquired.
        Self::open(&path)
    }

    pub(crate) fn check_entry(&self, name: &OsStr) -> io::Result<()> {
        child_name(name)?;
        check_entry(&self.path.join(name)).map(|_| ())
    }

    pub(crate) fn exists(&self, name: &OsStr) -> io::Result<bool> {
        child_name(name)?;
        match fs::symlink_metadata(self.path.join(name)) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn rename(&self, name: &OsStr, target: &Self, new_name: &OsStr) -> io::Result<()> {
        child_name(name)?;
        child_name(new_name)?;
        fs::rename(self.path.join(name), target.path.join(new_name))
    }

    pub(crate) fn entries(&self) -> io::Result<impl Iterator<Item = io::Result<OsString>>> {
        let entries: ReadDir = fs::read_dir(&self.path)?;
        Ok(entries.map(|entry| entry.map(|entry| entry.file_name())))
    }

    pub(crate) fn remove(&self, name: &OsStr) -> io::Result<()> {
        self.remove_with_hook(name, || {})
    }

    pub(crate) fn remove_with_hook(
        &self,
        name: &OsStr,
        before_remove: impl FnOnce(),
    ) -> io::Result<()> {
        child_name(name)?;
        let path = self.path.join(name);
        let is_directory = check_entry(&path)?.is_dir();
        before_remove();
        if is_directory {
            // The pinned chain protects the initial absolute-path lookup.
            // std opens that entry without following reparse points, then uses
            // NtOpenFile relative to directory handles for every descendant.
            // A replaced nested entry is never traversed by its old path.
            fs::remove_dir_all(path)
        } else {
            // DeleteFile unlinks a replaced file link rather than its target.
            fs::remove_file(path)
        }
    }

    #[cfg(test)]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}
