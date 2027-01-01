use super::*;

fn parts() -> Value {
    json!([
        { "type": "thinking", "start": 0, "end": 3 },
        { "type": "text", "start": 0, "end": 3 },
        { "type": "hostedSearch", "roundId": "search-1" },
        { "type": "thinking", "start": 3, "end": 5 },
        { "type": "text", "start": 3, "end": 5 }
    ])
}

fn assistant(id: &str) -> UiMessage {
    serde_json::from_value(json!({
        "id": id,
        "role": "assistant",
        "content": "A😀BC",
        "thinking": "想😀好了",
        "createdAt": "2025-05-01T00:00:01Z",
        "assistantParts": parts(),
        "providerReplay": { "blocks": [{ "type": "opaque", "signature": "keep-me" }] },
        "hostedSearch": { "rounds": [{ "id": "search-1", "status": "complete" }] }
    }))
    .unwrap()
}

fn wire_parts(message: &UiMessage) -> Value {
    serde_json::to_value(message).unwrap()["assistantParts"].clone()
}

#[test]
fn assistant_parts_append_read_reopen_and_child_attribution_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let main = assistant("main");
    let mut child = assistant("child");
    child.parent_tool_call_id = Some("task-1".into());
    child.agent_name = Some("researcher".into());
    for message in [&main, &child] {
        append_message(&db, &session.id, message, None).unwrap();
    }
    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert_eq!(records.len(), 2);
    for record in records {
        let blocks = record.blocks.as_array().unwrap();
        assert_eq!(
            blocks
                .iter()
                .find(|block| block["type"] == "assistantParts"),
            Some(&json!({ "type": "assistantParts", "parts": parts() }))
        );
    }
    drop(db);
    let reopened = Database::open(&path).unwrap();
    let detail = get_session(&reopened, &session.id).unwrap().unwrap();
    assert_eq!(detail.messages.len(), 2);
    for message in &detail.messages {
        assert_eq!(wire_parts(message), parts());
        assert_eq!(message.content, main.content);
        assert_eq!(message.thinking, main.thinking);
        assert_eq!(message.provider_replay, main.provider_replay);
        assert_eq!(message.hosted_search, main.hosted_search);
    }
    assert_eq!(
        detail.messages[1].parent_tool_call_id,
        child.parent_tool_call_id
    );
    assert_eq!(detail.messages[1].agent_name, child.agent_name);
    let message = get_session_message(&reopened, &session.id, "child")
        .unwrap()
        .unwrap();
    assert_eq!(wire_parts(&message), parts());
    let context = get_session_context(&reopened, &session.id)
        .unwrap()
        .unwrap();
    assert!(context
        .messages
        .iter()
        .all(|message| wire_parts(message) == parts()));
}

#[test]
fn assistant_parts_legacy_absence_and_non_assistant_rows() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    for role in ["user", "tool"] {
        let mut message = assistant(role);
        message.role = role.into();
        append_message(&db, &session.id, &message, None).unwrap();
        let (mut record, _) = ui_to_record(&message);
        assert!(record
            .blocks
            .as_array()
            .unwrap()
            .iter()
            .all(|block| block["type"] != "assistantParts"));
        // Even a hand-written non-assistant JSONL row must not expose these parts.
        record.blocks.as_array_mut().unwrap().push(json!({
            "type": "assistantParts", "parts": parts()
        }));
        assert!(wire_parts(&record_to_ui(record)).is_null());
        let stored = get_session_message(&db, &session.id, role)
            .unwrap()
            .unwrap();
        assert!(wire_parts(&stored).is_null());
    }
    let legacy: UiMessage = serde_json::from_value(json!({
        "id": "legacy", "role": "assistant", "content": "old answer",
        "createdAt": "2025-05-01T00:00:01Z"
    }))
    .unwrap();
    assert!(serde_json::to_value(&legacy)
        .unwrap()
        .get("assistantParts")
        .is_none());
    append_message(&db, &session.id, &legacy, None).unwrap();
    let stored = get_session_message(&db, &session.id, "legacy")
        .unwrap()
        .unwrap();
    assert!(serde_json::to_value(&stored)
        .unwrap()
        .get("assistantParts")
        .is_none());
}

