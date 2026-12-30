use super::*;

fn fixture() -> (tempfile::TempDir, Database, SessionSummary) {
    let root = std::env::var_os("PI_SCRATCH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = tempfile::tempdir_in(root).unwrap();
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let source = create_session_with_options(
        &db,
        SessionCreateOptions {
            title: Some("Source".into()),
            provider_id: Some("provider".into()),
            model_id: Some("model".into()),
            thinking_level: Some("high".into()),
            permission_mode: Some("auto".into()),
            fast_mode: true,
            ..Default::default()
        },
    )
    .unwrap();
    (dir, db, source)
}

fn message(id: &str, role: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id, "role": role, "content": id, "createdAt": "2026-12-29T00:00:00Z"
    }))
    .unwrap()
}

fn append(db: &Database, source: &SessionSummary, turn: &str, id: &str, role: &str) {
    append_message(db, &source.id, &message(id, role), Some(turn)).unwrap();
}

fn completed_turn(db: &Database, source: &SessionSummary) -> String {
    let turn = begin_turn(db, &source.id, None, None).unwrap();
    append(db, source, &turn, "prompt", "user");
    append(db, source, &turn, "early-answer", "assistant");
    // Steering is still in the same Host turn, not a new user-role boundary.
    let mut steering = message("steering", "user");
    steering.steering = Some(true);
    append_message(db, &source.id, &steering, Some(&turn)).unwrap();
    append(db, source, &turn, "final-answer", "assistant");
    end_turn(db, &turn, "completed", None, None, false).unwrap();
    turn
}

fn parent(source: &SessionSummary) -> Value {
    json!({"sessionId": source.id, "messageId": "early-answer", "question": "Why?"})
}

fn side_ask(db: &Database, source: &SessionSummary, anchor: Option<&str>) -> ForkSessionResult {
    fork_session_through_with_side_ask(db, &source.id, None, anchor, Some(&parent(source))).unwrap()
}

fn created(result: ForkSessionResult) -> Box<SessionDetail> {
    match result {
        ForkSessionResult::Created(child) => child,
        ForkSessionResult::Busy => panic!("expected completed-turn snapshot, got Busy"),
        ForkSessionResult::NotFound => panic!("expected completed-turn snapshot, got NotFound"),
    }
}

fn contents(child: &SessionDetail) -> Vec<&str> {
    child
        .messages
        .iter()
        .map(|message| message.content.as_str())
        .collect()
}

#[test]
fn side_ask_historical_turn_succeeds_while_later_turn_runs_and_stays_immutable() {
    let (dir, db, source) = fixture();
    completed_turn(&db, &source);
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &running, "later-prompt", "user");
    let mut partial = message("persisted-partial", "assistant");
    partial.status = Some("streaming".into());
    append_message(&db, &source.id, &partial, Some(&running)).unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &source.id).unwrap();
    let before = std::fs::read(&path).unwrap();
    let child = created(side_ask(&db, &source, Some("early-answer")));
    assert_eq!(
        contents(&child),
        ["prompt", "early-answer", "steering", "final-answer"]
    );
    assert_eq!(child.summary.provider_id, source.provider_id);
    assert_eq!(child.summary.model_id, source.model_id);
    assert_eq!(child.summary.thinking_level, source.thinking_level);
    assert_eq!(child.summary.permission_mode, source.permission_mode);
    assert_eq!(child.summary.fast_mode, source.fast_mode);
    assert_eq!(child.summary.side_ask_parent, Some(parent(&source)));
    assert!(session_has_running_turn(&db, &source.id).unwrap());
    assert!(!session_has_running_turn(&db, &child.summary.id).unwrap());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    append(&db, &source, &running, "later-final", "assistant");
    end_turn(&db, &running, "completed", None, None, false).unwrap();
    let saved = get_session(&db, &child.summary.id).unwrap().unwrap();
    assert_eq!(contents(&saved), contents(&child));
    drop(db);
    let reopened = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let saved = get_session(&reopened, &child.summary.id).unwrap().unwrap();
    assert_eq!(contents(&saved), contents(&child));
}

