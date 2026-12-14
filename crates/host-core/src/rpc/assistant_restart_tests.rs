//! Isolated real-SQLite tests through the desktop Host RPC entry point.
use super::{handle_request, JsonRpcError};
use crate::{assistant_identity, sessions, state::AppState, transcripts};
use rusqlite::params;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;
fn dir() -> tempfile::TempDir {
    tempfile::tempdir_in(
        std::env::var_os("PI_SCRATCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir),
    )
    .unwrap()
}
fn open(path: &Path) -> State {
    let mut st = AppState::open(path).unwrap();
    st.handshook = true;
    Arc::new(Mutex::new(st))
}
async fn rpc(st: &State, method: &str, input: Value) -> Result<Value, JsonRpcError> {
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_request(st.clone(), method, input, tx).await
}
async fn create(st: &State, assistant: bool) -> String {
    let result = rpc(st, "session.create", json!({})).await.unwrap();
    let id = result["session"]["id"].as_str().unwrap().to_string();
    if assistant {
        rpc(st, "session.assistant.register", json!({"sessionId":id}))
            .await
            .unwrap();
    }
    rpc(
        st,
        "session.appendMessage",
        json!({"sessionId":id,"message":{
            "id":format!("message-{id}"),"role":"user","content":"preserve history",
            "createdAt":"2026-01-01T00:00:00Z"
        }}),
    )
    .await
    .unwrap();
    id
}
fn request(id: &str) -> Value {
    json!({"requestId":id,"confirmed":true})
}
async fn restart(st: &State, id: &str) -> Value {
    rpc(st, "session.assistant.restart", request(id))
        .await
        .unwrap()
}
fn collaboration(db: &crate::db::Database, id: &str, source: &str, target: &str, status: &str) {
    db.conn().execute("INSERT INTO session_collaboration_messages(id,plugin_id,source_session_id,source_title,target_session_id,target_title,kind,content,status,idempotency_key,remaining_hops,permission_ceiling,created_at,updated_at) VALUES(?1,'test',?2,'source',?3,'target','message','history',?4,?1,1,'ask',1,1)", params![id,source,target,status]).unwrap();
}

#[tokio::test]
async fn assistant_restart_success_preserves_workers_memory_settings_and_files() {
    let dir = dir();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let b = create(&st, true).await;
    let worker = create(&st, false).await;
    let unrelated = create(&st, false).await;
    let worker_path = transcripts::transcript_path(dir.path(), &worker).unwrap();
    let worker_bytes = std::fs::read(&worker_path).unwrap();
    let scratch_file = dir.path().join("user-file.txt");
    std::fs::write(&scratch_file, "do not delete").unwrap();
    let settings = json!({"assistantName":"Old name","assistantPersona":"old persona","assistantTimeAwareness":false,
        "theme":"dark","defaultPermissionMode":"auto","defaultModelId":"custom",
        "unknownFutureSetting":{"preserve":true}});
    let project_id;
    {
        let mut s = st.lock().await;
        s.db.kv_set("app", "app", &settings).unwrap();
        s.db.kv_set("plugin:test", "preferences", &json!({"keep":true}))
            .unwrap();
        project_id =
            s.db.ensure_project(&dir.path().to_string_lossy(), true)
                .unwrap();
        s.db.conn().execute("INSERT INTO providers(id,name,config_json,created_at,updated_at) VALUES('provider','Preserve','{}',1,1)", []).unwrap();
        s.db.conn().execute("UPDATE sessions SET project_id=?1,provider_id='provider',model_id='old-model',thinking_level='high',permission_mode='auto' WHERE id=?2", params![project_id,a]).unwrap();
        for scope in ["global", "daily", "project", "session"] {
            s.db.conn().execute("INSERT INTO memory_records(id,scope,scope_key,title,content,kind,source,created_at,updated_at,accessed_at) VALUES(?1,?1,'scope','Remember','shared knowledge','fact',?2,1,1,1)", params![scope,format!("agent:{a}")]).unwrap();
        }
        collaboration(&s.db, "retired-outgoing", &a, &worker, "completed");
        collaboration(&s.db, "retired-incoming", &worker, &b, "failed");
        collaboration(&s.db, "ordinary", &worker, &unrelated, "running");
        s.db.conn()
            .execute(
                "INSERT INTO session_collaboration_links VALUES(?1,?2,'test',1)",
                params![worker, a],
            )
            .unwrap();
        s.db.conn()
            .execute(
                "INSERT INTO session_collaboration_links VALUES(?1,?2,'test',1)",
                params![unrelated, worker],
            )
            .unwrap();
        for (grant, source, message) in [
            ("retired", a.as_str(), "retired-outgoing"),
            ("ordinary", worker.as_str(), "ordinary"),
        ] {
            s.db.conn().execute("INSERT INTO assistant_task_grants(id,task_id,source_session_id,source_turn_id,plugin_id,project_path,permission_ceiling,provider_id,model_id,created_at,expires_at,max_deliveries,remaining_hops) VALUES(?1,?1,?2,'turn','test','path','ask','p','m',1,9999999999999,8,1)", params![grant,source]).unwrap();
            s.db.conn()
                .execute(
                    "INSERT INTO assistant_task_deliveries VALUES(?1,'key',?2,'{}','p','m')",
                    params![grant, message],
                )
                .unwrap();
        }
        s.session_grants.insert(a.clone(), vec!["Read".into()]);
        s.session_grants.insert(worker.clone(), vec!["Read".into()]);
        // Ordinary active work must not be stopped or considered an assistant blocker.
        sessions::begin_turn(&s.db, &worker, None, None).unwrap();
    }
    let result = restart(&st, "success").await;
    let fresh = result["sessionId"].as_str().unwrap();
    let mut expected = vec![a.clone(), b.clone()];
    expected.sort();
    assert_eq!(result["retiredSessionIds"], json!(expected));
    let s = st.lock().await;
    let detail = sessions::get_session(&s.db, fresh).unwrap().unwrap();
    assert_eq!(detail.summary.title, "私人助理");
    assert_eq!(detail.summary.mode, "agent");
    assert_eq!(detail.summary.permission_mode, "ask");
    assert_eq!(detail.summary.thinking_level, "off");
    assert!(detail.summary.model_id.is_none());
    assert!(detail.summary.provider_id.is_none());
    assert!(detail.summary.project_path.is_none());
    assert!(detail.messages.is_empty());
    assert!(assistant_identity::is_assistant(&s.db, fresh).unwrap());
    for id in [&a, &b] {
        assert!(!sessions::session_exists(&s.db, id).unwrap());
        assert!(!assistant_identity::is_assistant(&s.db, id).unwrap());
        assert!(!transcripts::transcript_path(dir.path(), id)
            .unwrap()
            .exists());
    }
    let mut expected_settings = settings;
    expected_settings
        .as_object_mut()
        .unwrap()
        .remove("assistantName");
    expected_settings
        .as_object_mut()
        .unwrap()
        .remove("assistantPersona");
    expected_settings
        .as_object_mut()
        .unwrap()
        .remove("assistantTimeAwareness");
    assert_eq!(s.db.kv_get("app", "app").unwrap(), Some(expected_settings));
    assert_eq!(
        s.db.kv_get("plugin:test", "preferences").unwrap(),
        Some(json!({"keep":true}))
    );
    assert!(s.db.project_path(project_id).unwrap().is_some());
    for (table, expected) in [
        ("memory_records", 4),
        ("providers", 1),
        ("session_collaboration_links", 1),
        ("session_collaboration_messages", 1),
        ("assistant_task_grants", 1),
        ("assistant_task_deliveries", 1),
    ] {
        let count: i64 =
            s.db.conn()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
        assert_eq!(count, expected, "{table}");
    }
    assert!(sessions::session_has_running_turn(&s.db, &worker).unwrap());
    assert!(sessions::session_exists(&s.db, &unrelated).unwrap());
    assert_eq!(std::fs::read(worker_path).unwrap(), worker_bytes);
    assert_eq!(
        std::fs::read_to_string(scratch_file).unwrap(),
        "do not delete"
    );
    assert!(!s.session_grants.contains_key(&a));
    assert!(s.session_grants.contains_key(&worker));
}

#[tokio::test]
async fn assistant_restart_receipt_survives_reopen_and_fences_stale_recovery() {
    let dir = dir();
    let st = open(dir.path());
    let old = create(&st, true).await;
    let path = transcripts::transcript_path(dir.path(), &old).unwrap();
    let old_bytes = std::fs::read(&path).unwrap();
    let old_detail = sessions::get_session(&st.lock().await.db, &old)
        .unwrap()
        .unwrap();
    // Simulate desktop crash before it replaces controller.json after Host commit.
    std::fs::create_dir_all(dir.path().join("assistant")).unwrap();
    std::fs::write(
        dir.path().join("assistant/controller.json"),
        json!({"sessions":[{"sessionId":old}]}).to_string(),
    )
    .unwrap();
    let first = restart(&st, "persistent").await;
    let fresh = first["sessionId"].as_str().unwrap();
    rpc(
        &st,
        "settings.set",
        json!({"assistantPersona":"new persona"}),
    )
    .await
    .unwrap();
    rpc(&st, "session.beginTurn", json!({"sessionId":fresh}))
        .await
        .unwrap();
    // Replays do not reset the new identity/settings or reject its new work.
    assert_eq!(restart(&st, "persistent").await, first);
    assert_eq!(
        st.lock().await.db.get_setting("app").unwrap().unwrap()["assistantPersona"],
        "new persona"
    );
    // Interrupted post-commit cleanup, including one retry which cannot delete a directory.
    std::fs::create_dir(&path).unwrap();
    assert_eq!(restart(&st, "persistent").await, first);
    assert!(!sessions::restore_orphaned_session(&st.lock().await.db, &old).unwrap());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, &old_bytes).unwrap();
    drop(st);
    let st = open(dir.path());
    assert_eq!(restart(&st, "persistent").await, first);
    assert!(!path.exists());
    assert!(!assistant_identity::is_assistant(&st.lock().await.db, &old).unwrap());
    assert!(
        rpc(&st, "session.assistant.register", json!({"sessionId":old}))
            .await
            .is_err()
    );
    assert!(rpc(&st, "session.appendMessage", json!({"sessionId":old,"message":{
        "id":"late-outbox","role":"assistant","content":"stale","createdAt":"2026-01-01T00:00:00Z"
    }})).await.is_err());
    assert!(sessions::import_session(
        &st.lock().await.db,
        &old_detail.summary,
        &old_detail.messages
    )
    .is_err());
    assert!(!sessions::session_exists(&st.lock().await.db, &old).unwrap());
    let second = restart(&st, "second").await;
    assert_eq!(second["retiredSessionIds"], json!([fresh]));
    assert_eq!(restart(&st, "persistent").await, first);
    assert!(
        sessions::session_exists(&st.lock().await.db, second["sessionId"].as_str().unwrap())
            .unwrap()
    );
}

