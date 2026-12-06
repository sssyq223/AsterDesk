use super::{invalidate_transcript_layout, record_to_ui, session_layout, ui_to_record, UiMessage};
use crate::{db::Database, transcripts};
use anyhow::{anyhow, bail, Result};
use chrono::{DateTime, FixedOffset};
use serde_json::Value;

// Leave room for the rest of the message inside the existing 64 MiB RPC limit.
const MAX_DELEGATE_CONTEXT_BYTES: usize = 32 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn details(message: &UiMessage) -> Option<&Value> {
    message.tool_result.as_ref()?.get("details")
}

fn nonempty(value: Option<&Value>) -> Option<&str> {
    value?.as_str().filter(|value| !value.trim().is_empty())
}

/// Validate the private envelope without interpreting opaque provider/tail data.
fn checkpoint_order(value: &Value) -> Result<(u64, DateTime<FixedOffset>)> {
    if value.get("version").and_then(Value::as_u64) != Some(1)
        || nonempty(value.get("delegateSessionId")).is_none()
        || serde_json::to_vec(value)?.len() > MAX_DELEGATE_CONTEXT_BYTES
    {
        bail!("Invalid delegateContext envelope");
    }
    let checkpoint = value
        .get("checkpoint")
        .ok_or_else(|| anyhow!("Missing delegate checkpoint"))?;
    for key in ["id", "throughMessageId", "createdAt"] {
        if nonempty(checkpoint.get(key)).is_none() {
            bail!("Invalid delegate checkpoint {key}");
        }
    }
    if !checkpoint.get("summary").is_some_and(Value::is_string)
        || !checkpoint
            .get("tokensBefore")
            .and_then(Value::as_u64)
            .is_some_and(|count| count <= MAX_SAFE_INTEGER)
        || checkpoint
            .get("retainedTail")
            .is_some_and(|tail| !tail.is_array())
    {
        bail!("Invalid delegate checkpoint payload");
    }
    for key in ["firstKeptMessageId", "providerId", "modelId"] {
        if checkpoint.get(key).is_some_and(|value| !value.is_string()) {
            bail!("Invalid delegate checkpoint {key}");
        }
    }
    let generation = checkpoint
        .get("details")
        .and_then(|details| details.get("generation"))
        .and_then(Value::as_u64)
        .filter(|generation| *generation > 0 && *generation <= MAX_SAFE_INTEGER)
        .ok_or_else(|| anyhow!("Invalid delegate checkpoint generation"))?;
    let timestamp = DateTime::parse_from_rfc3339(
        checkpoint
            .get("createdAt")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("Missing checkpoint time"))?,
    )
    .map_err(|_| anyhow!("Invalid delegate checkpoint createdAt"))?;
    Ok((generation, timestamp))
}

/// A resumed receipt keeps the root identity of its durable predecessor chain.
fn chain_root(
    db: &Database,
    session_id: &str,
    original: &UiMessage,
    owner: &str,
) -> Result<String> {
    let Some(mut predecessor) = details(original)
        .and_then(|value| nonempty(value.get("resumedFrom")))
        .map(str::to_owned)
    else {
        return Ok(owner.to_owned());
    };
    let receipts = transcripts::read_transcript(db.data_dir(), session_id)?;
    let mut seen = std::collections::HashSet::from([owner.to_owned()]);
    while seen.insert(predecessor.clone()) {
        let previous = receipts
            .iter()
            .filter(|row| row.tool_name.as_deref() == Some("Task"))
            .map(|row| record_to_ui(row.clone()))
            .find(|row| {
                details(row).and_then(|value| nonempty(value.get("delegationId")))
                    == Some(predecessor.as_str())
            })
            .ok_or_else(|| anyhow!("Missing delegateContext predecessor receipt"))?;
        match details(&previous).and_then(|value| nonempty(value.get("resumedFrom"))) {
            Some(id) => predecessor = id.to_owned(),
            None => return Ok(predecessor),
        }
    }
    bail!("Cyclic delegateContext receipt chain")
}

