//! Exercise the same Host request boundary used by the sidecar parent.
use super::{handle_request, JsonRpcError};
use crate::{sessions, state::AppState, transcripts};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tokio::sync::{mpsc, Mutex};

type State = Arc<Mutex<AppState>>;
const SEARCH: &str = "assistant.history.search";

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
    let session = rpc(st, "session.create", json!({})).await.unwrap();
    let id = session["session"]["id"].as_str().unwrap().to_owned();
    if assistant {
        rpc(st, "session.assistant.register", json!({"sessionId":id}))
            .await
            .unwrap();
    }
    id
}
fn msg(id: &str, role: &str, text: &str) -> Value {
    json!({"id":id,"role":role,"content":text,"createdAt":"2026-01-01T08:00:00+08:00","status":"complete"})
}
async fn append(st: &State, session: &str, message: Value) {
    rpc(
        st,
        "session.appendMessage",
        json!({"sessionId":session,"message":message}),
    )
    .await
    .unwrap();
}
async fn find(st: &State, session: &str, mut args: Value) -> Value {
    args["sessionId"] = json!(session);
    rpc(st, SEARCH, args).await.unwrap()
}

#[tokio::test]
async fn assistant_history_recovers_the_exchange_after_checkpoints_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let session = create(&st, true).await;
    append(
        &st,
        &session,
        msg("choices", "assistant", "A: now. B: tomorrow."),
    )
    .await;
    append(&st, &session, msg("pick", "user", "选第二个")).await;
    append(&st, &session, msg("tool", "tool", "hidden")).await;
    append(
        &st,
        &session,
        msg("answer", "assistant", "第二个 means tomorrow, ref b8e0c7."),
    )
    .await;
    for i in 1..=3 {
        rpc(&st,"session.appendCompaction",json!({"sessionId":session,"compaction":{
            "id":format!("checkpoint{i}"),"throughMessageId":"answer","summary":"hidden","tokensBefore":200,
            "createdAt":"2026-01-01T01:00:00Z"
        }})).await.unwrap();
    }
    append(&st, &session, msg("later", "user", "unrelated")).await;
    let path = transcripts::transcript_path(dir.path(), &session).unwrap();
    let bytes = std::fs::read(&path).unwrap();
    let first = find(&st, &session, json!({"query":"第二","limit":1})).await;
    assert_eq!(first["hasMore"], true);
    let hit = &first["hits"][0];
    assert_eq!(hit["match"]["messageId"], "pick");
    assert_eq!(hit["match"]["role"], "user");
    assert_eq!(hit["match"]["text"], "选第二个");
    assert_eq!(hit["match"]["createdAt"], 1767225600000_i64);
    assert_eq!(hit["match"]["createdAtUtc"], "2026-01-01T00:00:00Z");
    assert_eq!(hit["match"]["truncated"], false);
    assert_eq!(hit["match"]["revision"].as_str().unwrap().len(), 64);
    assert_eq!(hit["before"]["text"], "A: now. B: tomorrow.");
    assert_eq!(hit["after"]["messageId"], "answer");
    assert!(!first.to_string().contains("hidden"));
    drop(st);
    sessions::invalidate_transcript_layout(&session);
    let st = open(dir.path());
    let exact = find(&st, &session, json!({"messageId":"pick"})).await;
    assert_eq!(exact["hits"][0], *hit);
    assert_eq!(exact["hasMore"], false);
    let reply = find(&st, &session, json!({"query":"B8E0C7"})).await;
    assert_eq!(reply["hits"][0]["match"], hit["after"]);
    assert_eq!(std::fs::read(path).unwrap(), bytes);
}

#[tokio::test]
async fn assistant_history_supports_cjk_mixed_multi_term_and_bilingual_queries() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let session = create(&st, true).await;
    append(
        &st,
        &session,
        msg(
            "job",
            "user",
            "帮我上BOSS直聘找杭州1-3年的Agent应用工程师岗位要求",
        ),
    )
    .await;
    append(
        &st,
        &session,
        msg("cua", "user", "AsterDesk CUA 后台输入抢鼠标根因是强制前台"),
    )
    .await;
    append(
        &st,
        &session,
        msg(
            "wt",
            "assistant",
            "Git worktree isolation keeps branches clean.",
        ),
    )
    .await;

    for (query, expected_id) in [
        ("杭州 Agent", "job"),
        ("CUA抢鼠标", "cua"),
        ("后台抢鼠标", "cua"),
        ("工作树", "wt"),
    ] {
        let res = find(&st, &session, json!({"query": query})).await;
        let hits = res["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1, "query={query:?} got {hits:?}");
        assert_eq!(
            hits[0]["match"]["messageId"], expected_id,
            "query={query:?}"
        );
        assert_eq!(hits[0]["match"]["createdAtUtc"], "2026-01-01T00:00:00Z");
    }
}