#[tokio::test]
async fn assistant_restart_invalid_and_busy_are_nonmutating() {
    let dir = dir();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let worker = create(&st, false).await;
    for input in [
        json!({}),
        json!({"requestId":"x"}),
        json!({"requestId":"x","confirmed":false}),
        json!({"requestId":"x","confirmed":"true"}),
        request(""),
        request(" "),
        request(" leading"),
        request("bad\nkey"),
        request(&"x".repeat(129)),
        json!({"requestId":123,"confirmed":true}),
        json!({"requestId":"x","confirmed":true,"sessionId":worker}),
        json!({"requestId":"x","confirmed":true,"path":"/tmp"}),
    ] {
        let error = rpc(&st, "session.assistant.restart", input)
            .await
            .unwrap_err();
        assert!(format!("{error:?}").contains("INVALID_PARAMS"));
    }
    for status in ["running", "admitted", "queued"] {
        {
            let s = st.lock().await;
            s.db.conn()
                .execute(
                    "INSERT INTO turns(id,session_id,status,started_at) VALUES('busy',?1,?2,1)",
                    params![a, status],
                )
                .unwrap();
        }
        let error = rpc(&st, "session.assistant.restart", request("busy"))
            .await
            .unwrap_err();
        assert!(format!("{error:?}").contains("AGENT_BUSY"));
        st.lock()
            .await
            .db
            .conn()
            .execute("DELETE FROM turns WHERE id='busy'", [])
            .unwrap();
    }
    {
        let s = st.lock().await;
        s.db.conn().execute("INSERT INTO turn_queue(id,session_id,principal,input_hash,content,permission_mode,position,created_at) VALUES('queue',?1,'test','hash','queued','ask',1,1)", [&a]).unwrap();
    }
    assert!(format!(
        "{:?}",
        rpc(&st, "session.assistant.restart", request("busy"))
            .await
            .unwrap_err()
    )
    .contains("AGENT_BUSY"));
    st.lock()
        .await
        .db
        .conn()
        .execute("DELETE FROM turn_queue", [])
        .unwrap();
    for status in ["queued", "running"] {
        for (source, target) in [(&a, &worker), (&worker, &a)] {
            collaboration(&st.lock().await.db, "busy-message", source, target, status);
            assert!(format!(
                "{:?}",
                rpc(&st, "session.assistant.restart", request("busy"))
                    .await
                    .unwrap_err()
            )
            .contains("AGENT_BUSY"));
            st.lock()
                .await
                .db
                .conn()
                .execute("DELETE FROM session_collaboration_messages", [])
                .unwrap();
        }
    }
    let (cancel, _) = tokio::sync::watch::channel(false);
    st.lock()
        .await
        .active_bash_cancellations
        .insert((a.clone(), "tool".into()), cancel);
    assert!(rpc(&st, "session.assistant.restart", request("busy"))
        .await
        .is_err());
    st.lock().await.active_bash_cancellations.clear();
    assert!(sessions::session_exists(&st.lock().await.db, &a).unwrap());
    assert!(transcripts::transcript_path(dir.path(), &a)
        .unwrap()
        .exists());
    assert!(st
        .lock()
        .await
        .db
        .kv_get("assistant.restart.receipts.v1", "busy")
        .unwrap()
        .is_none());
    let success = restart(&st, "busy").await;
    assert_eq!(success["retiredSessionIds"], json!([a]));
}

