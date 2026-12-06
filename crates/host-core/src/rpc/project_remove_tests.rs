//! Real RPC, isolated SQLite and filesystem coverage for project removal.
use super::{handle_request, JsonRpcError};
use crate::{db::Database, sessions, state::AppState, transcripts};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;

async fn rpc(state: &State, method: &str, params: Value) -> Result<Value, JsonRpcError> {
    handle_request(state.clone(), method, params, mpsc::unbounded_channel().0).await
}

struct Fixture {
    state: State,
    _dir: tempfile::TempDir,
    path: String,
    ids: Vec<String>,
    files: Vec<PathBuf>,
    original_bytes: Vec<Vec<u8>>,
    group_id: String,
}

impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir_in(
            std::env::var_os("PI_SCRATCH_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir),
        )
        .unwrap();
        let project = dir.path().join("project");
        fs::create_dir(&project).unwrap();
        fs::write(project.join("user-file"), "untouched").unwrap();
        let path = project.to_string_lossy().into_owned();
        let mut app = AppState::open(dir.path()).unwrap();
        app.handshook = true;
        let group = app
            .db
            .create_project_group("Solo", std::slice::from_ref(&path))
            .unwrap();
        app.db
            .kv_set(
                "projectGroupMemory",
                &group.id,
                &json!({"content":"group memory"}),
            )
            .unwrap();
        app.db
            .kv_set(
                "projectGroupInstructions",
                &group.id,
                &json!({"content":"instructions"}),
            )
            .unwrap();
        app.db.set_project_memory(&path, "project memory").unwrap();
        let state = Arc::new(Mutex::new(app));
        let mut ids = Vec::new();
        let mut files = Vec::new();
        for index in 0..2 {
            let created = rpc(&state, "session.create", json!({"projectPath":path}))
                .await
                .unwrap();
            let id = created["session"]["id"].as_str().unwrap().to_string();
            rpc(
                &state,
                "session.appendMessage",
                json!({"sessionId":id,"message":{
                    "id":format!("message-{index}"),"role":"user","content":"history",
                    "createdAt":"2026-01-01T00:00:00Z"
                }}),
            )
            .await
            .unwrap();
            let transcript = transcripts::transcript_path(dir.path(), &id).unwrap();
            assert!(transcript.is_file());
            files.push(transcript);
            // All transcript-owned variants remain outside the scratch namespace.
            let revisions = transcripts::revisions_path(dir.path(), &id).unwrap();
            let inflight = transcripts::inflight_path(dir.path(), &id).unwrap();
            let branches = revisions.with_extension("d");
            fs::create_dir_all(&branches).unwrap();
            for file in [
                revisions,
                inflight.clone(),
                inflight.with_extension("json.tmp"),
                branches.join("revision.json"),
            ] {
                fs::write(&file, "fixture").unwrap();
                files.push(file);
            }
            let scratch = crate::scratch::session_dir(dir.path(), &id).unwrap();
            let review = dir.path().join("review-changes").join(&id);
            for folder in [scratch, review] {
                fs::create_dir_all(&folder).unwrap();
                let file = folder.join("sentinel");
                fs::write(&file, "preserve until commit").unwrap();
                files.push(file);
            }
            let st = state.lock().await;
            sessions::compaction_progress::write(
                &st.db,
                &id,
                serde_json::from_value(json!({
                    "version":1,"id":"slot","throughMessageId":format!("message-{index}"),
                    "phase":"failed","attempt":1
                }))
                .unwrap(),
            )
            .unwrap();
            let file = crate::tools::hashline::normalize_file(b"cached text");
            st.hashline.record(&id, &path, &file, "1234", None);
            ids.push(id);
        }
        let original_bytes = files.iter().map(|path| fs::read(path).unwrap()).collect();
        Self {
            state,
            _dir: dir,
            path,
            ids,
            files,
            original_bytes,
            group_id: group.id,
        }
    }

    async fn remove(&self) -> Result<Value, JsonRpcError> {
        rpc(&self.state, "projects.remove", json!({"path":self.path})).await
    }

    async fn assert_preserved(&self, before: &[(String, Vec<String>)]) {
        let st = self.state.lock().await;
        assert_eq!(
            snapshot(&st.db),
            before,
            "every durable row must be unchanged"
        );
        for (file, bytes) in self.files.iter().zip(&self.original_bytes) {
            assert_eq!(
                &fs::read(file).unwrap(),
                bytes,
                "file changed before commit: {}",
                file.display()
            );
        }
        for id in &self.ids {
            assert!(st
                .hashline
                .latest_matching_text(id, &self.path, "cached text")
                .is_some());
        }
    }
}