/// Refresh only the private checkpoint or the existing running-to-terminal result.
pub(super) fn refresh(
    db: &Database,
    session_id: &str,
    message: &UiMessage,
    stored_id: &str,
) -> Result<()> {
    if message.role != "tool" || message.tool_name.as_deref() != Some("Task") {
        return Ok(());
    }
    let Some(incoming) = details(message) else {
        return Ok(());
    };
    let requested = incoming.get("delegateContext");
    let status = incoming.get("status").and_then(Value::as_str);
    let terminal = matches!(
        status,
        Some("completed" | "failed" | "aborted" | "stopped" | "timed_out")
    );

    let reject = || {
        if requested.is_some() {
            Err(anyhow!(
                "delegateContext does not own a running Task receipt"
            ))
        } else {
            Ok(())
        }
    };
    if !terminal && (status != Some("running") || requested.is_none()) {
        return reject();
    }
    let Some(owner) = nonempty(incoming.get("delegationId")) else {
        return reject();
    };
    let Some(call_id) = message.tool_call_id.as_deref() else {
        return reject();
    };
    let layout = session_layout(db, session_id)?;
    let Some(mut record) =
        transcripts::read_tool_call(db.data_dir(), session_id, &layout, call_id)?
    else {
        return reject();
    };
    if record.id != stored_id {
        return reject();
    }
    let mut original = record_to_ui(record.clone());
    let old = details(&original);
    if original.tool_name.as_deref() != Some("Task")
        || original.tool_call_id != message.tool_call_id
        || original.tool_args != message.tool_args
        || old.and_then(|value| nonempty(value.get("delegationId"))) != Some(owner)
    {
        return reject();
    }
    let stored_context = old.and_then(|value| value.get("delegateContext"));
    if old
        .and_then(|value| value.get("status"))
        .and_then(Value::as_str)
        != Some("running")
    {
        // Exact terminal outbox replays remain idempotent. Never acknowledge a new install.
        if terminal && requested == stored_context {
            return Ok(());
        }
        return reject();
    }
    let mut selected = stored_context.cloned();
    if let Some(next) = requested {
        let next_order = checkpoint_order(next)?;
        let expected_root = chain_root(db, session_id, &original, owner)?;
        if nonempty(next.get("delegateSessionId")) != Some(expected_root.as_str()) {
            bail!("Foreign delegateContext chain");
        }
        if let Some(previous) = stored_context {
            let previous_order = checkpoint_order(previous)?;
            if previous.get("delegateSessionId") != next.get("delegateSessionId") {
                bail!("Foreign delegateContext chain");
            }
            if previous == next {
                if !terminal {
                    return Ok(());
                }
            } else if next_order.0 > previous_order.0 && next_order.1 >= previous_order.1 {
                selected = Some(next.clone());
            } else if !terminal {
                bail!("Stale or conflicting delegateContext checkpoint");
            }
        } else {
            selected = Some(next.clone());
        }
    }
    // Metadata-only refreshes mutate the raw record, preserving even unknown
    // blocks/metadata that a UiMessage round trip would otherwise discard.
    if terminal {
        original.content = message.content.clone();
        original.tool_result = message.tool_result.clone();
        record = ui_to_record(&original).0;
    }
    if let Some(context) = selected {
        let result_details = record
            .blocks
            .as_array_mut()
            .and_then(|blocks| {
                blocks.iter_mut().find(|block| {
                    block.get("type").and_then(Value::as_str) == Some("tool_call")
                        && block.get("callId").and_then(Value::as_str) == Some(call_id)
                })
            })
            .and_then(|block| block.get_mut("result"))
            .and_then(|value| value.get_mut("details"))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| anyhow!("Missing Task receipt details"))?;
        result_details.insert("delegateContext".into(), context);
    }
    invalidate_transcript_layout(session_id);
    if !transcripts::update_message(db.data_dir(), session_id, &record)? {
        return Err(anyhow!("Task receipt is missing from its transcript"));
    }
    // Tool payloads stay in JSONL; SQLite identity, sequence, text and outcome
    // are unchanged. Invalidation makes the updated payload visible on reload.
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{db::Database, sessions::*, transcripts};
    use serde_json::json;

    fn task(status: &str) -> UiMessage {
        serde_json::from_value(json!({
            "id": "task-call", "role": "tool", "toolName": "Task",
            "toolCallId": "task-call", "toolArgs": {"agent": "fixer", "task": "Inspect"},
            "status": "complete", "toolStatus": "success", "content": status,
            "createdAt": "2026-11-13T06:22:44Z", "toolDurationMs": 4,
            "toolResult": {"details": {
                "delegationId": "delegate", "status": status, "startedAt": 1000,
                "completedAt": if status == "running" { None } else { Some(189000) }
            }}
        }))
        .unwrap()
    }

    #[test]
    fn task_snapshot_settlement_survives_reload_and_stale_replay() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let initial = task("running");
        append_message(&db, &session.id, &initial, None).unwrap();
        // Populate the same cached layout used when a user switches sessions.
        assert_eq!(
            get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .len(),
            1
        );
        let settled = task("completed");
        append_message(&db, &session.id, &settled, None).unwrap();
        append_message(&db, &session.id, &initial, None).unwrap();
        append_message(&db, &session.id, &settled, None).unwrap();
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(detail.messages[0].tool_result, settled.tool_result);
        assert_eq!(detail.messages[0].tool_duration_ms, Some(4));
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &session.id)
                .unwrap()
                .len(),
            1
        );
        let (seq, count, text): (i64, i64, Option<String>) = db.conn().query_row(
            "SELECT s.last_seq, (SELECT COUNT(*) FROM messages WHERE session_id=s.id), m.text FROM sessions s JOIN messages m ON m.session_id=s.id WHERE s.id=?1",
            [&session.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((seq, count), (1, 1));
        assert_eq!(text, None); // Tool payloads stay in JSONL, not the text index.
        drop(db);
        let reopened = Database::open(&dir.path().join("test.sqlite")).unwrap();
        assert_eq!(
            get_session(&reopened, &session.id)
                .unwrap()
                .unwrap()
                .messages[0]
                .tool_result,
            settled.tool_result
        );
    }

    #[test]
    fn task_snapshot_preserves_failure_outcomes_and_session_identity() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let owner = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &owner.id, &task("running"), None).unwrap();
        for status in ["completed", "failed", "stopped", "aborted", "timed_out"] {
            let session = create_session(&db, None, None, None, None, None).unwrap();
            append_message(&db, &session.id, &task("running"), None).unwrap();
            let mut invalid = task(status);
            invalid.tool_result.as_mut().unwrap()["details"]["delegationId"] =
                json!("other-delegate");
            append_message(&db, &session.id, &invalid, None).unwrap();
            let read = || {
                get_session(&db, &session.id)
                    .unwrap()
                    .unwrap()
                    .messages
                    .remove(0)
            };
            assert_eq!(read().tool_result, task("running").tool_result);
            let mut settled = task(status);
            // Receipt metadata must not be moved to the later finish time.
            settled.created_at = "2026-11-13T06:25:52Z".into();
            settled.tool_duration_ms = Some(188000);
            append_message(&db, &session.id, &settled, None).unwrap();
            append_message(&db, &session.id, &task("running"), None).unwrap();
            let final_row = read();
            assert_eq!(final_row.tool_result, settled.tool_result);
            assert_eq!(final_row.created_at, task("running").created_at);
            assert_eq!(final_row.tool_duration_ms, Some(4));
            assert_eq!(final_row.id, format!("{}:task-call", session.id));
        }
        assert_eq!(
            get_session(&db, &owner.id).unwrap().unwrap().messages[0].tool_result,
            task("running").tool_result
        );
    }

    #[test]
    fn task_snapshot_does_not_replace_other_tool_receipts_or_terminal_tasks() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        for name in ["Bash", "Task"] {
            let session = create_session(&db, None, None, None, None, None).unwrap();
            let mut initial = task("failed");
            initial.tool_name = Some(name.into());
            append_message(&db, &session.id, &initial, None).unwrap();
            append_message(&db, &session.id, &task("completed"), None).unwrap();
            let row = get_session(&db, &session.id)
                .unwrap()
                .unwrap()
                .messages
                .remove(0);
            assert_eq!(row.tool_result, initial.tool_result);
            assert_eq!(row.tool_name, initial.tool_name);
        }
    }

    fn checkpoint(generation: u64) -> serde_json::Value {
        json!({
            "version": 1, "delegateSessionId": "delegate",
            "checkpoint": {
                "id": format!("checkpoint-{generation}"), "summary": "Verbatim summary",
                "throughMessageId": "task-call:delegate-input", "tokensBefore": 12000,
                "createdAt": format!("2026-11-13T06:23:{generation:02}Z"),
                "details": {"generation": generation}, "retainedTail": []
            }
        })
    }

    fn with_checkpoint(mut message: UiMessage, value: serde_json::Value) -> UiMessage {
        message.tool_result.as_mut().unwrap()["details"]["delegateContext"] = value;
        message
    }

    #[test]
    fn task_snapshot_checkpoint_refresh_is_private_durable_and_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let initial = task("running");
        append_message(&db, &session.id, &initial, None).unwrap();
        let before = get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .remove(0);
        let mut carrier = with_checkpoint(initial.clone(), checkpoint(1));
        // All public and unrelated opaque fields must come from the stored row.
        carrier.content = "Do not replace the conversation".into();
        carrier.created_at = "2026-11-14T00:00:00Z".into();
        carrier.tool_duration_ms = Some(9999);
        carrier.tool_result.as_mut().unwrap()["details"]["startedAt"] = json!(9999);
        carrier.tool_result.as_mut().unwrap()["content"] = json!("Do not replace result text");
        append_message(&db, &session.id, &carrier, None).unwrap();
        carrier = with_checkpoint(carrier, checkpoint(2));
        append_message(&db, &session.id, &carrier, None).unwrap();
        append_message(&db, &session.id, &carrier, None).unwrap();
        append_message(&db, &session.id, &initial, None).unwrap();
        let mut after = get_session(&db, &session.id)
            .unwrap()
            .unwrap()
            .messages
            .remove(0);
        assert_eq!(
            after.tool_result.as_ref().unwrap()["details"]["delegateContext"],
            checkpoint(2)
        );
        after.tool_result.as_mut().unwrap()["details"]
            .as_object_mut()
            .unwrap()
            .remove("delegateContext");
        assert_eq!(
            serde_json::to_value(after).unwrap(),
            serde_json::to_value(before).unwrap()
        );
        assert_eq!(
            transcripts::read_transcript(db.data_dir(), &session.id)
                .unwrap()
                .len(),
            1
        );
        let (seq, count, text): (i64, i64, Option<String>) = db.conn().query_row(
            "SELECT s.last_seq, (SELECT COUNT(*) FROM messages WHERE session_id=s.id), m.text FROM sessions s JOIN messages m ON m.session_id=s.id WHERE s.id=?1",
            [&session.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!((seq, count, text), (1, 1, None));
        drop(db);
        let reopened = Database::open(&path).unwrap();
        let detail = get_session(&reopened, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(
            detail.messages[0].tool_result.as_ref().unwrap()["details"]["delegateContext"],
            checkpoint(2)
        );
    }

    #[test]
    fn task_snapshot_checkpoint_rejects_stale_conflicting_and_malformed_installs() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &task("running"), None).unwrap();
        append_message(
            &db,
            &session.id,
            &with_checkpoint(task("running"), checkpoint(2)),
            None,
        )
        .unwrap();
        let mut invalid = vec![checkpoint(1)];
        let mut conflict = checkpoint(2);
        conflict["checkpoint"]["summary"] = json!("Conflicting same generation");
        invalid.push(conflict);
        for (field, value) in [
            ("version", json!(2)),
            ("delegateSessionId", json!("foreign-chain")),
            ("checkpoint", json!(null)),
        ] {
            let mut value_to_test = checkpoint(3);
            value_to_test[field] = value;
            invalid.push(value_to_test);
        }
        for (field, value) in [
            ("id", json!("")),
            ("summary", json!(3)),
            ("throughMessageId", json!("")),
            ("tokensBefore", json!(-1)),
            ("tokensBefore", json!(1.5)),
            ("createdAt", json!("bad-date")),
            ("createdAt", json!("2026-11-13T06:22:00Z")),
            ("retainedTail", json!({})),
            ("firstKeptMessageId", json!(3)),
            ("providerId", json!(3)),
            ("modelId", json!([])),
            ("details", json!({"generation": 0})),
            ("details", json!({"generation": 1.5})),
        ] {
            let mut value_to_test = checkpoint(3);
            value_to_test["checkpoint"][field] = value;
            invalid.push(value_to_test);
        }
        for value in invalid {
            assert!(
                append_message(
                    &db,
                    &session.id,
                    &with_checkpoint(task("running"), value.clone()),
                    None
                )
                .is_err(),
                "accepted {value}"
            );
        }
        let mut foreign = with_checkpoint(task("running"), checkpoint(3));
        foreign.tool_result.as_mut().unwrap()["details"]["delegationId"] = json!("other-owner");
        assert!(append_message(&db, &session.id, &foreign, None).is_err());
        let mut wrong_call = with_checkpoint(task("running"), checkpoint(3));
        wrong_call.tool_call_id = Some("other-call".into());
        assert!(append_message(&db, &session.id, &wrong_call, None).is_err());
        let mut wrong_args = with_checkpoint(task("running"), checkpoint(3));
        wrong_args.tool_args = Some(json!({"task": "Other"}));
        assert!(append_message(&db, &session.id, &wrong_args, None).is_err());
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 1);
        assert_eq!(
            detail.messages[0].tool_result.as_ref().unwrap()["details"]["delegateContext"],
            checkpoint(2)
        );
    }

    #[test]
    fn task_snapshot_checkpoint_survives_terminal_settlement_and_late_replays() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        for status in ["completed", "failed", "stopped", "aborted", "timed_out"] {
            for incoming in [None, Some(checkpoint(1)), Some(checkpoint(3))] {
                let session = create_session(&db, None, None, None, None, None).unwrap();
                append_message(&db, &session.id, &task("running"), None).unwrap();
                append_message(
                    &db,
                    &session.id,
                    &with_checkpoint(task("running"), checkpoint(2)),
                    None,
                )
                .unwrap();
                let expected = if incoming == Some(checkpoint(3)) {
                    checkpoint(3)
                } else {
                    checkpoint(2)
                };
                let terminal = incoming.map_or_else(
                    || task(status),
                    |value| with_checkpoint(task(status), value),
                );
                append_message(&db, &session.id, &terminal, None).unwrap();
                append_message(&db, &session.id, &task("running"), None).unwrap();
                // A late requested install must not receive a false acknowledgement.
                assert!(append_message(
                    &db,
                    &session.id,
                    &with_checkpoint(task("running"), checkpoint(4)),
                    None
                )
                .is_err());
                append_message(&db, &session.id, &task(status), None).unwrap();
                let detail = get_session(&db, &session.id).unwrap().unwrap();
                assert_eq!(detail.messages.len(), 1);
                let row = &detail.messages[0];
                assert_eq!(row.content, status);
                let result = row.tool_result.as_ref().unwrap();
                assert_eq!(result["details"]["status"], status);
                assert_eq!(result["details"]["delegateContext"], expected);
            }
        }
    }

    #[test]
    fn task_snapshot_checkpoint_preserves_unknown_raw_record_fields() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &task("running"), None).unwrap();
        let mut before = transcripts::read_transcript(db.data_dir(), &session.id)
            .unwrap()
            .remove(0);
        before.meta.get_or_insert_with(|| json!({}))["futureMetadata"] = json!({"keep": true});
        before.blocks[0]["futureToolField"] = json!(["keep", 3]);
        before
            .blocks
            .as_array_mut()
            .unwrap()
            .push(json!({"type": "futureBlock", "value": 42}));
        transcripts::update_message(db.data_dir(), &session.id, &before).unwrap();
        invalidate_transcript_layout(&session.id);
        append_message(
            &db,
            &session.id,
            &with_checkpoint(task("running"), checkpoint(1)),
            None,
        )
        .unwrap();
        let mut after = transcripts::read_transcript(db.data_dir(), &session.id)
            .unwrap()
            .remove(0);
        after.blocks[0]["result"]["details"]
            .as_object_mut()
            .unwrap()
            .remove("delegateContext");
        assert_eq!(
            serde_json::to_value(after).unwrap(),
            serde_json::to_value(before).unwrap()
        );
    }

    #[test]
    fn task_snapshot_checkpoint_binds_first_install_and_resumed_chain_to_durable_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        append_message(&db, &session.id, &task("running"), None).unwrap();
        let mut foreign = checkpoint(1);
        foreign["delegateSessionId"] = json!("foreign-root");
        assert!(append_message(
            &db,
            &session.id,
            &with_checkpoint(task("running"), foreign),
            None
        )
        .is_err());
        append_message(&db, &session.id, &task("completed"), None).unwrap();
        let mut predecessor = "delegate".to_owned();
        for generation in [2, 3] {
            let owner = format!("resume-{generation}");
            let mut receipt = task("running");
            receipt.id = format!("call-{generation}");
            receipt.tool_call_id = Some(receipt.id.clone());
            let details = &mut receipt.tool_result.as_mut().unwrap()["details"];
            details["delegationId"] = json!(owner);
            details["resumedFrom"] = json!(predecessor);
            append_message(&db, &session.id, &receipt, None).unwrap();
            append_message(
                &db,
                &session.id,
                &with_checkpoint(receipt.clone(), checkpoint(generation)),
                None,
            )
            .unwrap();
            let mut settled = receipt.clone();
            settled.tool_result.as_mut().unwrap()["details"]["status"] = json!("completed");
            append_message(&db, &session.id, &settled, None).unwrap();
            predecessor = owner;
        }
        let mut broken = task("running");
        broken.id = "broken-call".into();
        broken.tool_call_id = Some(broken.id.clone());
        broken.tool_result.as_mut().unwrap()["details"]["delegationId"] = json!("broken");
        broken.tool_result.as_mut().unwrap()["details"]["resumedFrom"] = json!("missing");
        append_message(&db, &session.id, &broken, None).unwrap();
        assert!(append_message(
            &db,
            &session.id,
            &with_checkpoint(broken, checkpoint(4)),
            None
        )
        .is_err());
        let detail = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(detail.messages.len(), 4);
        for (index, generation) in [(1, 2), (2, 3)] {
            assert_eq!(
                detail.messages[index].tool_result.as_ref().unwrap()["details"]["delegateContext"],
                checkpoint(generation)
            );
        }
    }

    #[test]
    fn task_snapshot_checkpoint_resumes_from_durable_history_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let initial = task("running");
        append_message(&db, &session.id, &initial, None).unwrap();
        let child_rows = |prefix: &str, parent: &str| -> Vec<UiMessage> {
            vec![
                serde_json::from_value(json!({
                    "id": format!("{prefix}-assistant"), "role": "assistant",
                    "content": "Inspection: café, 中文, 🦀", "status": "complete",
                    "createdAt": "2026-11-13T06:22:45Z",
                    "parentToolCallId": parent, "agentName": "fixer"
                })).unwrap(),
                serde_json::from_value(json!({
                    "id": format!("{prefix}-tool"), "role": "tool", "toolName": "Read",
                    "toolCallId": format!("{prefix}-tool"), "toolArgs": {"path": "fixture.txt"},
                    "toolResult": {"content": [{"type": "text", "text": "原始内容 café"}], "details": {"lines": 2}},
                    "content": "原始内容 café", "status": "complete", "toolStatus": "success",
                    "createdAt": "2026-11-13T06:22:46Z", "toolDurationMs": 3,
                    "parentToolCallId": parent, "agentName": "fixer"
                })).unwrap(),
            ]
        };
        for row in child_rows("original", "task-call") {
            append_message(&db, &session.id, &row, None).unwrap();
        }
        let original_children = serde_json::to_value(
            &transcripts::read_transcript(db.data_dir(), &session.id).unwrap()[1..],
        )
        .unwrap();
        let mut first = checkpoint(1);
        first["checkpoint"]["summary"] = json!("Résumé de l’inspection: 中文与🦀 сохраняются.");
        first["checkpoint"]["throughMessageId"] = json!("task-call:tool:original-tool");
        append_message(
            &db,
            &session.id,
            &with_checkpoint(initial.clone(), first.clone()),
            None,
        )
        .unwrap();
        append_message(&db, &session.id, &task("completed"), None).unwrap();
        let original_history =
            serde_json::to_value(transcripts::read_transcript(db.data_dir(), &session.id).unwrap())
                .unwrap();
        assert_eq!(original_history.as_array().unwrap().len(), 3);
        assert_eq!(
            serde_json::to_value(&original_history.as_array().unwrap()[1..]).unwrap(),
            original_children
        );
        drop(db);
        // A new host process has no cached transcript layout.
        invalidate_transcript_layout(&session.id);

        let db = Database::open(&path).unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 3);
        let original = &restored.messages[0];
        assert_eq!(
            original.tool_result.as_ref().unwrap()["details"]["delegateContext"],
            first
        );
        assert_eq!(
            original.tool_result.as_ref().unwrap()["details"]["status"],
            "completed"
        );
        let predecessor = original.tool_result.as_ref().unwrap()["details"]["delegationId"].clone();
        assert_eq!(
            serde_json::to_value(transcripts::read_transcript(db.data_dir(), &session.id).unwrap())
                .unwrap(),
            original_history
        );
        let mut resumed = task("running");
        resumed.id = "resumed-task-call".into();
        resumed.tool_call_id = Some(resumed.id.clone());
        resumed.tool_result.as_mut().unwrap()["details"]["delegationId"] =
            json!("resumed-delegate");
        resumed.tool_result.as_mut().unwrap()["details"]["resumedFrom"] = predecessor;
        append_message(&db, &session.id, &resumed, None).unwrap();
        for row in child_rows("resumed", "resumed-task-call") {
            append_message(&db, &session.id, &row, None).unwrap();
        }
        let resumed_children = serde_json::to_value(
            &transcripts::read_transcript(db.data_dir(), &session.id).unwrap()[4..],
        )
        .unwrap();
        let mut second = checkpoint(2);
        second["delegateSessionId"] = first["delegateSessionId"].clone();
        second["checkpoint"]["summary"] = json!("Reprise: résumé précédent, 新的进展 🦀.");
        second["checkpoint"]["throughMessageId"] = json!("resumed-task-call:tool:resumed-tool");
        append_message(
            &db,
            &session.id,
            &with_checkpoint(resumed.clone(), second.clone()),
            None,
        )
        .unwrap();
        resumed.tool_result.as_mut().unwrap()["details"]["status"] = json!("completed");
        append_message(&db, &session.id, &resumed, None).unwrap();
        let settled_history =
            serde_json::to_value(transcripts::read_transcript(db.data_dir(), &session.id).unwrap())
                .unwrap();
        drop(db);
        invalidate_transcript_layout(&session.id);

        let db = Database::open(&path).unwrap();
        let restored = get_session(&db, &session.id).unwrap().unwrap();
        assert_eq!(restored.messages.len(), 6);
        for (index, expected) in [(0, &first), (3, &second)] {
            let details = &restored.messages[index].tool_result.as_ref().unwrap()["details"];
            assert_eq!(details["status"], "completed");
            assert_eq!(&details["delegateContext"], expected);
        }
        append_message(&db, &session.id, &initial, None).unwrap();
        assert!(append_message(
            &db,
            &session.id,
            &with_checkpoint(initial, checkpoint(3)),
            None
        )
        .is_err());
        let final_history =
            serde_json::to_value(transcripts::read_transcript(db.data_dir(), &session.id).unwrap())
                .unwrap();
        assert_eq!(final_history, settled_history);
        let rows = final_history.as_array().unwrap();
        assert_eq!(serde_json::to_value(&rows[..3]).unwrap(), original_history);
        assert_eq!(serde_json::to_value(&rows[4..]).unwrap(), resumed_children);
        let (count, seq): (i64, i64) = db.conn().query_row(
            "SELECT (SELECT COUNT(*) FROM messages WHERE session_id=?1), last_seq FROM sessions WHERE id=?1",
            [&session.id], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!((count, seq), (6, 6));
    }

    #[test]
    fn task_snapshot_checkpoint_size_is_bounded() {
        let mut value = checkpoint(1);
        value["checkpoint"]["summary"] = json!("x".repeat(super::MAX_DELEGATE_CONTEXT_BYTES));
        assert!(super::checkpoint_order(&value).is_err());
    }
}