#[tokio::test]
async fn assistant_restart_transaction_failure_rolls_back_before_file_cleanup() {
    let dir = dir();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let path = transcripts::transcript_path(dir.path(), &a).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    {
        let s = st.lock().await;
        s.db.set_setting("app", &json!({"assistantPersona":"must survive"}))
            .unwrap();
        // Fail at the last durable step, after identity deletion and settings mutation.
        s.db.conn().execute_batch("CREATE TRIGGER fail_restart_receipt BEFORE INSERT ON kv WHEN NEW.ns='assistant.restart.receipts.v1' BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END;").unwrap();
    }
    assert!(rpc(&st, "session.assistant.restart", request("rollback"))
        .await
        .is_err());
    {
        let s = st.lock().await;
        assert!(assistant_identity::is_assistant(&s.db, &a).unwrap());
        assert!(sessions::session_exists(&s.db, &a).unwrap());
        assert_eq!(sessions::list_sessions(&s.db).unwrap().len(), 1);
        assert_eq!(
            s.db.get_setting("app").unwrap().unwrap()["assistantPersona"],
            "must survive"
        );
        assert!(!assistant_identity::restart::is_retired(s.db.conn(), &a).unwrap());
        assert_eq!(std::fs::read(path).unwrap(), bytes);
        s.db.conn()
            .execute_batch("DROP TRIGGER fail_restart_receipt;")
            .unwrap();
    }
    assert_eq!(
        restart(&st, "rollback").await["retiredSessionIds"],
        json!([a])
    );
}

