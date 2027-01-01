//! Test-only synchronization at the end of a real canonical-byte scan.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::oneshot;

struct Pause {
    entered: Mutex<Option<oneshot::Sender<()>>>,
    resume: Mutex<std::sync::mpsc::Receiver<()>>,
}
static PAUSES: OnceLock<Mutex<HashMap<PathBuf, Arc<Pause>>>> = OnceLock::new();
fn pauses() -> &'static Mutex<HashMap<PathBuf, Arc<Pause>>> {
    PAUSES.get_or_init(Default::default)
}
pub(super) struct Resume {
    path: PathBuf,
    sender: Option<std::sync::mpsc::Sender<()>>,
}
impl Drop for Resume {
    fn drop(&mut self) {
        pauses().lock().unwrap().remove(&self.path);
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(());
        }
    }
}
pub(super) fn install(path: PathBuf) -> (oneshot::Receiver<()>, Resume) {
    let (entered, receiver) = oneshot::channel();
    let (sender, resume) = std::sync::mpsc::channel();
    assert!(pauses()
        .lock()
        .unwrap()
        .insert(
            path.clone(),
            Arc::new(Pause {
                entered: Mutex::new(Some(entered)),
                resume: Mutex::new(resume),
            })
        )
        .is_none());
    (
        receiver,
        Resume {
            path,
            sender: Some(sender),
        },
    )
}
pub(super) fn checkpoint(path: &Path) {
    let pause = pauses().lock().unwrap().remove(path);
    if let Some(pause) = pause {
        pause
            .entered
            .lock()
            .unwrap()
            .take()
            .unwrap()
            .send(())
            .unwrap();
        let _ = pause.resume.lock().unwrap().recv();
    }
}