#[tokio::test]
async fn assistant_history_isolated_deleted_retired_and_invalid_requests() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let b = create(&st, true).await;
    let worker = create(&st, false).await;
    append(&st, &worker, msg("worker-id", "user", "private")).await;
    append(&st, &b, msg("second-id", "assistant", "private")).await;
    for args in [
        json!({"query":"private"}),
        json!({"messageId":"worker-id"}),
        json!({"messageId":"second-id"}),
    ] {
        assert_eq!(
            find(&st, &a, args).await,
            json!({"hits":[],"hasMore":false})
        );
    }
    for id in [&worker, "unknown"] {
        assert_eq!(
            rpc(&st, SEARCH, json!({"sessionId":id,"query":"private"}))
                .await
                .unwrap_err()
                .code,
            1003
        );
    }
    for mut input in [
        json!({}),
        json!({"query":" "}),
        json!({"query":"z","messageId":"x"}),
        json!({"query":"z","messageId":null}),
        json!({"query":"x","targetSessionId":worker}),
        json!({"messageId":"x","limit":0}),
        json!({"query":"x","limit":6}),
        json!({"query":"x","limit":null}),
        json!({"query":"界".repeat(129)}),
        json!({"messageId":"a".repeat(257)}),
    ] {
        input["sessionId"] = json!(a);
        assert_eq!(rpc(&st, SEARCH, input).await.unwrap_err().code, 1002);
    }
    st.lock()
        .await
        .db
        .conn()
        .execute("UPDATE sessions SET deleted_at=1 WHERE id=?1", [&a])
        .unwrap();
    assert_eq!(
        rpc(&st, SEARCH, json!({"sessionId":a,"query":"private"}))
            .await
            .unwrap_err()
            .code,
        1003
    );
    rpc(
        &st,
        "session.assistant.restart",
        json!({"requestId":"reset","confirmed":true}),
    )
    .await
    .unwrap();
    assert_eq!(
        rpc(&st, SEARCH, json!({"sessionId":b,"messageId":"second-id"}))
            .await
            .unwrap_err()
            .code,
        1003
    );
}

#[tokio::test]
async fn assistant_history_filters_hidden_sources_and_revokes_withdrawn_evidence() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let mut nested = msg("nested", "user", "hidden");
    nested["parentToolCallId"] = json!("task");
    let mut stopped = msg("stopped", "assistant", "hidden");
    stopped["status"] = json!("aborted");
    let mut reply = msg("reply", "assistant", "visible answer");
    reply["thinking"] = json!("hidden");
    for row in [
        msg("system", "system", "hidden"),
        nested,
        msg("tool", "tool", "hidden"),
        stopped,
        msg("user", "user", "visible question"),
        reply,
    ] {
        append(&st, &a, row).await;
    }
    for key in ["system", "nested", "tool", "stopped"] {
        assert_eq!(
            find(&st, &a, json!({"messageId":key})).await,
            json!({"hits":[],"hasMore":false})
        );
    }
    let visible = find(&st, &a, json!({"query":"visible"})).await;
    assert_eq!(visible["hits"].as_array().unwrap().len(), 2);
    assert!(visible["hits"][0].get("before").is_none());
    assert!(visible["hits"][1].get("after").is_none());
    assert!(!visible.to_string().contains("hidden"));
    rpc(
        &st,
        "session.replaceMessages",
        json!({"sessionId":a,"messages":[],"withdrawLastUserId":"user"}),
    )
    .await
    .unwrap();
    for args in [json!({"query":"visible"}), json!({"messageId":"reply"})] {
        assert_eq!(
            find(&st, &a, args).await,
            json!({"hits":[],"hasMore":false})
        );
    }
}

