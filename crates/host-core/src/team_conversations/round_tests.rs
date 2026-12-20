use super::*;
use crate::session_collaboration::{self as collaboration, Message};
use serde_json::json;

const PLUGIN: &str = "pi.session-orchestrator";

fn setup() -> (tempfile::TempDir, Database, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    let team = create(&db, CreateInput::default()).unwrap();
    append_entry(
        &db,
        &team.id,
        "message",
        "user",
        None,
        "Compare options.",
        None,
    )
    .unwrap();
    let turn = sessions::begin_turn(&db, &team.id, None, None).unwrap();
    (dir, db, team.id, turn)
}

fn invite(db: &Database, source: &str, turn: &str, name: &str) -> TeamDispatchReceipt {
    create_member(
        db,
        PLUGIN,
        MemberCreateInput {
            source_session_id: source.into(),
            source_turn_id: turn.into(),
            name: name.into(),
            role: "Reviewer".into(),
            instructions: "Assess feasibility".into(),
            idempotency_key: name.into(),
            ..Default::default()
        },
    )
    .unwrap()
}

fn finish(db: &Database, turn: &str) {
    sessions::end_turn_settling(db, turn, "completed", None, None, false, false).unwrap();
    collaboration::settle_turn(db, turn).unwrap();
}

fn claim(db: &Database, message: &Message) -> String {
    collaboration::begin_turn(db, &message.target_session_id, &message.id, None, None).unwrap()
}

fn pending(db: &Database, target: &str) -> usize {
    collaboration::handle(
        db,
        "session.collaboration.pending",
        &json!({"sessionId": target}),
    )
    .unwrap()["messages"]
        .as_array()
        .unwrap()
        .len()
}

#[test]
fn five_members_can_be_invited_in_one_leader_turn() {
    let (_dir, db, team, turn) = setup();
    let mut members = Vec::new();
    for i in 0..5 {
        members.push(invite(&db, &team, &turn, &format!("Reviewer {i}")));
    }
    let err = send_member_message(
        &db,
        PLUGIN,
        &team,
        &turn,
        &members[0].member.id,
        "One more",
        "extra",
    )
    .unwrap_err();
    assert!(err.to_string().contains("per-turn"));
}

#[test]
fn a_new_user_question_renews_the_dispatch_budget_after_48_requests() {
    let (_dir, db, team, mut turn) = setup();
    let member = invite(&db, &team, &turn, "Researcher");
    finish(&db, &claim(&db, &member.dispatch));
    for index in 1..48 {
        if index % 4 == 0 {
            finish(&db, &turn);
            turn = sessions::begin_turn(&db, &team, None, None).unwrap();
        }
        let (_, dispatch) = send_member_message(
            &db,
            PLUGIN,
            &team,
            &turn,
            &member.member.id,
            "Check",
            &format!("request-{index}"),
        )
        .unwrap();
        finish(&db, &claim(&db, &dispatch));
    }
    finish(&db, &turn);
    turn = sessions::begin_turn(&db, &team, None, None).unwrap();
    let err = send_member_message(
        &db,
        PLUGIN,
        &team,
        &turn,
        &member.member.id,
        "Check",
        "blocked",
    )
    .unwrap_err();
    assert!(err.to_string().contains("team dispatch budget"));
    finish(&db, &turn);
    append_entry(&db, &team, "message", "user", None, "What changed?", None).unwrap();
    turn = sessions::begin_turn(&db, &team, None, None).unwrap();
    send_member_message(
        &db,
        PLUGIN,
        &team,
        &turn,
        &member.member.id,
        "Check again",
        "another",
    )
    .unwrap();
}

