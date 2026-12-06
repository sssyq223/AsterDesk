use super::child_name;
use crate::scratch::unsafe_path;
use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path};
use std::ptr::NonNull;

pub(crate) struct Directory {
    handle: File,
    #[cfg(test)]
    path: std::path::PathBuf,
}

fn c_name(name: &OsStr) -> io::Result<CString> {
    child_name(name)?;
    CString::new(name.as_bytes()).map_err(|_| unsafe_path())
}

fn open_at(parent: RawFd, name: &CStr) -> io::Result<File> {
    // SAFETY: name is NUL-terminated, parent is valid or AT_FDCWD. Successful
    // descriptors are transferred immediately to File's exclusive ownership.
    let fd = unsafe {
        libc::openat(
            parent,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY | libc::O_NOFOLLOW,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn stat_at(parent: RawFd, name: &CStr) -> io::Result<libc::stat> {
    let mut stat = std::mem::MaybeUninit::uninit();
    // SAFETY: pointers are valid, stat is read only after a successful call.
    if unsafe {
        libc::fstatat(
            parent,
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { stat.assume_init() })
}

impl Directory {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let path = std::path::absolute(path)?;
        let root = CString::new("/").map_err(|_| unsafe_path())?;
        let mut handle = open_at(libc::AT_FDCWD, &root)?;
        for component in path.components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(name) => {
                    handle = open_at(handle.as_raw_fd(), &c_name(name)?)?;
                }
                _ => return Err(unsafe_path()),
            }
        }
        Ok(Self {
            handle,
            #[cfg(test)]
            path,
        })
    }

    pub(crate) fn create(path: &Path) -> io::Result<Self> {
        let parent = Self::open(path.parent().ok_or_else(unsafe_path)?)?;
        let name = c_name(path.file_name().ok_or_else(unsafe_path)?)?;
        // SAFETY: parent/name remain valid throughout the call; mkdirat does
        // not follow an existing final symlink. open_at verifies the result.
        if unsafe { libc::mkdirat(parent.handle.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error);
            }
        }
        let handle = open_at(parent.handle.as_raw_fd(), &name)?;
        Ok(Self {
            handle,
            #[cfg(test)]
            path: path.to_path_buf(),
        })
    }

    pub(crate) fn check_entry(&self, name: &OsStr) -> io::Result<()> {
        let stat = stat_at(self.handle.as_raw_fd(), &c_name(name)?)?;
        match stat.st_mode & libc::S_IFMT {
            libc::S_IFDIR | libc::S_IFREG => Ok(()),
            _ => Err(unsafe_path()),
        }
    }

    pub(crate) fn exists(&self, name: &OsStr) -> io::Result<bool> {
        match stat_at(self.handle.as_raw_fd(), &c_name(name)?) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn rename(&self, name: &OsStr, target: &Self, new_name: &OsStr) -> io::Result<()> {
        let name = c_name(name)?;
        let new_name = c_name(new_name)?;
        // SAFETY: both parent descriptors and both names remain valid. Renamed
        // parents cannot redirect these operations into their replacements.
        if unsafe {
            libc::renameat(
                self.handle.as_raw_fd(),
                name.as_ptr(),
                target.handle.as_raw_fd(),
                new_name.as_ptr(),
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub(crate) fn entries(&self) -> io::Result<Entries> {
        Entries::new(self.handle.as_raw_fd())
    }

    pub(crate) fn remove(&self, name: &OsStr) -> io::Result<()> {
        self.remove_with_hook(name, || {})
    }

    pub(crate) fn remove_with_hook(
        &self,
        name: &OsStr,
        before_remove: impl FnOnce(),
    ) -> io::Result<()> {
        self.check_entry(name)?;
        before_remove();
        remove_at(self.handle.as_raw_fd(), &c_name(name)?)
    }

    #[cfg(test)]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

fn remove_at(parent: RawFd, name: &CStr) -> io::Result<()> {
    let flags = match open_at(parent, name) {
        Ok(directory) => {
            for child in Entries::new(directory.as_raw_fd())? {
                remove_at(directory.as_raw_fd(), &c_name(&child?)?)?;
            }
            libc::AT_REMOVEDIR
        }
        // A final symlink or regular file is unlinked, never followed. If a
        // directory replaces it, unlinkat without AT_REMOVEDIR fails safely.
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::ELOOP) | Some(libc::ENOTDIR)
            ) =>
        {
            0
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    // SAFETY: anchored parent and NUL-terminated name remain valid. If the
    // child changed during traversal, this only unlinks a same-parent entry;
    // AT_REMOVEDIR cannot follow a replacement symlink.
    if unsafe { libc::unlinkat(parent, name.as_ptr(), flags) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) struct Entries(NonNull<libc::DIR>);

impl Entries {
    fn new(parent: RawFd) -> io::Result<Self> {
        use std::os::fd::IntoRawFd;
        // Open "." relative to the anchor for an independent directory offset.
        // fdopendir takes ownership of this descriptor on success.
        let dot = CString::new(".").map_err(|_| unsafe_path())?;
        let fd = open_at(parent, &dot)?.into_raw_fd();
        let directory = unsafe { libc::fdopendir(fd) };
        match NonNull::new(directory) {
            Some(directory) => Ok(Self(directory)),
            None => {
                let error = io::Error::last_os_error();
                unsafe {
                    libc::close(fd);
                }
                Err(error)
            }
        }
    }
}

impl Iterator for Entries {
    type Item = io::Result<OsString>;
    fn next(&mut self) -> Option<Self::Item> {
        loop {
            // SAFETY: DIR is owned and exclusively accessed; d_name is copied
            // before the next readdir call. Clear errno to distinguish EOF.
            unsafe {
                errno::set_errno(errno::Errno(0));
                let entry = libc::readdir(self.0.as_ptr());
                if entry.is_null() {
                    let error = errno::errno();
                    return if error.0 == 0 {
                        None
                    } else {
                        Some(Err(io::Error::from_raw_os_error(error.0)))
                    };
                }
                let bytes = CStr::from_ptr((*entry).d_name.as_ptr()).to_bytes();
                if bytes != b"." && bytes != b".." {
                    return Some(Ok(OsString::from_vec(bytes.to_vec())));
                }
            }
        }
    }
}

impl Drop for Entries {
    fn drop(&mut self) {
        // SAFETY: this DIR owns the duplicate descriptor and is closed once.
        unsafe {
            libc::closedir(self.0.as_ptr());
        }
    }
}
