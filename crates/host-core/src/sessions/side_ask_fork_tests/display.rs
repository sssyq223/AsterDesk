use super::*;

fn display_options() -> Vec<SessionReadOptions> {
    vec![
        SessionReadOptions::default(),
        SessionReadOptions {
            conversation_limit: Some(1),
            ..Default::default()
        },
        SessionReadOptions {
            message_limit: Some(2),
            ..Default::default()
        },
        SessionReadOptions {
            message_limit: Some(2),
            strict_history: true,
            ..Default::default()
        },
    ]
}

#[test]
fn side_ask_display_empty_without_question_keeps_remapped_tool_snapshot_for_context() {
    let (_dir, db, source) = fixture();
    let turn = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &turn, "prompt", "user");
    append(&db, &source, &turn, "early-answer", "assistant");
    let mut tool = message("tool-result", "tool");
    tool.tool_name = Some("Read".into());
    tool.tool_call_id = Some("parent-call".into());
    tool.tool_status = Some("success".into());
    tool.tool_args = Some(json!({"path":"fixture.txt"}));
    tool.tool_result = Some(json!({"text":"complete result"}));
    append_message(&db, &source.id, &tool, Some(&turn)).unwrap();
    append(&db, &source, &turn, "final-answer", "assistant");
    end_turn(&db, &turn, "completed", None, None, false).unwrap();
    let cp: CompactionRecord = serde_json::from_value(json!({
        "id":"parent-checkpoint", "summary":"inherited summary",
        "throughMessageId":"final-answer", "firstKeptMessageId":"prompt",
        "tokensBefore":100, "createdAt":"2026-12-29T00:00:00Z"
    }))
    .unwrap();
    transcripts::append_compaction(db.data_dir(), &source.id, &source.created_at, &cp).unwrap();
    invalidate_transcript_layout(&source.id);
    let metadata = json!({"sessionId":source.id,"messageId":"early-answer"});
    let child = created(
        fork_session_through_with_side_ask(
            &db,
            &source.id,
            None,
            Some("early-answer"),
            Some(&metadata),
        )
        .unwrap(),
    );
    assert_eq!(
        contents(&child),
        ["prompt", "early-answer", "tool-result", "final-answer"]
    );
    assert!(child.messages.iter().all(|m| ![
        "prompt",
        "early-answer",
        "tool-result",
        "final-answer"
    ]
    .contains(&m.id.as_str())));
    assert_ne!(
        child.messages[2].tool_call_id.as_deref(),
        Some("parent-call")
    );
    for options in display_options() {
        let page = get_session_for_display(&db, &child.summary.id, options)
            .unwrap()
            .unwrap();
        assert!(
            page.messages.is_empty(),
            "new child must not display its inherited snapshot"
        );
        assert_eq!(page.message_start, Some(4));
        assert_eq!(page.message_end, Some(4));
        assert_eq!(page.has_more_before, Some(false));
        assert_eq!(page.has_more_after, Some(false));
        assert!(page.history_turns.is_empty());
        assert!(page.compactions.is_empty());
        assert!(page.compaction.is_none());
    }
    let canonical = get_session(&db, &child.summary.id).unwrap().unwrap();
    let context = get_session_context(&db, &child.summary.id)
        .unwrap()
        .unwrap();
    assert_eq!(contents(&canonical), contents(&child));
    assert_eq!(contents(&context), contents(&child));
    assert_eq!(canonical.compactions.len(), 1);
    assert_eq!(context.compactions.len(), 1);
    assert_eq!(
        canonical.messages[2].tool_result,
        Some(json!({"text":"complete result"}))
    );
    assert_eq!(
        contents(
            &get_session_for_display(&db, &source.id, SessionReadOptions::default())
                .unwrap()
                .unwrap()
        ),
        contents(&get_session(&db, &source.id).unwrap().unwrap())
    );
}