#[test]
fn feedback_wait_is_scoped_to_the_running_leader_turn() {
    let (_dir, db, team, turn) = setup();
    assert!(!awaiting_feedback(&db, &team).unwrap());
    let member = invite(&db, &team, &turn, "Reviewer");
    assert!(awaiting_feedback(&db, &team).unwrap());
    let member_turn = claim(&db, &member.dispatch);
    assert!(awaiting_feedback(&db, &team).unwrap());
    assert!(!awaiting_feedback(&db, &member.dispatch.target_session_id).unwrap());
    finish(&db, &turn);
    let next = sessions::begin_turn(&db, &team, None, None).unwrap();
    assert!(!awaiting_feedback(&db, &team).unwrap());
    finish(&db, &member_turn);
    let (_, request) = send_member_message(
        &db,
        PLUGIN,
        &team,
        &next,
        &member.member.id,
        "Review again",
        "follow-up",
    )
    .unwrap();
    assert!(awaiting_feedback(&db, &team).unwrap());
    collaboration::handle(
        &db,
        "session.collaboration.cancel",
        &json!({"sessionId": request.target_session_id, "messageId": request.id}),
    )
    .unwrap();
    assert!(!awaiting_feedback(&db, &team).unwrap());
}

#[test]
fn leader_waits_for_nested_work_and_can_summarize_after_failure() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Researcher");
    let member_turn = claim(&db, &member.dispatch);
    let nested = invite(
        &db,
        &member.dispatch.target_session_id,
        &member_turn,
        "Reviewer",
    );
    finish(&db, &member_turn);
    assert!(awaiting_feedback(&db, &team).unwrap());
    assert!(publish_summary(&db, &team, &team, &turn, "Too early", None).is_err());
    finish(&db, &turn);
    assert_eq!(pending(&db, &team), 0);
    collaboration::handle(
        &db,
        "session.collaboration.fail",
        &json!({
            "messageId": nested.dispatch.id, "error": "Unavailable"
        }),
    )
    .unwrap();
    assert_eq!(pending(&db, &team), 1);
    let final_turn = sessions::begin_turn(&db, &team, None, None).unwrap();
    publish_summary(&db, &team, &team, &final_turn, "Review unavailable", None).unwrap();
    finish(&db, &final_turn);
    assert_eq!(pending(&db, &team), 0);
}

#[test]
fn only_one_leader_callback_is_admitted_and_an_incoming_question_does_not_deadlock() {
    let (_dir, db, team, turn) = setup();
    let first = invite(&db, &team, &turn, "First");
    let second = invite(&db, &team, &turn, "Second");
    let first_turn = claim(&db, &first.dispatch);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let (_, to_leader) = send_member_message(
        &db,
        PLUGIN,
        &first.dispatch.target_session_id,
        &first_turn,
        &leader,
        "Do you agree?",
        "ask-leader",
    )
    .unwrap();
    finish(&db, &first_turn);
    finish(&db, &turn);
    assert_eq!(pending(&db, &team), 0);
    finish(&db, &claim(&db, &second.dispatch));
    assert_eq!(pending(&db, &team), 1);
    let leader_turn = claim(&db, &to_leader);
    assert_eq!(pending(&db, &team), 0);
    publish_summary(&db, &team, &team, &leader_turn, "Agreed", None).unwrap();
    finish(&db, &leader_turn);
    assert_eq!(pending(&db, &team), 0);
}

#[test]
fn tracked_summary_publishes_plan_and_summary_atomically_and_replays() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Implementer");
    collaboration::handle(
        &db,
        "session.collaboration.cancel",
        &json!({
            "sessionId": member.dispatch.target_session_id,
            "messageId": member.dispatch.id,
        }),
    )
    .unwrap();
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let plan = plan::Plan {
        goal: "Implement the agreed change".into(),
        acceptance: "The change is verified".into(),
        leader_id: leader,
        tasks: vec![plan::Task {
            id: "implement".into(),
            assignee_id: member.member.id,
            brief: "Implement and verify the change".into(),
            depends_on: vec![],
            state: plan::TaskState::Pending,
        }],
    };
    let first = publish_summary_with_plan(
        &db,
        PLUGIN,
        &team,
        &team,
        &turn,
        "Implementation is ready to start.",
        Some(plan.clone()),
        Some(0),
        Some("summary-plan-1"),
    )
    .unwrap();
    assert_eq!(
        first["summary"]["text"],
        "Implementation is ready to start."
    );
    assert!(first["revision"]["executionRunId"].is_string());
    assert_eq!(first["dispatches"].as_array().unwrap().len(), 1);

    let replay = publish_summary_with_plan(
        &db,
        PLUGIN,
        &team,
        &team,
        &turn,
        "Implementation is ready to start.",
        Some(plan),
        Some(0),
        Some("summary-plan-1"),
    )
    .unwrap();
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["summary"]["id"], first["summary"]["id"]);
    let dispatch_count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM team_dispatches WHERE team_session_id=?1",
            [&team],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(dispatch_count, 2);
}