#[tokio::test]
async fn assistant_history_bounds_unicode_and_revalidates_rewritten_text() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let a = create(&st, true).await;
    let content = format!("{}needle{}", "界".repeat(1600), "🙂".repeat(1000));
    for i in 1..=6 {
        append(&st, &a, msg(&format!("row{i}"), "user", &content)).await;
    }
    let page = find(&st, &a, json!({"query":"needle"})).await;
    assert_eq!(page["hasMore"], true);
    assert_eq!(page["hits"].as_array().unwrap().len(), 3);
    let original = &page["hits"][0]["match"];
    assert_eq!(original["messageId"], "row6");
    assert_eq!(original["truncated"], true);
    let text = original["text"].as_str().unwrap();
    assert!(text.chars().count() <= 600 && text.contains("needle"));
    rpc(
        &st,
        "session.replaceMessages",
        json!({"sessionId":a,"messages":[msg("row6","user","corrected")]}),
    )
    .await
    .unwrap();
    let changed = find(&st, &a, json!({"messageId":"row6"})).await;
    assert_ne!(
        original["revision"],
        changed["hits"][0]["match"]["revision"]
    );
    assert_eq!(changed["hits"][0]["match"]["text"], "corrected");
    assert_eq!(
        find(&st, &a, json!({"query":"needle"})).await,
        json!({"hits":[],"hasMore":false})
    );
    std::fs::remove_file(transcripts::transcript_path(dir.path(), &a).unwrap()).unwrap();
    let error = rpc(&st, SEARCH, json!({"sessionId":a,"messageId":"row6"}))
        .await
        .unwrap_err();
    assert_eq!(error.code, 1000);
    assert!(!error.message.contains(&a));
}

#[tokio::test]
async fn assistant_history_skips_aborted_and_collaboration_turns_in_both_directions() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let session = create(&st, true).await;
    append(&st, &session, msg("first", "user", "start")).await;
    for status in ["aborted", "completed"] {
        let turn = sessions::begin_turn(&st.lock().await.db, &session, None, None).unwrap();
        for role in ["user", "assistant"] {
            rpc(
                &st,
                "session.appendMessage",
                json!({"sessionId":session,"turnId":turn,
                "message":msg(&format!("{role}-{status}"),role,"hidden")}),
            )
            .await
            .unwrap();
        }
        let state = st.lock().await;
        sessions::end_turn(&state.db, &turn, status, None, None, false).unwrap();
        if status == "completed" {
            state.db.conn().execute(
                "INSERT INTO session_collaboration_messages(id,plugin_id,source_session_id,source_title,target_session_id,target_title,kind,content,status,idempotency_key,remaining_hops,permission_ceiling,created_at,updated_at,turn_id)
                 VALUES('message','test','worker','worker',?1,'target','completion','hidden','completed','key',1,'ask',1,1,?2)",
                rusqlite::params![session,turn]
            ).unwrap();
        }
    }
    append(&st, &session, msg("last", "user", "end")).await;
    assert_eq!(
        find(&st, &session, json!({"query":"hidden"})).await,
        json!({"hits":[],"hasMore":false})
    );
    let first = find(&st, &session, json!({"messageId":"first"})).await;
    let last = find(&st, &session, json!({"messageId":"last"})).await;
    assert_eq!(first["hits"][0]["after"]["messageId"], "last");
    assert_eq!(last["hits"][0]["before"]["messageId"], "first");
}

#[tokio::test]
async fn assistant_history_reports_incomplete_cold_layout_and_reuses_warm_index() {
    let dir = tempfile::tempdir().unwrap();
    let st = open(dir.path());
    let session = create(&st, true).await;
    append(&st, &session, msg("early", "user", "early")).await;
    append(
        &st,
        &session,
        msg("bulk", "tool", &"x".repeat(16 * 1024 * 1024)),
    )
    .await;
    append(&st, &session, msg("late", "user", "late")).await;
    sessions::invalidate_transcript_layout(&session);
    let partial = find(&st, &session, json!({"query":"early"})).await;
    assert_eq!(partial, json!({"hits":[],"hasMore":true}));
    // Context restoration indexes the same transcript before a real turn.
    sessions::session_layout(&st.lock().await.db, &session).unwrap();
    let warm = find(&st, &session, json!({"messageId":"early"})).await;
    assert_eq!(warm["hits"][0]["match"]["text"], "early");
    assert_eq!(warm["hits"][0]["after"]["text"], "late");
    assert_eq!(warm["hasMore"], false);
}
