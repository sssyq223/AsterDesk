//! Mutation boundaries for scratch cleanup. Windows pins the complete parent
//! chain; Unix operations use directory descriptors, never re-resolved paths.

use std::ffi::OsStr;
use std::io;
use std::path::{Component, Path};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub(crate) use windows::Directory;
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::Directory;

fn child_name(name: &OsStr) -> io::Result<()> {
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return Err(super::unsafe_path());
    }
    Ok(())
}