#[test]
fn human_mentions_use_the_outbox_even_while_leader_is_active() {
    let (_dir, db, team, turn) = setup();
    let first = invite(&db, &team, &turn, "First");
    let second = invite(&db, &team, &turn, "Second");
    let target = &first.dispatch.target_session_id;
    assert_eq!(pending(&db, target), 0);
    let ids = [first.member.id, second.member.id];
    for _ in 0..2 {
        address(&db, &team, "Check both", "mention", &ids).unwrap();
    }
    assert_eq!(pending(&db, target), 1);
    assert_eq!(pending(&db, &second.dispatch.target_session_id), 1);
    let messages = collaboration::handle(
        &db,
        "session.collaboration.pending",
        &json!({"sessionId": target}),
    )
    .unwrap();
    let id = messages["messages"][0]["id"].as_str().unwrap();
    let request = collaboration::get(&db, id).unwrap().unwrap();
    assert!(!request.notify_on_completion);
    assert!(!request.team_context.as_ref().unwrap().addressed_review);
    assert_eq!(request.content, "Check both");
    crate::turn_queue::push(
        &db,
        crate::turn_queue::QueuedTurnInput {
            id: None,
            session_id: target.clone(),
            principal: "desktop".into(),
            idempotency_key: None,
            input_hash: "mention".into(),
            content: request.content,
            session_message_id: Some(request.id),
            attachments: None,
            permission_mode: "ask".into(),
        },
    )
    .unwrap();
    assert_eq!(pending(&db, target), 0);
    assert_eq!(pending(&db, &second.dispatch.target_session_id), 1);
}