// Capture all tables, including cascades and kv, without coupling assertions to
// incidental row ordering or only checking the top-level project/session rows.
fn snapshot(db: &Database) -> Vec<(String, Vec<String>)> {
    let mut statement = db.conn().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").unwrap();
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    names
        .into_iter()
        .map(|name| {
            let mut statement = db
                .conn()
                .prepare(&format!("SELECT * FROM \"{}\"", name.replace('"', "\"\"")))
                .unwrap();
            let count = statement.column_count();
            let mut rows = statement
                .query_map([], |row| {
                    (0..count)
                        .map(|i| row.get::<_, rusqlite::types::Value>(i))
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap()
                .map(|row| format!("{:?}", row.unwrap()))
                .collect::<Vec<_>>();
            rows.sort();
            (name, rows)
        })
        .collect()
}

#[tokio::test]
async fn projects_remove_busy_stored_group_is_nonmutating() {
    let fixture = Fixture::new().await;
    rpc(
        &fixture.state,
        "session.beginTurn",
        json!({"sessionId":fixture.ids[1]}),
    )
    .await
    .unwrap();
    let before = snapshot(&fixture.state.lock().await.db);
    let error = fixture.remove().await.unwrap_err();
    assert_eq!(error.code, 1008);
    assert_eq!(error.data.unwrap()["errorCode"], "CONFLICT");
    fixture.assert_preserved(&before).await;
}

#[tokio::test]
async fn projects_remove_middle_database_failure_rolls_back() {
    let fixture = Fixture::new().await;
    fixture
        .state
        .lock()
        .await
        .db
        .conn()
        .execute_batch(
            "CREATE TRIGGER fail_second_session BEFORE DELETE ON sessions
         WHEN (SELECT COUNT(*) FROM sessions) = 1
         BEGIN SELECT RAISE(ABORT, 'injected second session failure'); END;",
        )
        .unwrap();
    let before = snapshot(&fixture.state.lock().await.db);
    let error = fixture.remove().await.unwrap_err();
    assert_eq!(error.code, 1000);
    assert!(error.message.contains("injected second session failure"));
    fixture.assert_preserved(&before).await;
}

#[tokio::test]
async fn projects_remove_commit_failure_preserves_files_and_database() {
    let fixture = Fixture::new().await;
    {
        let st = fixture.state.lock().await;
        st.db.conn().execute_batch(
            "CREATE TABLE commit_guard(project_id TEXT REFERENCES projects(id) DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO commit_guard SELECT id FROM projects;"
        ).unwrap();
    }
    let before = snapshot(&fixture.state.lock().await.db);
    let error = fixture.remove().await.unwrap_err();
    assert_eq!(error.code, 1000);
    assert!(error.message.contains("FOREIGN KEY"));
    fixture.assert_preserved(&before).await;
}

#[tokio::test]
async fn projects_remove_success_cleans_after_database_writes_and_is_idempotent() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let fixture = Fixture::new().await;
    let checked = Arc::new(AtomicBool::new(false));
    {
        let st = fixture.state.lock().await;
        let files = fixture.files.clone();
        let checked = checked.clone();
        st.db
            .conn()
            .create_scalar_function(
                "files_still_present",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                move |_| {
                    let present = files.iter().all(|path| path.is_file());
                    checked.store(present, Ordering::SeqCst);
                    Ok(present)
                },
            )
            .unwrap();
        st.db.conn().execute_batch(
            "CREATE TRIGGER check_files BEFORE DELETE ON projects
             BEGIN SELECT CASE WHEN NOT files_still_present() THEN RAISE(ABORT, 'premature cleanup') END; END;"
        ).unwrap();
    }
    assert_eq!(
        fixture.remove().await.unwrap(),
        json!({"removed":true,"sessionsRemoved":2})
    );
    assert!(checked.load(Ordering::SeqCst));
    {
        let st = fixture.state.lock().await;
        assert!(st.db.list_projects().unwrap().is_empty());
        assert!(st
            .db
            .stored_project_group_for_path(&fixture.path)
            .unwrap()
            .is_none());
        assert_eq!(st.db.get_project_memory(&fixture.path).unwrap().content, "");
        for namespace in [
            "projectGroups",
            "projectGroupMemory",
            "projectGroupInstructions",
        ] {
            assert!(st
                .db
                .kv_get(namespace, &fixture.group_id)
                .unwrap()
                .is_none());
        }
        for id in &fixture.ids {
            assert!(!sessions::session_exists(&st.db, id).unwrap());
            assert!(sessions::compaction_progress::read(&st.db, id)
                .unwrap()
                .is_none());
            assert!(st
                .hashline
                .latest_matching_text(id, &fixture.path, "cached text")
                .is_none());
        }
    }
    for file in &fixture.files {
        assert!(!file.exists(), "file not cleaned: {}", file.display());
    }
    assert_eq!(
        fs::read_to_string(PathBuf::from(&fixture.path).join("user-file")).unwrap(),
        "untouched"
    );
    assert_eq!(
        fixture.remove().await.unwrap(),
        json!({"removed":false,"sessionsRemoved":0})
    );
}

#[tokio::test]
async fn projects_remove_assistant_and_multiroot_guards_are_nonmutating() {
    let fixture = Fixture::new().await;
    rpc(
        &fixture.state,
        "session.assistant.register",
        json!({"sessionId":fixture.ids[0]}),
    )
    .await
    .unwrap();
    let before = snapshot(&fixture.state.lock().await.db);
    let error = fixture.remove().await.unwrap_err();
    assert_eq!(error.code, 1008);
    assert!(error.message.contains("personal assistant"));
    fixture.assert_preserved(&before).await;

    let fixture = Fixture::new().await;
    {
        let st = fixture.state.lock().await;
        let group = st
            .db
            .stored_project_group_for_path(&fixture.path)
            .unwrap()
            .unwrap();
        st.db.delete_project_group_record(&group.id).unwrap();
        let extra = fixture._dir.path().join("extra");
        fs::create_dir(&extra).unwrap();
        st.db
            .create_project_group(
                "Multi",
                &[fixture.path.clone(), extra.to_string_lossy().into_owned()],
            )
            .unwrap();
    }
    let before = snapshot(&fixture.state.lock().await.db);
    let error = fixture.remove().await.unwrap_err();
    assert_eq!(error.code, 1002);
    assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
    fixture.assert_preserved(&before).await;
}