#[test]
fn side_ask_display_send_reload_and_all_pagination_preserve_unowned_suffix() {
    let (dir, db, source) = fixture();
    completed_turn(&db, &source);
    let metadata = json!({"sessionId":source.id,"messageId":"early-answer","question":""});
    let child = created(
        fork_session_through_with_side_ask(
            &db,
            &source.id,
            None,
            Some("early-answer"),
            Some(&metadata),
        )
        .unwrap(),
    );
    assert_eq!(
        child.summary.side_ask_parent.as_ref().unwrap()["question"],
        ""
    );
    assert!(
        get_session_for_display(&db, &child.summary.id, SessionReadOptions::default())
            .unwrap()
            .unwrap()
            .messages
            .is_empty()
    );
    // Old persisted children have only SideAsk provenance plus durable turn ownership.
    // An unowned prefix is hidden; an unowned suffix is not filtered out.
    append_message(
        &db,
        &child.summary.id,
        &message("prefix-note", "system"),
        None,
    )
    .unwrap();
    let first = begin_turn(&db, &child.summary.id, None, None).unwrap();
    append(&db, &child.summary, &first, "child-question", "user");
    append(&db, &child.summary, &first, "child-answer", "assistant");
    end_turn(&db, &first, "completed", None, None, false).unwrap();
    append_message(
        &db,
        &child.summary.id,
        &message("unowned-tail", "assistant"),
        None,
    )
    .unwrap();
    let second = begin_turn(&db, &child.summary.id, None, None).unwrap();
    append(&db, &child.summary, &second, "next-question", "user");
    append(&db, &child.summary, &second, "next-answer", "assistant");
    end_turn(&db, &second, "completed", None, None, false).unwrap();
    let child_cp: CompactionRecord = serde_json::from_value(json!({
        "id":"child-checkpoint", "summary":"child summary", "throughMessageId":"child-answer",
        "tokensBefore":100, "createdAt":"2026-12-29T00:00:00Z"
    }))
    .unwrap();
    transcripts::append_compaction(
        db.data_dir(),
        &child.summary.id,
        &child.summary.created_at,
        &child_cp,
    )
    .unwrap();
    invalidate_transcript_layout(&child.summary.id);
    let before = get_session_for_display(&db, &child.summary.id, SessionReadOptions::default())
        .unwrap()
        .unwrap();
    drop(db);
    invalidate_transcript_layout(&child.summary.id);
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let expected = [
        "child-question",
        "child-answer",
        "unowned-tail",
        "next-question",
        "next-answer",
    ];
    assert_eq!(contents(&before), expected);
    let listed = list_sessions(&db)
        .unwrap()
        .into_iter()
        .find(|session| session.id == child.summary.id)
        .unwrap();
    assert_eq!(
        listed.side_ask_parent.as_ref().unwrap()["question"],
        "child-question"
    );
    for mut options in display_options() {
        let mut pages = Vec::new();
        for _ in 0..10 {
            let page = get_session_for_display(&db, &child.summary.id, options.clone())
                .unwrap()
                .unwrap();
            assert!(page
                .history_turns
                .iter()
                .filter_map(|t| t.request.as_ref())
                .all(|r| expected.contains(&r.content.as_str())));
            assert_eq!(
                page.compactions
                    .iter()
                    .map(|c| c.id.as_str())
                    .collect::<Vec<_>>(),
                if options.strict_history {
                    vec![]
                } else {
                    vec!["child-checkpoint"]
                }
            );
            let more = page.has_more_before == Some(true);
            let start = page.message_start.unwrap();
            assert!(start >= 5);
            if let Some(previous) = options.message_before {
                assert!(start < previous);
            }
            pages.push(page.messages);
            if !more {
                assert_eq!(start, 5);
                break;
            }
            options.message_before = Some(start);
        }
        pages.reverse();
        let rows = pages
            .into_iter()
            .flatten()
            .map(|m| m.content)
            .collect::<Vec<_>>();
        assert_eq!(rows, expected);
    }
    for options in display_options() {
        let inherited = SessionReadOptions {
            message_around: Some(child.messages[1].id.clone()),
            ..options.clone()
        };
        assert!(get_session_for_display(&db, &child.summary.id, inherited)
            .unwrap()
            .is_none());
        if options.message_limit.is_some() || options.conversation_limit.is_some() {
            let empty = get_session_for_display(
                &db,
                &child.summary.id,
                SessionReadOptions {
                    message_before: Some(0),
                    ..options
                },
            )
            .unwrap()
            .unwrap();
            assert!(empty.messages.is_empty());
            assert_eq!(empty.message_start, Some(5));
            assert_eq!(empty.has_more_before, Some(false));
        }
    }
    assert_eq!(
        get_session(&db, &child.summary.id)
            .unwrap()
            .unwrap()
            .messages
            .len(),
        10
    );
}