#[test]
fn user_can_address_eight_members_and_oversized_fanout_rolls_back() {
    let (_dir, db, team, _turn) = setup();
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let mut ids: Vec<String> = Vec::new();
    let mut parent = leader.clone();
    for i in 0..9 {
        let name = format!("Reviewer {i}");
        let session =
            sessions::create_session(&db, Some(name.clone()), None, None, None, None).unwrap();
        if i == 5 {
            parent = ids[0].clone();
        }
        let member = add_member(&db, &team, &session.id, &name, None, Some(&parent)).unwrap();
        ids.push(member.id);
    }
    let entries = get(&db, &team, None, None).unwrap().entries.len();
    assert!(address(&db, &team, "Too many", "overflow", &ids).is_err());
    assert_eq!(get(&db, &team, None, None).unwrap().entries.len(), entries);
    ids.truncate(8);
    ids.push(leader);
    address(&db, &team, "All reviewers", "eight", &ids).unwrap();
    let outbox = collaboration::handle(&db, "session.collaboration.pending", &json!({})).unwrap();
    let messages = outbox["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 8);
    assert!(messages
        .iter()
        .all(|message| message["notifyOnCompletion"] == true));
    assert!(address(&db, &team, "Too soon", "full", &ids[..1]).is_err());
    assert_eq!(
        get(&db, &team, None, None).unwrap().entries.len(),
        entries + 1
    );
}

fn next_delivery(db: &Database, target: &str) -> Message {
    let result = collaboration::handle(
        db,
        "session.collaboration.pending",
        &json!({"sessionId": target}),
    )
    .unwrap();
    collaboration::get(db, result["messages"][0]["id"].as_str().unwrap())
        .unwrap()
        .unwrap()
}

#[test]
fn addressed_context_keeps_distinct_entries_and_unabridged_replies() {
    let (_dir, db, team, turn) = setup();
    finish(&db, &turn);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let session =
        sessions::create_session(&db, Some("Reviewer".into()), None, None, None, None).unwrap();
    let reviewer = add_member(&db, &team, &session.id, "Reviewer", None, None).unwrap();
    let ids = [leader, reviewer.id];
    let long = format!("{}end of review", "界".repeat(750));
    for (key, answer) in [
        ("earlier", "Same answer"),
        ("current", "Same answer"),
        ("long", &long),
    ] {
        address(&db, &team, "Check dates", key, &ids).unwrap();
        let request = next_delivery(&db, &session.id);
        assert!(request.team_context.as_ref().unwrap().addressed_review);
        let turn = claim(&db, &request);
        let reply = serde_json::from_value(json!({
            "id": Uuid::new_v4().to_string(), "role": "assistant",
            "content": answer, "createdAt": crate::db::ms_to_ts(crate::db::now_ms())
        }))
        .unwrap();
        sessions::append_message(&db, &session.id, &reply, Some(&turn)).unwrap();
        finish(&db, &turn);
    }
    for eligible in [true, true, false] {
        let callback = next_delivery(&db, &team);
        assert_eq!(
            callback.team_context.as_ref().unwrap().addressed_summary,
            eligible
        );
        let discussion = &callback.team_context.as_ref().unwrap().discussion;
        assert_eq!(discussion.matches("Same answer").count(), 2);
        assert_eq!(discussion.matches("Check dates").count(), 3);
        assert!(discussion.contains(&long));
        let turn = claim(&db, &callback);
        publish_summary(&db, &team, &team, &turn, "Verified", None).unwrap();
        finish(&db, &turn);
    }
}

#[test]
fn addressed_completion_has_leader_context_and_one_summary_per_question() {
    let (_dir, db, team, turn) = setup();
    finish(&db, &turn);
    let mut ids = vec![get(&db, &team, None, None).unwrap().members[0].id.clone()];
    let mut sessions = Vec::new();
    for name in ["Ops", "Finance"] {
        let s = sessions::create_session(&db, Some(name.into()), None, None, None, None).unwrap();
        ids.push(add_member(&db, &team, &s.id, name, None, None).unwrap().id);
        sessions.push(s.id);
    }
    for key in ["first", "second", "failed"] {
        address(&db, &team, key, key, &ids).unwrap();
        for id in &sessions {
            let request = next_delivery(&db, id);
            if key == "failed" {
                collaboration::handle(
                    &db,
                    "session.collaboration.fail",
                    &json!({"messageId":request.id,"error":"Unavailable"}),
                )
                .unwrap();
            } else {
                finish(&db, &claim(&db, &request));
            }
        }
    }
    for (key, remaining) in [("first", 1), ("second", 1), ("failed", 0)] {
        let callback = next_delivery(&db, &team);
        let context = callback.team_context.as_ref().unwrap();
        assert_eq!(context.depth, 0);
        assert_eq!(context.team_id, team);
        assert!(context
            .discussion
            .lines()
            .rev()
            .nth(2)
            .is_some_and(|line| line == format!("[Question] {key}")));
        assert!(!context.discussion.contains("Unavailable"));
        if key == "failed" {
            assert!(!context.addressed_summary);
            assert!(context.discussion.contains("[Ops] failed"));
            assert!(context.discussion.contains("[Finance] failed"));
        }
        let turn = claim(&db, &callback);
        let reply = serde_json::from_value(json!({
            "id": Uuid::new_v4().to_string(), "role": "assistant",
            "content": "Verified", "createdAt": crate::db::ms_to_ts(crate::db::now_ms())
        }))
        .unwrap();
        sessions::append_message(&db, &team, &reply, Some(&turn)).unwrap();
        finish(&db, &turn);
        collaboration::settle_turn(&db, &turn).unwrap();
        assert_eq!(pending(&db, &team), remaining);
    }
    let result = get(&db, &team, None, None).unwrap();
    assert_eq!(
        result
            .entries
            .iter()
            .filter(|e| e.kind == "summary")
            .count(),
        3
    );
}

#[test]
fn completion_batch_is_claimed_once_and_cannot_bypass_pending_members() {
    let (_dir, db, team, turn) = setup();
    let first = invite(&db, &team, &turn, "First");
    let second = invite(&db, &team, &turn, "Second");
    finish(&db, &claim(&db, &first.dispatch));
    finish(&db, &turn);
    let id: String = db.conn().query_row(
        "SELECT id FROM session_collaboration_messages WHERE reply_to_message_id=?1 AND kind='completion'",
        [&first.dispatch.id], |r|r.get(0)).unwrap();
    assert!(collaboration::begin_turn(&db, &team, &id, None, None).is_err());
    finish(&db, &claim(&db, &second.dispatch));
    assert_eq!(pending(&db, &team), 1);
    let notice = next_delivery(&db, &team);
    let resumed = claim(&db, &notice);
    finish(&db, &resumed);
    assert_eq!(pending(&db, &team), 0);
}

#[test]
fn leader_cannot_send_a_reminder_while_member_work_is_pending() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Reviewer");
    let result = send_member_message(
        &db,
        PLUGIN,
        &team,
        &turn,
        &member.member.id,
        "Reminder",
        "reminder",
    );
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("member work is pending"));
    finish(&db, &claim(&db, &member.dispatch));
    assert!(send_member_message(
        &db,
        PLUGIN,
        &team,
        &turn,
        &member.member.id,
        "New question",
        "next"
    )
    .is_ok());
}