#[test]
fn side_ask_idle_anchor_expands_to_turn_end_but_ordinary_fork_does_not() {
    let (_dir, db, source) = fixture();
    completed_turn(&db, &source);
    let later = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &later, "later", "user");
    end_turn(&db, &later, "completed", None, None, false).unwrap();
    for anchor in ["prompt", "early-answer", "steering", "final-answer"] {
        let child = created(side_ask(&db, &source, Some(anchor)));
        assert_eq!(
            contents(&child),
            ["prompt", "early-answer", "steering", "final-answer"]
        );
    }
    let ordinary =
        created(fork_session_through(&db, &source.id, None, Some("early-answer")).unwrap());
    assert_eq!(contents(&ordinary), ["prompt", "early-answer"]);
    let whole = created(fork_session_through(&db, &source.id, None, None).unwrap());
    assert_eq!(whole.messages.len(), 5);
}

#[test]
fn side_ask_rejects_every_running_turn_anchor_including_earlier_assistant() {
    let (_dir, db, source) = fixture();
    completed_turn(&db, &source);
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    for (id, role) in [
        ("current-prompt", "user"),
        ("earlier-assistant", "assistant"),
        ("current-tool", "tool"),
        ("current-steering", "user"),
        ("current-partial", "assistant"),
    ] {
        append(&db, &source, &running, id, role);
    }
    let count = session_count(&db).unwrap();
    for anchor in [
        "current-prompt",
        "earlier-assistant",
        "current-tool",
        "current-steering",
        "current-partial",
    ] {
        assert!(matches!(
            side_ask(&db, &source, Some(anchor)),
            ForkSessionResult::Busy
        ));
    }
    assert!(matches!(
        side_ask(&db, &source, None),
        ForkSessionResult::Busy
    ));
    assert!(matches!(
        side_ask(&db, &source, Some("  ")),
        ForkSessionResult::Busy
    ));
    assert!(matches!(
        fork_session_through(&db, &source.id, None, Some("early-answer")).unwrap(),
        ForkSessionResult::Busy
    ));
    assert!(matches!(
        fork_session_through(&db, &source.id, None, None).unwrap(),
        ForkSessionResult::Busy
    ));
    assert!(matches!(
        fork_session_through_with_side_ask(
            &db,
            &source.id,
            None,
            Some("early-answer"),
            Some(&Value::Null)
        )
        .unwrap(),
        ForkSessionResult::Busy
    ));
    assert_eq!(session_count(&db).unwrap(), count);
}

#[test]
fn side_ask_rejects_missing_blank_unowned_and_noncompleted_anchors_without_children() {
    let (_dir, db, source) = fixture();
    append_message(&db, &source.id, &message("unowned", "assistant"), None).unwrap();
    assert!(matches!(
        side_ask(&db, &source, Some("unowned")),
        ForkSessionResult::Busy
    ));
    for anchor in ["missing", "", "  "] {
        assert!(matches!(
            side_ask(&db, &source, Some(anchor)),
            ForkSessionResult::NotFound
        ));
    }
    for status in ["aborted", "error"] {
        let turn = begin_turn(&db, &source.id, None, None).unwrap();
        append(&db, &source, &turn, status, "assistant");
        end_turn(&db, &turn, status, None, None, false).unwrap();
        assert!(matches!(
            side_ask(&db, &source, Some(status)),
            ForkSessionResult::Busy
        ));
    }
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    assert!(matches!(
        side_ask(&db, &source, Some("missing")),
        ForkSessionResult::NotFound
    ));
    assert!(matches!(
        fork_session_through_with_side_ask(
            &db,
            "missing",
            None,
            Some("unowned"),
            Some(&parent(&source))
        )
        .unwrap(),
        ForkSessionResult::NotFound
    ));
    assert_eq!(session_count(&db).unwrap(), 1);
    end_turn(&db, &running, "completed", None, None, false).unwrap();
}