#[test]
fn side_ask_display_first_owned_nonuser_row_does_not_reuse_inherited_request() {
    let (_dir, db, source) = fixture();
    completed_turn(&db, &source);
    let child = created(side_ask(&db, &source, Some("early-answer")));
    let turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
    append(
        &db,
        &child.summary,
        &turn,
        "child-owned-answer",
        "assistant",
    );
    append_message(
        &db,
        &child.summary.id,
        &message("after-owned", "system"),
        None,
    )
    .unwrap();
    for options in display_options() {
        let page = get_session_for_display(&db, &child.summary.id, options)
            .unwrap()
            .unwrap();
        assert_eq!(contents(&page), ["child-owned-answer", "after-owned"]);
        assert!(page.history_turns.iter().all(|turn| turn.request.is_none()));
    }
}

#[test]
fn side_ask_display_new_children_start_agent_without_parent_or_ordinary_fork_changes() {
    for mode in ["plan", "goal"] {
        let (_dir, db, source) = fixture();
        configure_session(&db, &source.id, mode, None, None).unwrap();
        completed_turn(&db, &source);
        let parent_slot = crate::plans::task_slot::read(db.conn(), &source.id).unwrap();
        for options in [
            None,
            Some(SessionReadOptions {
                message_limit: Some(2),
                ..Default::default()
            }),
        ] {
            let child = created(
                fork_session_through_with_side_ask_options(
                    &db,
                    &source.id,
                    None,
                    Some("early-answer"),
                    Some(&parent(&source)),
                    options,
                )
                .unwrap(),
            );
            assert_eq!(child.summary.mode, "agent");
            assert!(crate::plans::task_slot::read(db.conn(), &child.summary.id)
                .unwrap()
                .is_none());
            assert_eq!(child.summary.provider_id, source.provider_id);
            assert_eq!(child.summary.permission_mode, source.permission_mode);
            assert_eq!(child.summary.thinking_level, source.thinking_level);
            assert_eq!(child.summary.fast_mode, source.fast_mode);
        }
        assert_eq!(
            get_session_summary(&db, &source.id).unwrap().unwrap().mode,
            mode
        );
        assert_eq!(
            crate::plans::task_slot::read(db.conn(), &source.id).unwrap(),
            parent_slot
        );
        let ordinary = created(fork_session_through(&db, &source.id, None, None).unwrap());
        assert_eq!(ordinary.summary.mode, mode);
        assert!(
            crate::plans::task_slot::read(db.conn(), &ordinary.summary.id)
                .unwrap()
                .is_some()
        );
    }
}

#[test]
fn side_ask_display_preserves_existing_child_mode_and_pending_plan_approval() {
    let (dir, db, source) = fixture();
    completed_turn(&db, &source);
    let child = created(side_ask(&db, &source, Some("early-answer")));
    configure_session(&db, &child.summary.id, "plan", None, None).unwrap();
    let turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
    append(&db, &child.summary, &turn, "plan-question", "user");
    let root = dir.path().join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    let proposal = crate::plans::PlanManager
        .submit(
            &db,
            crate::plans::PlanSubmitParams {
                workspace_root: &root,
                session_id: &child.summary.id,
                turn_id: &turn,
                tool_call_id: "plan-call",
                kind: "plan",
                title: "Child plan",
                markdown: "body",
                question: "Approve?",
            },
        )
        .unwrap();
    let slot = crate::plans::task_slot::read(db.conn(), &child.summary.id).unwrap();
    for options in display_options() {
        let page = get_session_for_display(&db, &child.summary.id, options)
            .unwrap()
            .unwrap();
        assert_eq!(page.summary.mode, "plan");
        assert_eq!(contents(&page), ["plan-question"]);
        let pending = crate::plans::PlanManager
            .pending_for_session(&db, Some(&child.summary.id))
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, proposal.id);
        assert_eq!(pending[0].status, crate::plans::STATUS_PENDING);
        assert_eq!(
            crate::plans::task_slot::read(db.conn(), &child.summary.id).unwrap(),
            slot
        );
    }
}