#[test]
fn task_reports_and_receipts_share_one_leader_wake_without_replying_to_members() {
    let (_dir, db, team, turn) = setup();
    let producer = invite(&db, &team, &turn, "Producer");
    let reviewer = invite(&db, &team, &turn, "Reviewer");
    let producer_turn = claim(&db, &producer.dispatch);
    let reviewer_turn = claim(&db, &reviewer.dispatch);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let (_, report) = send_member_message(
        &db,
        PLUGIN,
        &reviewer.dispatch.target_session_id,
        &reviewer_turn,
        &leader,
        "Verified artifact",
        "report",
    )
    .unwrap();
    finish(&db, &turn);
    assert!(collaboration::begin_turn(&db, &team, &report.id, None, None).is_err());
    finish(&db, &producer_turn);
    assert_eq!(pending(&db, &team), 0);
    finish(&db, &reviewer_turn);
    assert_eq!(pending(&db, &team), 1);
    let callback = next_delivery(&db, &team);
    let resumed = claim(&db, &callback);
    let reply = serde_json::from_value(json!({
        "id": Uuid::new_v4().to_string(), "role": "assistant", "content": "Verified",
        "createdAt": crate::db::ms_to_ts(crate::db::now_ms()), "status":"complete"
    }))
    .unwrap();
    sessions::append_message(&db, &team, &reply, Some(&resumed)).unwrap();
    finish(&db, &resumed);
    collaboration::settle_turn(&db, &reviewer_turn).unwrap();
    assert_eq!(pending(&db, &team), 0);
    assert_eq!(pending(&db, &reviewer.dispatch.target_session_id), 0);
    assert!(
        !collaboration::get(&db, &report.id)
            .unwrap()
            .unwrap()
            .notify_on_completion
    );
    assert!(get(&db, &team, None, None)
        .unwrap()
        .entries
        .iter()
        .any(|e| e.text == "Verified artifact"));
}

#[test]
fn peer_handoff_report_joins_its_original_round_and_survives_restart() {
    let (dir, db, team, turn) = setup();
    let producer = invite(&db, &team, &turn, "Producer");
    let reviewer = invite(&db, &team, &turn, "Reviewer");
    let producer_turn = claim(&db, &producer.dispatch);
    finish(&db, &claim(&db, &reviewer.dispatch));
    let (_, handoff) = send_member_message(
        &db,
        PLUGIN,
        &producer.dispatch.target_session_id,
        &producer_turn,
        &reviewer.member.id,
        "Read evidence",
        "handoff",
    )
    .unwrap();
    finish(&db, &producer_turn);
    finish(&db, &turn);
    let review_turn = claim(&db, &handoff);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let (_, report) = send_member_message(
        &db,
        PLUGIN,
        &reviewer.dispatch.target_session_id,
        &review_turn,
        &leader,
        "Evidence verified",
        "review-result",
    )
    .unwrap();
    assert_eq!(
        super::wake::source_round(&db, &report).unwrap(),
        Some((team.clone(), turn))
    );
    assert_eq!(pending(&db, &team), 0);
    finish(&db, &review_turn);
    drop(db);
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    assert_eq!(pending(&db, &team), 1);
    let callback = next_delivery(&db, &team);
    assert_eq!(callback.team_context.as_ref().unwrap().depth, 0);
    finish(&db, &claim(&db, &callback));
    assert_eq!(pending(&db, &team), 0);
}