#[tokio::test]
async fn assistant_restart_without_existing_identity_and_concurrent_retry() {
    let dir = dir();
    let st = open(dir.path());
    let (left, right) = tokio::join!(restart(&st, "concurrent"), restart(&st, "concurrent"));
    assert_eq!(left, right);
    assert_eq!(left["retiredSessionIds"], json!([]));
    assert_eq!(
        sessions::list_sessions(&st.lock().await.db).unwrap().len(),
        1
    );
    assert!(rpc(&st, "session.delete", json!({"id":left["sessionId"]}))
        .await
        .is_err());
}

#[tokio::test]
async fn assistant_restart_removes_revision_temp_payload_on_commit_replay_and_startup() {
    let dir = dir();
    let st = open(dir.path());
    let old = create(&st, true).await;
    let worker = create(&st, false).await;
    let temp_path = |id: &str| {
        transcripts::revisions_path(dir.path(), id)
            .unwrap()
            .with_extension("jsonl.tmp")
    };
    let retired_tmp = temp_path(&old);
    let worker_tmp = temp_path(&worker);
    let payload = b"{\"type\":\"revision\",\"rootUserId\":\"private\",\"revisionIndex\":1,\"messages\":[{\"content\":\"retired assistant history\"}]}\n";
    std::fs::write(&retired_tmp, payload).unwrap();
    std::fs::write(&worker_tmp, payload).unwrap();
    let receipt = restart(&st, "revision-temp").await;
    assert!(
        !retired_tmp.exists(),
        "commit must remove revision temp payload"
    );
    assert_eq!(std::fs::read(&worker_tmp).unwrap(), payload);

    std::fs::write(&retired_tmp, payload).unwrap();
    assert_eq!(restart(&st, "revision-temp").await, receipt);
    assert!(!retired_tmp.exists(), "receipt replay must retry cleanup");
    assert_eq!(std::fs::read(&worker_tmp).unwrap(), payload);

    std::fs::write(&retired_tmp, payload).unwrap();
    drop(st);
    let st = open(dir.path());
    assert!(
        !retired_tmp.exists(),
        "startup must retry cleanup before recovery"
    );
    assert_eq!(std::fs::read(&worker_tmp).unwrap(), payload);
    assert!(sessions::session_exists(&st.lock().await.db, &worker).unwrap());
    assert_eq!(restart(&st, "revision-temp").await, receipt);
}