#[test]
fn side_ask_display_duplicate_owned_id_keeps_earliest_boundary_and_unowned_suffix() {
    let (dir, db, source) = fixture();
    let parent_turn = begin_turn(&db, &source.id, None, None).unwrap();
    append(&db, &source, &parent_turn, "parent", "user");
    end_turn(&db, &parent_turn, "completed", None, None, false).unwrap();
    let child = created(side_ask(&db, &source, Some("parent")));
    let turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
    append(&db, &child.summary, &turn, "owned", "user");
    append_message(&db, &child.summary.id, &message("unowned", "user"), None).unwrap();
    let (record, _) = ui_to_record(&message("owned", "user"));
    transcripts::append_message(
        db.data_dir(),
        &child.summary.id,
        &child.summary.created_at,
        &record,
    )
    .unwrap();
    let id = child.summary.id;
    drop(db);
    let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
    let canonical = get_session(&db, &id).unwrap().unwrap();
    assert!(canonical
        .messages
        .iter()
        .any(|message| message.content == "parent"));
    for options in display_options() {
        let display = get_session_for_display(&db, &id, options).unwrap().unwrap();
        assert!(
            display
                .messages
                .iter()
                .any(|message| message.id == "unowned"),
            "unowned suffix disappeared: {:?}",
            display.messages
        );
        assert!(!display
            .messages
            .iter()
            .any(|message| message.content == "parent"));
    }
    let prefix_end = get_session_for_display(
        &db,
        &id,
        SessionReadOptions {
            strict_history: true,
            message_limit: Some(10),
            message_before: Some(3),
            ..Default::default()
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(prefix_end.message_start, Some(1));
    assert_eq!(prefix_end.message_end, Some(3));
    assert_eq!(prefix_end.has_more_before, Some(false));
    assert!(prefix_end
        .messages
        .iter()
        .any(|message| message.id == "unowned"));
}

#[test]
fn side_ask_display_strict_leading_owned_row_has_no_future_request_or_metrics() {
    for role in ["assistant", "tool"] {
        let (_dir, db, source) = fixture();
        let parent_turn = begin_turn(&db, &source.id, None, None).unwrap();
        append(&db, &source, &parent_turn, "parent", "user");
        end_turn(&db, &parent_turn, "completed", None, None, false).unwrap();
        let child = created(side_ask(&db, &source, Some("parent")));
        let turn = begin_turn(&db, &child.summary.id, None, None).unwrap();
        append(&db, &child.summary, &turn, "leading", role);
        append(&db, &child.summary, &turn, "future-user", "user");
        let mut answer = message("future-answer", "assistant");
        answer.response_duration_ms = Some(97);
        append_message(&db, &child.summary.id, &answer, Some(&turn)).unwrap();
        let id = &child.summary.id;
        let early = get_session_for_display(
            &db,
            id,
            SessionReadOptions {
                strict_history: true,
                message_limit: Some(1),
                message_before: Some(2),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(early.messages.len(), 1);
        assert_eq!(early.messages[0].id, "leading");
        assert_eq!(early.messages[0].turn_id, None);
        assert!(
            early.history_turns.is_empty(),
            "future request/metrics leaked: {:?}",
            early.history_turns
        );
        assert_eq!(early.message_start, Some(1));
        assert_eq!(early.message_end, Some(2));
        assert_eq!(early.has_more_before, Some(false));
        assert_eq!(early.has_more_after, Some(true));
        let recent = get_session_for_display(
            &db,
            id,
            SessionReadOptions {
                strict_history: true,
                message_limit: Some(2),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(recent.history_turns.len(), 1);
        assert_eq!(
            recent.history_turns[0].request.as_ref().unwrap().id,
            "future-user"
        );
        assert_eq!(recent.history_turns[0].steps, Some(0));
        assert_eq!(recent.history_turns[0].duration_ms, Some(97));
        assert!(recent
            .messages
            .iter()
            .all(|message| message.turn_id.as_deref() == Some(turn.as_str())));
        assert_eq!(recent.has_more_before, Some(true));
        let canonical = get_session_with_options(
            &db,
            id,
            SessionReadOptions {
                strict_history: true,
                message_limit: Some(1),
                message_before: Some(2),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            canonical.messages[0].turn_id.as_deref(),
            Some(child.messages[0].id.as_str())
        );
        assert_eq!(
            canonical.history_turns[0].request.as_ref().unwrap().id,
            child.messages[0].id
        );
        assert!(get_session_context(&db, id)
            .unwrap()
            .unwrap()
            .messages
            .iter()
            .any(|message| message.content == "parent"));
    }
}