#[test]
fn standalone_member_question_is_not_grouped_with_dispatched_work() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Member");
    finish(&db, &claim(&db, &member.dispatch));
    finish(&db, &turn);
    finish(&db, &claim(&db, &next_delivery(&db, &team)));
    let standalone =
        sessions::begin_turn(&db, &member.dispatch.target_session_id, None, None).unwrap();
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let (_, question) = send_member_message(
        &db,
        PLUGIN,
        &member.dispatch.target_session_id,
        &standalone,
        &leader,
        "New independent question",
        "independent",
    )
    .unwrap();
    assert_eq!(super::wake::source_round(&db, &question).unwrap(), None);
    assert_eq!(pending(&db, &team), 1);
    finish(&db, &claim(&db, &question));
    assert_eq!(pending(&db, &member.dispatch.target_session_id), 0);
}

#[test]
fn a_successful_report_does_not_hide_a_sibling_failure() {
    let (_dir, db, team, turn) = setup();
    let first = invite(&db, &team, &turn, "First");
    let failed = invite(&db, &team, &turn, "Failed reviewer");
    let work = claim(&db, &first.dispatch);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    send_member_message(
        &db,
        PLUGIN,
        &first.dispatch.target_session_id,
        &work,
        &leader,
        "First result",
        "result",
    )
    .unwrap();
    finish(&db, &work);
    collaboration::handle(
        &db,
        "session.collaboration.fail",
        &json!({
            "messageId": failed.dispatch.id, "error":"Review unavailable"
        }),
    )
    .unwrap();
    finish(&db, &turn);
    let notice = next_delivery(&db, &team);
    let context = notice.team_context.as_ref().unwrap();
    assert!(context.discussion.contains("Failed reviewer"));
    assert!(context.discussion.contains("failed"));
    finish(&db, &claim(&db, &notice));
    assert_eq!(pending(&db, &team), 0);
    assert_eq!(
        collaboration::get(&db, &failed.dispatch.id)
            .unwrap()
            .unwrap()
            .status,
        "failed"
    );
}

#[test]
fn restart_consumes_legacy_member_acknowledgements_without_losing_the_result() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Member");
    let work = claim(&db, &member.dispatch);
    let leader = get(&db, &team, None, None).unwrap().members[0].id.clone();
    let (_, report) = send_member_message(
        &db,
        PLUGIN,
        &member.dispatch.target_session_id,
        &work,
        &leader,
        "Verified result",
        "result",
    )
    .unwrap();
    finish(&db, &work);
    finish(&db, &turn);
    finish(&db, &claim(&db, &next_delivery(&db, &team)));
    db.conn().execute(
        "INSERT INTO session_collaboration_messages
         (id,plugin_id,source_session_id,source_title,target_session_id,target_title,kind,content,status,
          notify_on_completion,reply_to_message_id,idempotency_key,remaining_hops,permission_ceiling,created_at,updated_at)
         SELECT 'legacy-ack',plugin_id,target_session_id,target_title,source_session_id,source_title,
           'completion','{}','queued',0,id,'legacy-ack',remaining_hops,permission_ceiling,created_at,updated_at
         FROM session_collaboration_messages WHERE id=?1", [&report.id],
    ).unwrap();
    collaboration::recover(&db).unwrap();
    collaboration::recover(&db).unwrap();
    assert_eq!(
        collaboration::get(&db, "legacy-ack")
            .unwrap()
            .unwrap()
            .status,
        "cancelled"
    );
    assert_eq!(pending(&db, &member.dispatch.target_session_id), 0);
    assert!(get(&db, &team, None, None)
        .unwrap()
        .entries
        .iter()
        .any(|e| e.text == "Verified result"));
}