#[test]
fn assistant_parts_display_preserves_intact_ranges_but_drops_clipped_ranges() {
    let message = assistant("display");
    let record = ui_to_record(&message).0;
    let intact = record_to_ui_for_display(record.clone(), 128);
    assert_eq!(wire_parts(&intact), parts());
    assert!(intact.provider_replay.is_none());
    assert!(!intact.display_truncated);
    let clipped = record_to_ui_for_display(record.clone(), 2);
    assert!(clipped.display_truncated);
    assert!(wire_parts(&clipped).is_null());
    let mut long = message.clone();
    long.content = "x".repeat(10_000);
    let (strict, size) = fit_strict_message(long, 1_024);
    assert!(strict.display_truncated);
    assert!(size <= 1_024);
    assert!(wire_parts(&strict).is_null());
    // Search focus temporarily removes text before restoring the lossless body.
    let focused = record_to_ui_with_options(
        record,
        &SessionReadOptions {
            content_limit: Some(128),
            message_around: Some("display".into()),
            ..Default::default()
        },
    );
    assert_eq!(focused.content, message.content);
    assert_eq!(wire_parts(&focused), parts());
}

#[test]
fn assistant_parts_text_edit_does_not_retain_previous_ranges() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let original = assistant("edit");
    append_message(&db, &session.id, &original, None).unwrap();
    let edited: UiMessage = serde_json::from_value(json!({
        "id": "edit", "role": "assistant", "content": "edited answer",
        "createdAt": original.created_at
    }))
    .unwrap();
    replace_messages(&db, &session.id, &[edited]).unwrap();
    let stored = get_session_message(&db, &session.id, "edit")
        .unwrap()
        .unwrap();
    assert_eq!(stored.content, "edited answer");
    assert!(wire_parts(&stored).is_null());
}

fn legacy_assistant() -> UiMessage {
    serde_json::from_value(json!({
        "id": "legacy-ordered", "role": "assistant", "content": "A😀BC",
        "thinking": "想😀\n\n好了", "createdAt": "2025-05-01T00:00:01Z",
        "providerReplay": {
            "version": 1, "api": "anthropic-messages", "providerId": "anthropic",
            "model": "claude-test", "content": [
                { "type": "thinking", "thinking": "想😀", "thinkingSignature": "private-signature" },
                { "type": "text", "text": "A😀", "textSignature": "private-signature" },
                { "type": "hostedSearch", "phase": "server_tool_use", "blockId": "srv-1",
                  "name": "web_search", "wire": { "input": { "query": "test" }, "secret": "private-wire" } },
                { "type": "thinking", "thinking": "好了", "thinkingSignature": "private-signature" },
                { "type": "hostedSearch", "phase": "web_search_tool_result", "blockId": "srv-1",
                  "wire": { "content": [], "secret": "private-wire" } },
                { "type": "text", "text": "BC" }
            ]
        },
        "hostedSearch": { "status": "completed", "rounds": [
            { "id": "srv-1", "status": "completed", "query": "test", "sources": [] }
        ] }
    })).unwrap()
}

fn legacy_parts() -> Value {
    json!([
        { "type": "thinking", "start": 0, "end": 3 },
        { "type": "text", "start": 0, "end": 3 },
        { "type": "hostedSearch", "roundId": "srv-1" },
        { "type": "thinking", "start": 5, "end": 7 },
        { "type": "text", "start": 3, "end": 5 }
    ])
}

#[test]
fn assistant_parts_legacy_display_recovers_safe_order_across_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pi.sqlite");
    let db = Database::open(&path).unwrap();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let user: UiMessage = serde_json::from_value(json!({
        "id": "question", "role": "user", "content": "search",
        "createdAt": "2025-05-01T00:00:00Z"
    }))
    .unwrap();
    let original = legacy_assistant();
    append_message(&db, &session.id, &user, None).unwrap();
    append_message(&db, &session.id, &original, None).unwrap();
    for db in [&db, &Database::open(&path).unwrap()] {
        for options in [
            SessionReadOptions {
                content_limit: Some(1_024),
                ..Default::default()
            },
            SessionReadOptions {
                content_limit: Some(1_024),
                message_limit: Some(10),
                strict_history: true,
                ..Default::default()
            },
            SessionReadOptions {
                content_limit: Some(1_024),
                message_around: Some(original.id.clone()),
                ..Default::default()
            },
        ] {
            let page = get_session_for_display(db, &session.id, options)
                .unwrap()
                .unwrap();
            let message = page
                .messages
                .iter()
                .find(|message| message.id == original.id)
                .unwrap();
            assert_eq!(wire_parts(message), legacy_parts());
            assert_eq!(message.content, original.content);
            assert_eq!(message.thinking, original.thinking);
            assert!(!message.display_truncated);
            assert!(message.provider_replay.is_none());
            let wire = serde_json::to_string(message).unwrap();
            assert!(!wire.contains("private-signature"));
            assert!(!wire.contains("private-wire"));
        }
    }
    // Recovery is an ephemeral display projection, not a migration or replay rewrite.
    let canonical = get_session_message(&db, &session.id, &original.id)
        .unwrap()
        .unwrap();
    assert!(wire_parts(&canonical).is_null());
    assert_eq!(canonical.provider_replay, original.provider_replay);
    let records = transcripts::read_transcript(db.data_dir(), &session.id).unwrap();
    assert!(records.iter().all(|record| record
        .blocks
        .as_array()
        .unwrap()
        .iter()
        .all(|block| block["type"] != "assistantParts")));
}