#[test]
fn side_ask_completed_status_does_not_authorize_unsettled_transcript() {
    let (_dir, db, source) = fixture();
    let turn = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &turn, "answer", "assistant");
    let mut partial = message("pending-final", "assistant");
    partial.status = Some("streaming".into());
    append_message(&db, &source.id, &partial, Some(&turn)).unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(matches!(
        side_ask(&db, &source, Some("answer")),
        ForkSessionResult::Busy
    ));
    partial.status = Some("complete".into());
    append_message(&db, &source.id, &partial, Some(&turn)).unwrap();
    let child = created(side_ask(&db, &source, Some("answer")));
    assert_eq!(contents(&child), ["answer", "pending-final"]);
}

#[test]
fn side_ask_copies_tool_balanced_turn_and_remaps_only_prefix_compactions() {
    let (_dir, db, source) = fixture();
    let turn = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &turn, "prompt", "user");
    append(&db, &source, &turn, "early-answer", "assistant");
    let mut tool = message("tool-result", "tool");
    tool.tool_name = Some("Read".into());
    tool.tool_call_id = Some("source-call".into());
    tool.tool_status = Some("success".into());
    tool.tool_args = Some(json!({"path": "fixture.txt"}));
    tool.tool_result = Some(json!({"text": "fixture"}));
    append_message(&db, &source.id, &tool, Some(&turn)).unwrap();
    append(&db, &source, &turn, "final-answer", "assistant");
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let mut cp: CompactionRecord = serde_json::from_value(json!({
        "id":"checkpoint", "summary":"prefix only", "firstKeptMessageId":"prompt",
        "throughMessageId":"final-answer", "tokensBefore":100,
        "retainedTail":[{"toolCallId":"source-call"}],
        "details":{"presentation":{"id":"checkpoint", "throughMessageId":"final-answer"}},
        "createdAt":"2026-12-29T00:00:00Z"
    }))
    .unwrap();
    append_compaction(&db, &source.id, &cp).unwrap();
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &running, "later", "user");
    cp.id = "later-checkpoint".into();
    cp.through_message_id = "later".into();
    append_compaction(&db, &source.id, &cp).unwrap();
    let child = created(side_ask(&db, &source, Some("early-answer")));
    assert_eq!(
        contents(&child),
        ["prompt", "early-answer", "tool-result", "final-answer"]
    );
    assert_eq!(child.compactions.len(), 1);
    let copied = &child.compactions[0];
    assert_eq!(copied.through_message_id, child.messages[3].id);
    assert_eq!(
        copied.first_kept_message_id.as_deref(),
        Some(child.messages[0].id.as_str())
    );
    assert_ne!(copied.id, "checkpoint");
    assert_eq!(
        copied.details.as_ref().unwrap()["presentation"]["throughMessageId"],
        child.messages[3].id
    );
    let call = child.messages[2].tool_call_id.as_ref().unwrap();
    assert_ne!(call, "source-call");
    assert_eq!(
        copied.retained_tail.as_ref().unwrap()[0]["toolCallId"],
        *call
    );
    assert_eq!(child.messages[2].tool_result, tool.tool_result);
    for (original, copied) in ["prompt", "early-answer", "tool-result", "final-answer"]
        .iter()
        .zip(&child.messages)
    {
        assert_ne!(*original, copied.id);
    }
    let durable =
        transcripts::read_transcript_with_compactions(db.data_dir(), &child.summary.id).unwrap();
    assert_eq!(durable.messages.len(), 4);
    assert_eq!(durable.compactions.len(), 1);
}

#[test]
fn side_ask_historical_fork_rolls_back_file_and_index_failure() {
    let (_dir, db, source) = fixture();
    completed_turn(&db, &source);
    begin_turn(&db, &source.id, None, None).unwrap();
    let source_path = transcripts::transcript_path(db.data_dir(), &source.id).unwrap();
    let files = || {
        let mut paths: Vec<_> = std::fs::read_dir(source_path.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        paths.sort();
        paths
    };
    let before_files = files();
    let before = std::fs::read(&source_path).unwrap();
    db.conn()
        .execute_batch(
            "CREATE TEMP TRIGGER fail_side_ask BEFORE INSERT ON messages
        WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'injected fork failure'); END;",
        )
        .unwrap();
    assert!(fork_session_through_with_side_ask(
        &db,
        &source.id,
        None,
        Some("early-answer"),
        Some(&parent(&source))
    )
    .is_err());
    assert_eq!(session_count(&db).unwrap(), 1);
    assert_eq!(files(), before_files);
    assert_eq!(std::fs::read(&source_path).unwrap(), before);
}