#[test]
fn a_member_created_worker_still_reports_to_its_owner() {
    let (_dir, db, team, turn) = setup();
    let member = invite(&db, &team, &turn, "Owner");
    let work = claim(&db, &member.dispatch);
    let child = invite(&db, &member.dispatch.target_session_id, &work, "Child");
    assert!(child.dispatch.notify_on_completion);
    finish(&db, &work);
    finish(&db, &turn);
    finish(&db, &claim(&db, &child.dispatch));
    assert_eq!(pending(&db, &member.dispatch.target_session_id), 1);
    collaboration::recover(&db).unwrap();
    assert_eq!(pending(&db, &member.dispatch.target_session_id), 1);
}

#[test]
fn progress_projection_preserves_parallel_roots_and_peer_handoffs() {
    let (_dir, db, team, turn) = setup();
    let a = invite(&db, &team, &turn, "Producer");
    let b = invite(&db, &team, &turn, "Analyst");
    let at = claim(&db, &a.dispatch);
    let bt = claim(&db, &b.dispatch);
    let tool = serde_json::from_value(json!({
        "id":Uuid::new_v4().to_string(), "role":"tool", "content":"Original artifact",
        "toolName":"Read", "toolCallId":"read-artifact", "toolStatus":"success",
        "createdAt":crate::db::ms_to_ts(crate::db::now_ms())
    }))
    .unwrap();
    sessions::append_message(
        &db,
        a.member.session_id.as_deref().unwrap(),
        &tool,
        Some(&at),
    )
    .unwrap();
    let running = get(&db, &team, None, None).unwrap().activity;
    assert_eq!(
        running
            .iter()
            .find(|d| d.target_member_id == a.member.id)
            .unwrap()
            .steps,
        1
    );
    assert_eq!(
        running
            .iter()
            .find(|d| d.target_member_id == b.member.id)
            .unwrap()
            .steps,
        0
    );
    assert_eq!(running.len(), 2);
    assert!(running
        .iter()
        .all(|d| d.round_id == turn && d.status == "running" && d.started_at.is_some()));
    let (_, handoff) = send_member_message(
        &db,
        PLUGIN,
        &a.member.session_id.clone().unwrap(),
        &at,
        &b.member.id,
        "Read the artifact",
        "artifact",
    )
    .unwrap();
    finish(&db, &at);
    finish(&db, &bt);
    let next = claim(&db, &handoff);
    finish(&db, &next);
    let snapshot = get(&db, &team, None, None).unwrap();
    assert_eq!(snapshot.activity.len(), 3);
    assert!(snapshot
        .activity
        .iter()
        .all(|d| d.round_id == turn && d.status == "completed" && d.ended_at.is_some()));
    let repeated = get(&db, &team, None, None).unwrap();
    assert_eq!(
        serde_json::to_value(snapshot.activity).unwrap(),
        serde_json::to_value(repeated.activity).unwrap()
    );
    assert!(get(&db, &team, Some(0), Some(0))
        .unwrap()
        .activity
        .is_empty());
}

#[test]
fn callback_dispatches_keep_the_original_progress_card_root() {
    let (_dir, db, team, turn) = setup();
    let a = invite(&db, &team, &turn, "Producer");
    finish(&db, &claim(&db, &a.dispatch));
    finish(&db, &turn);
    let notice = collaboration::handle(
        &db,
        "session.collaboration.pending",
        &json!({"sessionId":team}),
    )
    .unwrap();
    let id = notice["messages"][0]["id"].as_str().unwrap();
    let message = collaboration::get(&db, id).unwrap().unwrap();
    let callback = claim(&db, &message);
    let (_, followup) = send_member_message(
        &db,
        PLUGIN,
        &team,
        &callback,
        &a.member.id,
        "Check new plan",
        "plan-check",
    )
    .unwrap();
    finish(&db, &claim(&db, &followup));
    let progress = get(&db, &team, None, None).unwrap().activity;
    assert_eq!(progress.len(), 2);
    assert!(progress.iter().all(|delivery| delivery.round_id == turn));
}
