use super::tests::{setup, write_request};
use super::*;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, Mutex};

async fn call(
    state: Arc<Mutex<AppState>>,
    method: &'static str,
    input: Value,
) -> Result<Value, JsonRpcError> {
    let (tx, _rx) = mpsc::unbounded_channel();
    super::super::handle_request(state, method, input, tx).await
}
async fn bounded_call(
    state: Arc<Mutex<AppState>>,
    method: &'static str,
    input: Value,
) -> Result<Value, JsonRpcError> {
    tokio::time::timeout(Duration::from_secs(10), call(state, method, input))
        .await
        .expect("RPC could not finish while the real scan worker was paused")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_scan_releases_global_lock_and_cleanup_fences_all_data_methods() {
    for cleanup in ["contextStrategy.cancel", "contextStrategy.close"] {
        for method in [
            "contextStrategy.read",
            "contextStrategy.validate",
            "contextStrategy.write",
            "contextStrategy.history",
        ] {
            let root = tempfile::tempdir().unwrap();
            let (mut initial, owner, _) = setup(root.path());
            let input = write_request(&mut initial, &owner);
            let other =
                sessions::create_session(&initial.db, None, None, None, None, None).unwrap();
            let path = transcripts::transcript_path(
                initial.db.data_dir(),
                owner["sessionId"].as_str().unwrap(),
            )
            .unwrap();
            let state = Arc::new(Mutex::new(initial));
            let (entered, resume) = scan_pause::install(path);
            let pending = tokio::spawn(call(state.clone(), method, input));
            tokio::time::timeout(Duration::from_secs(10), entered)
                .await
                .unwrap()
                .unwrap();
            let settings = tokio::time::timeout(
                Duration::from_secs(2),
                call(state.clone(), "settings.get", json!({"key":"app"})),
            )
            .await;
            if settings.is_err() {
                drop(resume);
                let _ = pending.await;
                panic!("settings.get blocked behind a paused canonical history scan");
            }
            settings.unwrap().unwrap();
            bounded_call(state.clone(), "session.get", json!({"id":other.id}))
                .await
                .unwrap();
            bounded_call(state.clone(), cleanup, owner.clone())
                .await
                .unwrap();
            drop(resume);
            assert!(
                pending.await.unwrap().is_err(),
                "late {method} after {cleanup}"
            );
            let guard = state.lock().await;
            let count: i64 = guard
                .db
                .conn()
                .query_row("SELECT COUNT(*) FROM context_strategy_cache", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "late write must not populate cache");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_scan_revalidates_mutations_cache_live_authorization_and_session_incarnation() {
    for change in [
        "append",
        "same-size-rewrite",
        "compaction",
        "cache",
        "revoke",
        "scope",
        "manifest",
        "uninstall",
        "delete",
        "delete-recreate",
        "shutdown",
        "handshake",
        "replacement",
        "new-operation",
    ] {
        for method in [
            "contextStrategy.read",
            "contextStrategy.validate",
            "contextStrategy.write",
            "contextStrategy.history",
        ] {
            let root = tempfile::tempdir().unwrap();
            let (mut initial, owner, plugin) = setup(root.path());
            let input = write_request(&mut initial, &owner);
            let session = owner["sessionId"].as_str().unwrap();
            let path = transcripts::transcript_path(initial.db.data_dir(), session).unwrap();
            let state = Arc::new(Mutex::new(initial));
            let (entered, resume) = scan_pause::install(path.clone());
            let pending = tokio::spawn(call(state.clone(), method, input.clone()));
            tokio::time::timeout(Duration::from_secs(10), entered)
                .await
                .unwrap()
                .unwrap();
            match change {
                "cache" => {
                    bounded_call(state.clone(), "contextStrategy.write", input.clone())
                        .await
                        .unwrap();
                }
                "compaction" => {
                    bounded_call(state.clone(), "session.appendCompaction", json!({"sessionId":session,"compaction":{
                        "id":"cp","summary":"existing summary","throughMessageId":"first","tokensBefore":100,"createdAt":"2027-01-01T00:01:00Z"
                    }})).await.unwrap();
                }
                "delete" | "delete-recreate" => {
                    bounded_call(state.clone(), "session.delete", json!({"id":session}))
                        .await
                        .unwrap();
                    if change == "delete-recreate" {
                        let mut guard = state.lock().await;
                        let replacement =
                            sessions::create_session(&guard.db, None, None, None, None, None)
                                .unwrap();
                        guard
                            .db
                            .conn()
                            .execute(
                                "UPDATE sessions SET id=?1 WHERE id=?2",
                                rusqlite::params![session, replacement.id],
                            )
                            .unwrap();
                        super::tests::append(&guard, session, "first", "hello");
                        // Even reusing all caller IDs cannot resurrect a snapshot
                        // from the deleted incarnation of the canonical file.
                        dispatch(&mut guard, "contextStrategy.open", &owner).unwrap();
                        dispatch(&mut guard, "contextStrategy.begin", &owner).unwrap();
                    }
                }
                "replacement" | "new-operation" => {
                    let mut next = owner.clone();
                    if change == "replacement" {
                        next["leaseGeneration"] = json!(2);
                        next["leaseId"] = json!(uuid::Uuid::new_v4().to_string());
                        bounded_call(state.clone(), "contextStrategy.open", next.clone())
                            .await
                            .unwrap();
                    }
                    next["operationGeneration"] = json!(2);
                    next["operationId"] = json!(uuid::Uuid::new_v4().to_string());
                    bounded_call(state.clone(), "contextStrategy.begin", next)
                        .await
                        .unwrap();
                }
                _ => {
                    let mut guard = state.lock().await;
                    match change {
                        "append" => super::tests::append(&guard, session, "second", "next"),
                        "same-size-rewrite" => {
                            let len = std::fs::metadata(&path).unwrap().len();
                            let mut record =
                                transcripts::read_transcript(guard.db.data_dir(), session)
                                    .unwrap()
                                    .remove(0);
                            record.blocks[0]["text"] = json!("world");
                            assert!(transcripts::update_message(
                                guard.db.data_dir(),
                                session,
                                &record
                            )
                            .unwrap());
                            assert_eq!(std::fs::metadata(&path).unwrap().len(), len);
                        }
                        "revoke" => {
                            guard
                                .plugins
                                .revoke_permissions("demo.notes", vec!["agent.extension".into()])
                                .unwrap();
                        }
                        "scope" => {
                            guard
                                .plugins
                                .set_scope(
                                    "demo.notes",
                                    serde_json::from_value(
                                        json!({"mode":"projects","projects":["D:/other"]}),
                                    )
                                    .unwrap(),
                                )
                                .unwrap();
                        }
                        "manifest" => {
                            std::fs::write(plugin.join("manifest.json"), "{}").unwrap();
                        }
                        "uninstall" => {
                            uninstall_plugin(&mut guard, "demo.notes").unwrap();
                        }
                        "shutdown" => guard.shutting_down = true,
                        "handshake" => guard.handshook = false,
                        _ => unreachable!(),
                    }
                }
            }
            drop(resume);
            assert!(
                pending.await.unwrap().is_err(),
                "{method} escaped {change} fence"
            );
            let guard = state.lock().await;
            let count: i64 = guard
                .db
                .conn()
                .query_row("SELECT COUNT(*) FROM context_strategy_cache", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(
                count,
                i64::from(change == "cache"),
                "{method} after {change} committed late data"
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn real_scan_survives_unrelated_mutations_and_selection_changes_after_open() {
    let root = tempfile::tempdir().unwrap();
    let (initial, owner, _) = setup(root.path());
    let other = sessions::create_session(&initial.db, None, None, None, None, None).unwrap();
    let path =
        transcripts::transcript_path(initial.db.data_dir(), owner["sessionId"].as_str().unwrap())
            .unwrap();
    let state = Arc::new(Mutex::new(initial));
    let (entered, resume) = scan_pause::install(path);
    let pending = tokio::spawn(call(state.clone(), "contextStrategy.read", owner.clone()));
    entered.await.unwrap();
    let start = Instant::now();
    bounded_call(
        state.clone(),
        "settings.set",
        json!({"contextStrategy":"pi-desktop"}),
    )
    .await
    .unwrap();
    bounded_call(state.clone(), "settings.get", json!({}))
        .await
        .unwrap();
    {
        let guard = state.lock().await;
        super::tests::append(
            &guard,
            &other.id,
            "unrelated",
            "other session stays writable",
        );
    }
    println!(
        "unrelated settings/session RPC work completed in {:?} with the real scan still paused",
        start.elapsed()
    );
    drop(resume);
    assert_eq!(pending.await.unwrap().unwrap()["values"], json!({}));
    assert!(call(state, "contextStrategy.open", owner).await.is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scan_capacity_and_dropped_rpc_keep_workers_bounded_until_cleanup_finishes() {
    let root = tempfile::tempdir().unwrap();
    let (mut initial, first, _) = setup(root.path());
    let other = sessions::create_session(&initial.db, None, None, None, None, None).unwrap();
    super::tests::append(&initial, &other.id, "other", "hello");
    let mut second = first.clone();
    second["sessionId"] = json!(other.id);
    dispatch(&mut initial, "contextStrategy.open", &second).unwrap();
    dispatch(&mut initial, "contextStrategy.begin", &second).unwrap();
    let path1 =
        transcripts::transcript_path(initial.db.data_dir(), first["sessionId"].as_str().unwrap())
            .unwrap();
    let path2 =
        transcripts::transcript_path(initial.db.data_dir(), second["sessionId"].as_str().unwrap())
            .unwrap();
    let state = Arc::new(Mutex::new(initial));
    let admission = super::super::admission::RpcAdmission::new();
    let permit = admission.try_acquire("contextStrategy.read").unwrap();
    let (entered1, resume1) = scan_pause::install(path1);
    let (entered2, resume2) = scan_pause::install(path2);
    let (tx, _rx) = mpsc::unbounded_channel();
    let task_state = state.clone();
    let task_first = first.clone();
    let pending1 = tokio::spawn(async move {
        super::super::request_budget::handle_request(
            permit,
            task_state,
            "contextStrategy.read",
            task_first,
            tx,
        )
        .await
    });
    entered1.await.unwrap();
    let pending2 = tokio::spawn(call(state.clone(), "contextStrategy.read", second.clone()));
    entered2.await.unwrap();
    assert_eq!(
        state
            .lock()
            .await
            .context_strategy_scans
            .available_permits(),
        0
    );
    assert!(
        bounded_call(state.clone(), "contextStrategy.read", first.clone())
            .await
            .is_err()
    );
    pending1.abort();
    assert!(pending1.await.unwrap_err().is_cancelled());
    // Dropping the request must not free the worker slot or lose diagnostics.
    assert_eq!(
        state
            .lock()
            .await
            .context_strategy_scans
            .available_permits(),
        0
    );
    assert_eq!(
        admission
            .active_summary()
            .iter()
            .map(|s| s.count)
            .sum::<usize>(),
        1
    );
    bounded_call(state.clone(), "contextStrategy.close", second)
        .await
        .unwrap();
    bounded_call(state.clone(), "settings.get", json!({}))
        .await
        .unwrap();
    drop((resume1, resume2));
    assert!(pending2.await.unwrap().is_err());
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if state
                .lock()
                .await
                .context_strategy_scans
                .available_permits()
                == 2
                && admission.active_summary().is_empty()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(call(state, "contextStrategy.read", first).await.is_ok());
}

#[test]
fn strategy_cleanup_has_reserved_admission_without_reserving_data_scans() {
    let admission = super::super::admission::RpcAdmission::new();
    let mut occupied = Vec::new();
    while let Ok(permit) = admission.try_acquire("contextStrategy.read") {
        occupied.push(permit);
    }
    assert!(!occupied.is_empty());
    assert!(admission.try_acquire("contextStrategy.history").is_err());
    let cancel = admission.try_acquire("contextStrategy.cancel").unwrap();
    let close = admission.try_acquire("contextStrategy.close").unwrap();
    assert!(admission.try_acquire("settings.get").is_ok());
    drop((cancel, close, occupied));
}