#[test]
fn side_ask_rejects_unknown_lifecycle_incomplete_index_and_interleaved_turns() {
    let (_dir, db, source) = fixture();
    let turn = completed_turn(&db, &source);
    for (status, ended) in [("completed", None), ("unknown", Some(1))] {
        db.conn()
            .execute(
                "UPDATE turns SET status=?2, ended_at=?3 WHERE id=?1",
                params![turn, status, ended],
            )
            .unwrap();
        assert!(matches!(
            side_ask(&db, &source, Some("early-answer")),
            ForkSessionResult::Busy
        ));
    }
    db.conn()
        .execute(
            "UPDATE turns SET status='completed', ended_at=1 WHERE id=?1",
            params![turn],
        )
        .unwrap();
    // The canonical file alone cannot establish Host ownership.
    db.conn()
        .execute("DELETE FROM messages WHERE id='final-answer'", [])
        .unwrap();
    assert!(matches!(
        side_ask(&db, &source, Some("early-answer")),
        ForkSessionResult::Busy
    ));
    let (record, text) = ui_to_record(&message("final-answer", "assistant"));
    insert_index_row(
        db.conn(),
        &source.id,
        3,
        Some(&turn),
        &record,
        text.as_deref(),
    )
    .unwrap();
    let later = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &later, "current", "user");
    // Late output owned by the old turn must not pull an intervening live turn
    // into an expanded snapshot, even though the selected turn completed.
    append(&db, &source, &turn, "late-old-output", "assistant");
    assert!(matches!(
        side_ask(&db, &source, Some("early-answer")),
        ForkSessionResult::Busy
    ));
    assert_eq!(session_count(&db).unwrap(), 1);
}

#[test]
fn side_ask_rejects_completed_turn_with_unindexed_inflight_reply() {
    let (_dir, db, source) = fixture();
    let turn = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &turn, "answer", "assistant");
    let mut partial = message("pending-unindexed", "assistant");
    partial.status = Some("streaming".into());
    save_inflight_message(&db, &source.id, Some(&turn), &partial).unwrap();
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    assert!(matches!(
        side_ask(&db, &source, Some("answer")),
        ForkSessionResult::Busy
    ));
    assert_eq!(session_count(&db).unwrap(), 1);
}

#[test]
fn side_ask_paged_response_remaps_anchor_without_truncating_durable_turn() {
    let (_dir, db, source) = fixture();
    completed_turn(&db, &source);
    let running = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &running, "later", "user");
    let options = SessionReadOptions {
        message_around: Some("early-answer".into()),
        conversation_limit: Some(1),
        ..Default::default()
    };
    let child = created(
        fork_session_through_with_side_ask_options(
            &db,
            &source.id,
            None,
            Some("early-answer"),
            Some(&parent(&source)),
            Some(options),
        )
        .unwrap(),
    );
    assert!(child
        .messages
        .iter()
        .any(|message| message.content == "early-answer" && message.id != "early-answer"));
    let durable = transcripts::read_transcript(db.data_dir(), &child.summary.id).unwrap();
    assert_eq!(durable.len(), 4);
    assert!(durable.iter().all(|record| record.id != "later"));
    let count = session_count(&db).unwrap();
    let invalid = SessionReadOptions {
        message_around: Some("later".into()),
        ..Default::default()
    };
    assert!(matches!(
        fork_session_through_with_side_ask_options(
            &db,
            &source.id,
            None,
            Some("early-answer"),
            Some(&parent(&source)),
            Some(invalid)
        )
        .unwrap(),
        ForkSessionResult::NotFound
    ));
    assert_eq!(session_count(&db).unwrap(), count);
}

#[path = "side_ask_fork_tests/display.rs"]
mod display;