#[tokio::test]
async fn assistant_identity_lookup_is_read_only_and_independent_of_controller_files() {
    let dir = dir();
    let st = open(dir.path());
    let assistant = create(&st, true).await;
    let ordinary = create(&st, false).await;
    std::fs::create_dir_all(dir.path().join("assistant")).unwrap();
    // Model a pre-marker upgrade, not a second import on an initialized profile.
    st.lock().await.db.conn().execute(
        "DELETE FROM kv WHERE ns='assistant.identity.migration.v1' AND key='legacy-import-complete'", [],
    ).unwrap();
    let index = dir.path().join("assistant/controller.json");
    std::fs::write(
        &index,
        json!({"sessions":[{"sessionId":"legacy"}]}).to_string(),
    )
    .unwrap();
    drop(st);
    let st = open(dir.path());
    for name in ["controller.json", "tasks.json", "restart.json"] {
        std::fs::write(dir.path().join("assistant").join(name), "{broken").unwrap();
    }
    let count: i64 = st
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM assistant_session_identities",
            [],
            |row| row.get(0),
        )
        .unwrap();
    for (id, expected) in [
        (&assistant[..], true),
        ("legacy", true),
        (&ordinary[..], false),
        ("missing", false),
    ] {
        assert_eq!(
            rpc(&st, "session.assistant.is", json!({"sessionId":id}))
                .await
                .unwrap(),
            json!({"isAssistant":expected})
        );
    }
    for input in [
        json!({}),
        json!({"sessionId":null}),
        json!({"sessionId":42}),
        json!({"sessionId":""}),
        json!({"sessionId":" "}),
        json!({"sessionId":" padded"}),
        json!({"sessionId":"bad\nvalue"}),
        json!({"sessionId":"x".repeat(201)}),
    ] {
        let error = rpc(&st, "session.assistant.is", input).await.unwrap_err();
        assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
    }
    let after: i64 = st
        .lock()
        .await
        .db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM assistant_session_identities",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, after, "lookup must never register identities");
    for name in ["controller.json", "tasks.json", "restart.json"] {
        assert_eq!(
            std::fs::read_to_string(dir.path().join("assistant").join(name)).unwrap(),
            "{broken"
        );
    }
    // Database failures must be errors, not an ordinary-session classification.
    st.lock()
        .await
        .db
        .conn()
        .execute_batch("DROP TABLE assistant_session_identities")
        .unwrap();
    let error = rpc(&st, "session.assistant.is", json!({"sessionId":ordinary}))
        .await
        .unwrap_err();
    assert_eq!(error.data.unwrap()["errorCode"], "INTERNAL");
}

#[tokio::test]
async fn assistant_identity_lookup_observes_retirement_and_blocks_reregistration() {
    let dir = dir();
    let st = open(dir.path());
    let old = create(&st, true).await;
    let receipt = restart(&st, "identity-lookup").await;
    let fresh = receipt["sessionId"].as_str().unwrap();
    assert_eq!(
        rpc(&st, "session.assistant.is", json!({"sessionId":old}))
            .await
            .unwrap(),
        json!({"isAssistant":false})
    );
    assert_eq!(
        rpc(&st, "session.assistant.is", json!({"sessionId":fresh}))
            .await
            .unwrap(),
        json!({"isAssistant":true})
    );
    assert!(
        rpc(&st, "session.assistant.register", json!({"sessionId":old}))
            .await
            .is_err()
    );
    // Exercise retirement during an actual legacy upgrade, not a marker skip.
    st.lock().await.db.conn().execute(
        "DELETE FROM kv WHERE ns='assistant.identity.migration.v1' AND key='legacy-import-complete'", [],
    ).unwrap();
    std::fs::create_dir_all(dir.path().join("assistant")).unwrap();
    std::fs::write(
        dir.path().join("assistant/controller.json"),
        json!({"sessions":[{"sessionId":old}]}).to_string(),
    )
    .unwrap();
    drop(st);
    let st = open(dir.path());
    assert_eq!(
        rpc(&st, "session.assistant.is", json!({"sessionId":old}))
            .await
            .unwrap(),
        json!({"isAssistant":false})
    );
    assert_eq!(
        rpc(&st, "session.assistant.is", json!({"sessionId":fresh}))
            .await
            .unwrap(),
        json!({"isAssistant":true})
    );
}