#[test]
fn assistant_parts_legacy_responses_uses_only_persisted_round_ids() {
    let mut message = legacy_assistant();
    message.thinking = None;
    message.provider_replay = Some(json!({
        "version": 1, "api": "openai-responses", "providerId": "openai", "model": "gpt-test",
        "content": [
            { "type": "text", "text": "A😀" },
            { "type": "hostedSearch", "phase": "web_search_call", "blockId": "ws-1" },
            { "type": "text", "text": "B" },
            { "type": "hostedSearch", "phase": "web_search_call" },
            { "type": "text", "text": "C" }
        ]
    }));
    message.hosted_search = Some(json!({ "status": "completed", "rounds": [
        { "id": "ws-1", "status": "completed", "sources": [] },
        { "id": "anon-3", "status": "completed", "sources": [] }
    ] }));
    let display = record_to_ui_for_display(ui_to_record(&message).0, 1_024);
    assert_eq!(
        wire_parts(&display),
        json!([
            { "type": "text", "start": 0, "end": 3 },
            { "type": "hostedSearch", "roundId": "ws-1" },
            { "type": "text", "start": 3, "end": 4 },
            { "type": "hostedSearch", "roundId": "anon-3" },
            { "type": "text", "start": 4, "end": 5 }
        ])
    );
    assert!(display.provider_replay.is_none());
    message.hosted_search.as_mut().unwrap()["rounds"][1]["id"] = json!("anon-4");
    assert!(wire_parts(&record_to_ui_for_display(ui_to_record(&message).0, 1_024)).is_null());
}

#[test]
fn assistant_parts_legacy_ambiguous_or_stale_replay_keeps_fallback() {
    let original = serde_json::to_value(legacy_assistant()).unwrap();
    let mut cases = Vec::new();
    let mut changed = original.clone();
    changed["content"] = json!("edited");
    cases.push(changed);
    let mut changed = original.clone();
    changed["thinking"] = json!("edited");
    cases.push(changed);
    let mut changed = original.clone();
    changed["providerReplay"]["version"] = json!(2);
    cases.push(changed);
    let mut changed = original.clone();
    changed["providerReplay"]["content"] = Value::Null;
    cases.push(changed);
    let mut changed = original.clone();
    changed["providerReplay"] = Value::Null;
    cases.push(changed);
    let mut changed = original.clone();
    changed["hostedSearch"]["rounds"][0]["id"] = json!("unrelated");
    cases.push(changed);
    let mut changed = original.clone();
    changed["hostedSearch"]["rounds"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "missing" }));
    cases.push(changed);
    let mut changed = original.clone();
    changed["hostedSearch"]["rounds"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "srv-1" }));
    cases.push(changed);
    let mut changed = original.clone();
    changed["providerReplay"]["content"][4]["blockId"] = json!("unknown-result");
    cases.push(changed);
    let mut changed = original.clone();
    changed["providerReplay"]["content"][2]["phase"] = json!("future-phase");
    cases.push(changed);
    for (index, value) in cases.into_iter().enumerate() {
        let message: UiMessage = serde_json::from_value(value).unwrap();
        let display = record_to_ui_for_display(ui_to_record(&message).0, 1_024);
        assert!(wire_parts(&display).is_null(), "case {index}");
        assert!(display.provider_replay.is_none(), "case {index}");
        assert_eq!(display.content, message.content, "case {index}");
        assert_eq!(display.thinking, message.thinking, "case {index}");
    }
    let clipped = record_to_ui_for_display(ui_to_record(&legacy_assistant()).0, 2);
    assert!(clipped.display_truncated);
    assert!(wire_parts(&clipped).is_null());
}
