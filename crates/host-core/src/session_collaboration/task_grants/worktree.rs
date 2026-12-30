//! Validate local Git linkage at the authorization boundary. Discovery stays in
//! the desktop's shared Git service; model-supplied paths are not proof of membership.
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

fn pointer(path: &Path) -> Option<String> {
    let mut text = String::new();
    fs::File::open(path)
        .ok()?
        .take(16_385)
        .read_to_string(&mut text)
        .ok()?;
    if text.len() > 16_384 {
        return None;
    }
    let text = text.trim_end_matches(['\r', '\n']);
    if text.is_empty() || text.contains(['\r', '\n']) {
        return None;
    }
    Some(text.to_owned())
}

fn common_directory(root: &Path) -> Option<PathBuf> {
    if crate::workspace::is_remote_project(&root.to_string_lossy()) {
        return None;
    }
    let root = fs::canonicalize(root).ok()?;
    if !root.is_dir() {
        return None;
    }
    let marker = root.join(".git");
    let metadata = fs::symlink_metadata(&marker).ok()?;
    if metadata.file_type().is_symlink() {
        return None;
    }
    if metadata.is_dir() {
        // Reject a symlink/junction to another checkout's primary .git directory.
        let common = fs::canonicalize(&marker).ok()?;
        if common.parent()? != root {
            return None;
        }
        if !common.join("HEAD").is_file() || !common.join("objects").is_dir() {
            return None;
        }
        return Some(common);
    }
    if !metadata.is_file() {
        return None;
    }
    let value = pointer(&marker)?;
    let git_dir = fs::canonicalize(root.join(value.strip_prefix("gitdir: ")?)).ok()?;
    let common = fs::canonicalize(git_dir.join(pointer(&git_dir.join("commondir"))?)).ok()?;
    let worktrees = fs::canonicalize(common.join("worktrees")).ok()?;
    // A normal linked worktree uses common/worktrees/<id>, with a reciprocal
    // gitdir pointer. A copied .git file or an unregistered nested directory fails.
    if git_dir.parent()? != worktrees || !git_dir.join("HEAD").is_file() {
        return None;
    }
    let back = fs::canonicalize(git_dir.join(pointer(&git_dir.join("gitdir"))?)).ok()?;
    if back != fs::canonicalize(marker).ok()? {
        return None;
    }
    Some(common)
}

pub(super) fn same_registered_repository(requested: &Path, registered: &Path) -> bool {
    match (common_directory(requested), common_directory(registered)) {
        (Some(requested), Some(registered)) => requested == registered,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    fn git(root: &Path, args: &[&str]) {
        let result = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    #[test]
    fn verifies_real_linked_worktrees_and_rejects_copied_markers() {
        let temp = tempfile::tempdir_in(
            std::env::var_os("PI_SCRATCH_DIR")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(std::env::temp_dir),
        )
        .unwrap();
        let root = temp.path().join("repo");
        let linked = temp.path().join("linked workspace");
        fs::create_dir(&root).unwrap();
        git(&root, &["init"]);
        git(
            &root,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "initial",
            ],
        );
        git(
            &root,
            &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
        );
        assert!(same_registered_repository(&linked, &root));
        assert!(same_registered_repository(&root, &linked));
        let fake = temp.path().join("fake");
        fs::create_dir(&fake).unwrap();
        fs::copy(linked.join(".git"), fake.join(".git")).unwrap();
        assert!(!same_registered_repository(&fake, &root));
        let child = linked.join("child");
        fs::create_dir(&child).unwrap();
        assert!(!same_registered_repository(&child, &root));
        git(
            &root,
            &["worktree", "remove", "--force", linked.to_str().unwrap()],
        );
        fs::create_dir(&linked).unwrap();
        assert!(!same_registered_repository(&linked, &root));
    }
}