#[tokio::test]
async fn profile_digest_requires_consent_review_and_explicit_assistant_lookup() {
    let root = dir();
    let st = open(root.path());
    let a = create(&st, true).await;
    let w = create(&st, false).await;
    assert!(
        rpc(&st, "memory.settings.set", json!({"profileDigest":"yes"}))
            .await
            .is_err()
    );
    let off = rpc(&st, "memory.settings.get", json!({"sessionId":a}))
        .await
        .unwrap();
    assert_eq!(off["profileDigest"], false);
    rpc(&st, "memory.settings.set", json!({"profileDigest":true}))
        .await
        .unwrap();
    let settings = rpc(
        &st,
        "memory.settings.set",
        json!({"enabled":true,"sessionIds":[w]}),
    )
    .await
    .unwrap();
    assert_eq!(settings["profileDigest"], true);
    let turn = rpc(
        &st,
        "session.beginTurn",
        json!({"sessionId":a,"providerId":"fixture","modelId":"local"}),
    )
    .await
    .unwrap()["turnId"]
        .clone();
    let batch = json!({"sessionId":a,"turnIds":[turn]});
    rpc(&st,"session.appendMessage",json!({"sessionId":a,"turnId":turn,"message":{"id":"input","role":"user","content":"I always prefer brief replies","status":"complete","createdAt":"2026-12-14T00:00:00Z"}})).await.unwrap();
    assert!(rpc(&st, "memory.profile.prepare", batch.clone())
        .await
        .unwrap()
        .is_null());
    rpc(
        &st,
        "session.endTurn",
        json!({"turnId":turn,"status":"completed"}),
    )
    .await
    .unwrap();
    assert!(rpc(
        &st,
        "memory.profile.prepare",
        json!({"sessionId":w,"turnIds":[turn]})
    )
    .await
    .unwrap()
    .is_null());
    let prepared = rpc(&st, "memory.profile.prepare", batch.clone())
        .await
        .unwrap();
    assert_eq!(
        prepared["messages"],
        json!(["I always prefer brief replies"])
    );
    let mut input = batch;
    input["snapshot"] = prepared["snapshot"].clone();
    input["suggestions"] = json!([{"title":"Style","content":"PrivateFingerprint concise replies","evidence":"invented"}]);
    assert!(rpc(&st, "memory.profile.submit", input.clone())
        .await
        .is_err());
    input["suggestions"][0]["evidence"] = json!("prefer brief replies");
    let result = rpc(&st, "memory.profile.submit", input.clone())
        .await
        .unwrap();
    let candidate = result["notifications"][0]["memoryCandidateId"]
        .as_str()
        .unwrap();
    assert_eq!(
        rpc(&st, "memory.profile.submit", input.clone())
            .await
            .unwrap()["notifications"],
        json!([])
    );
    let list = rpc(&st, "memory.manage", json!({"action":"list"}))
        .await
        .unwrap();
    assert_eq!(list["total"], 0);
    assert_eq!(list["candidateTotal"], 1);
    let saved = rpc(
        &st,
        "memory.manage",
        json!({"action":"accept","id":candidate}),
    )
    .await
    .unwrap();
    let id = &saved["memory"]["id"];
    let auto = rpc(
        &st,
        "memory.settings.get",
        json!({"sessionId":a,"includeDirectory":true}),
    )
    .await
    .unwrap();
    assert!(!auto.to_string().contains("PrivateFingerprint"));
    rpc(&st, "memory.settings.set", json!({"profileDigest":false}))
        .await
        .unwrap();
    assert!(rpc(&st, "memory.profile.submit", input)
        .await
        .unwrap()
        .is_null());
    drop(st);
    let st = open(root.path());
    let guard = st.lock().await;
    let db = &guard.db;
    let ordinary = db
        .memory_save(
            None,
            "global",
            "",
            "Ordinary",
            "Ordinary shared fact",
            "fact",
            "user",
            Some(0.8),
            false,
        )
        .unwrap();
    assert_eq!(
        db.memory_get(id.as_str().unwrap(), false)
            .unwrap()
            .unwrap()
            .source,
        "assistant-profile"
    );
    let worker_list = db
        .execute_memory_tool("memory_list", &json!({"scope":"global"}), &w, None)
        .unwrap()
        .to_string();
    assert!(worker_list.contains(&ordinary.content));
    let explicit = db
        .execute_memory_tool(
            "memory_save",
            &json!({"scope":"global","title":"Layout","content":"Prefer numbered answers"}),
            &a,
            None,
        )
        .unwrap();
    assert_eq!(explicit["candidate"]["source"], "assistant-profile");
    let args = json!({"id":id});
    assert!(db
        .execute_memory_tool("memory_get", &args, &a, None)
        .unwrap()
        .to_string()
        .contains("PrivateFingerprint"));
    assert!(db
        .execute_memory_tool("memory_get", &args, &w, None)
        .is_err());
    for (tool, args) in [
        ("memory_search", json!({"query":"PrivateFingerprint"})),
        ("memory_recall", json!({"query":"PrivateFingerprint"})),
        ("memory_list", json!({"scope":"global"})),
        ("memory_list", json!({"view":"directory","scope":"global"})),
    ] {
        assert!(
            !db.execute_memory_tool(tool, &args, &w, None)
                .unwrap()
                .to_string()
                .contains("PrivateFingerprint"),
            "{tool}"
        );
        assert!(
            db.execute_memory_tool(tool, &args, &a, None)
                .unwrap()
                .to_string()
                .contains("PrivateFingerprint"),
            "{tool}"
        );
    }
}

