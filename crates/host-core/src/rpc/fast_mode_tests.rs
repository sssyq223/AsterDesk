//! Fast mode persistence and validation through the public Host RPC boundary.
use super::{handle_request, JsonRpcError};
use crate::state::AppState;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;
fn open(path: &Path) -> State {
    let mut state = AppState::open(path).unwrap();
    state.handshook = true;
    Arc::new(Mutex::new(state))
}
async fn rpc(state: &State, method: &str, input: Value) -> Result<Value, JsonRpcError> {
    let (tx, _rx) = mpsc::unbounded_channel();
    handle_request(state.clone(), method, input, tx).await
}

#[tokio::test]
async fn fast_mode_create_configure_fork_list_and_restart_preserve_the_switch() {
    let dir = tempfile::tempdir().unwrap();
    let state = open(dir.path());
    let legacy = rpc(&state, "session.create", json!({})).await.unwrap();
    assert_eq!(legacy["session"]["fastMode"], false);
    let created = rpc(
        &state,
        "session.create",
        json!({"title":"Priority task", "fastMode":true}),
    )
    .await
    .unwrap();
    let id = created["session"]["id"].as_str().unwrap();
    assert_eq!(created["session"]["fastMode"], true);
    let preserved = rpc(
        &state,
        "session.configure",
        json!({"id":id,"mode":"agent","thinkingLevel":"high"}),
    )
    .await
    .unwrap();
    assert_eq!(preserved["session"]["fastMode"], true);
    let fork = rpc(&state, "session.fork", json!({"sessionId":id}))
        .await
        .unwrap();
    let fork_id = fork["session"]["id"].as_str().unwrap().to_string();
    assert_eq!(fork["session"]["fastMode"], true);
    let disabled = rpc(
        &state,
        "session.configure",
        json!({"id":id,"mode":"agent","fastMode":false}),
    )
    .await
    .unwrap();
    assert_eq!(disabled["session"]["fastMode"], false);
    drop(state);
    let state = open(dir.path());
    let list = rpc(&state, "session.list", json!({})).await.unwrap();
    let list = list["sessions"].as_array().unwrap();
    assert_eq!(
        list.iter().find(|s| s["id"] == id).unwrap()["fastMode"],
        false
    );
    assert_eq!(
        list.iter().find(|s| s["id"] == fork_id).unwrap()["fastMode"],
        true
    );
    for summary_only in [true, false] {
        let loaded = rpc(
            &state,
            "session.get",
            json!({"id":fork_id,"summaryOnly":summary_only}),
        )
        .await
        .unwrap();
        assert_eq!(loaded["session"]["fastMode"], true);
    }
}

#[tokio::test]
async fn fast_mode_rejects_malformed_inputs_without_mutation() {
    let dir = tempfile::tempdir().unwrap();
    let state = open(dir.path());
    let created = rpc(&state, "session.create", json!({"fastMode":true}))
        .await
        .unwrap();
    let id = created["session"]["id"].as_str().unwrap();
    for invalid in [json!("true"), json!(0), json!([]), json!({})] {
        for (method, params) in [
            ("session.create", json!({"fastMode":invalid})),
            (
                "session.configure",
                json!({"id":id,"mode":"agent","fastMode":invalid}),
            ),
        ] {
            let error = rpc(&state, method, params).await.unwrap_err();
            assert_eq!(error.data.unwrap()["errorCode"], "INVALID_PARAMS");
        }
    }
    let preserved = rpc(
        &state,
        "session.configure",
        json!({"id":id,"mode":"agent","fastMode":null}),
    )
    .await
    .unwrap();
    assert_eq!(preserved["session"]["fastMode"], true);
    assert_eq!(
        rpc(&state, "session.list", json!({})).await.unwrap()["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