#[tokio::test]
async fn profile_digest_rechecks_input_and_suppresses_rejected_preferences() {
    let root = dir();
    let st = open(root.path());
    let a = create(&st, true).await;
    rpc(&st, "memory.settings.set", json!({"profileDigest":true}))
        .await
        .unwrap();
    for (i, content) in [
        "do not remember this",
        "my password is private",
        "/template",
        "I prefer numbered lists",
    ]
    .iter()
    .enumerate()
    {
        let turn = rpc(
            &st,
            "session.beginTurn",
            json!({"sessionId":a,"providerId":"fixture","modelId":"local"}),
        )
        .await
        .unwrap()["turnId"]
            .clone();
        let mut batch = json!({"sessionId":a,"turnIds":[turn]});
        rpc(&st,"session.appendMessage",json!({"sessionId":a,"turnId":turn,"message":{
            "id":format!("input-{i}"),"role":"user","content":content,"status":"complete","createdAt":"2026-12-14T00:00:00Z"
        }})).await.unwrap();
        rpc(
            &st,
            "session.endTurn",
            json!({"turnId":turn,"status":"completed"}),
        )
        .await
        .unwrap();
        let prepared = rpc(&st, "memory.profile.prepare", batch.clone())
            .await
            .unwrap();
        if i < 3 {
            assert!(prepared.is_null());
            continue;
        }
        batch["suggestions"] = json!([{"title":"Formatting","content":"Prefers numbered lists","evidence":"numbered lists"}]);
        batch["snapshot"] = json!("stale");
        assert!(rpc(&st, "memory.profile.submit", batch.clone())
            .await
            .unwrap()
            .is_null());
        batch["snapshot"] = prepared["snapshot"].clone();
        let result = rpc(&st, "memory.profile.submit", batch.clone())
            .await
            .unwrap();
        let candidate = &result["notifications"][0]["memoryCandidateId"];
        rpc(
            &st,
            "memory.manage",
            json!({"action":"reject","id":candidate}),
        )
        .await
        .unwrap();
        assert_eq!(
            rpc(&st, "memory.profile.submit", batch.clone())
                .await
                .unwrap()["notifications"],
            json!([])
        );
        let revoked = rpc(
            &st,
            "memory.settings.set",
            json!({"assistantEnabled":false}),
        )
        .await
        .unwrap();
        assert_ne!(revoked["profileDigest"], true);
        assert!(rpc(&st, "memory.profile.submit", batch)
            .await
            .unwrap()
            .is_null());
    }
}
