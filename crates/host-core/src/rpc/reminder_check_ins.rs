use crate::db::{
    reminder_check_ins::{apply, claim, current, safe_number, snapshot, Action, Entry},
    reminder_series, Database,
};
use crate::sessions;
use anyhow::{ensure, Context, Result};
use rusqlite::Transaction;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct List {
    session_id: String,
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    session_id: String,
    message_id: String,
    request_id: String,
    expected_revision: i64,
    #[serde(flatten)]
    fields: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckIn {
    checked: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimRequest {
    session_id: String,
    message_id: String,
    expected_revision: i64,
    now: i64,
}

fn source(
    db: &Database,
    tx: &Transaction<'_>,
    session_id: &str,
    message_id: &str,
    revision: i64,
) -> Result<Entry> {
    ensure!(
        valid_id(session_id)
            && message_id
                .strip_prefix("assistant-reminder:")
                .is_some_and(valid_id)
            && safe_number(revision),
        "INVALID_PARAMS: invalid reminder source or revision"
    );
    // Main verifies the current assistant and delivery ledger. Check both the
    // index and the live transcript before accepting even a replay here.
    let entry = current(tx, session_id, message_id)?;
    ensure!(
        sessions::get_session_message(db, session_id, message_id)?
            .is_some_and(|message| message.role == "assistant"),
        "NOT_FOUND: reminder message not found in session"
    );
    Ok(entry)
}

fn validate_request_id(request_id: &str) -> Result<()> {
    ensure!(
        (1..=256).contains(&request_id.len())
            && request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
        "INVALID_PARAMS: invalid requestId"
    );
    Ok(())
}

fn edit(db: &Database, method: &str, params: Value) -> Result<Value> {
    let Edit {
        session_id,
        message_id,
        request_id,
        expected_revision,
        fields,
    } = serde_json::from_value(params).context("INVALID_PARAMS: invalid reminder edit")?;
    // Parse the entire remaining object, so action-specific unknown fields
    // cannot be silently discarded by serde's flattened struct handling.
    let action = if method == "assistant.setReminderCheckIn" {
        let CheckIn { checked } =
            serde_json::from_value(fields).context("INVALID_PARAMS: invalid check-in request")?;
        Action::Check { checked }
    } else {
        serde_json::from_value(fields).context("INVALID_PARAMS: invalid follow-up request")?
    };
    validate_request_id(&request_id)?;
    let tx = db.conn().unchecked_transaction()?;
    let entry = source(db, &tx, &session_id, &message_id, expected_revision)?;
    let outcome = apply(
        &tx,
        &session_id,
        &request_id,
        expected_revision,
        action,
        entry,
    )?;
    let entries = snapshot(&tx, &session_id)?;
    tx.commit()?;
    Ok(json!({"outcome": outcome, "entries": entries}))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppendRequest {
    session_id: String,
    message_id: String,
    expected_revision: i64,
    now: i64,
    message: FollowUpMessage,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FollowUpMessage {
    id: String,
    role: String,
    status: String,
    content: String,
    created_at: String,
}

fn append_follow_up(db: &Database, params: Value) -> Result<Value> {
    let AppendRequest {
        session_id,
        message_id,
        expected_revision,
        now,
        message,
    } = serde_json::from_value(params).context("INVALID_PARAMS: invalid follow-up delivery")?;
    let suffix = message_id
        .strip_prefix("assistant-reminder:")
        .context("INVALID_PARAMS: invalid source")?;
    let round = [1u8, 2]
        .into_iter()
        .find(|round| message.id == format!("assistant-followup:{round}:{suffix}"))
        .context("INVALID_PARAMS: invalid follow-up id")?;
    ensure!(
        message.role == "assistant" && message.status == "complete" && safe_number(now),
        "INVALID_PARAMS: invalid follow-up message"
    );
    // Acquire the writer lock before touching JSONL, not on the first index insert.
    let tx = Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)?;
    let entry = source(db, &tx, &session_id, &message_id, expected_revision)?;
    if !entry.allows_append(expected_revision, round, now) {
        return Ok(json!({"accepted":false}));
    }
    let message: sessions::UiMessage = serde_json::from_value(serde_json::to_value(message)?)?;
    let existing = sessions::append_reserved_reminder(db, &tx, &session_id, message)?;
    tx.commit()?;
    Ok(json!({"accepted":true,"recovered":existing.is_some(),"message":existing}))
}

fn validate_series(session: &str, series: &str, revision: i64, zone: &str) -> Result<()> {
    // Main resolves IANA names. Reject malformed components and compare the
    // supplied zone exactly against the persisted grant at enrollment.
    let valid_zone = zone.len() <= 128
        && zone.split('/').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-'))
        })
        && (zone.contains('/') || matches!(zone, "UTC" | "GMT"));
    ensure!(
        valid_id(session)
            && valid_id(series)
            && series
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && safe_number(revision)
            && valid_zone,
        "INVALID_PARAMS: invalid series, revision or time zone"
    );
    Ok(())
}

fn set_series(db: &Database, params: Value) -> Result<Value> {
    let edit: reminder_series::Edit =
        serde_json::from_value(params).context("INVALID_PARAMS: invalid series policy")?;
    validate_request_id(&edit.request_id)?;
    validate_series(
        &edit.session_id,
        &edit.series_id,
        edit.expected_revision,
        &edit.time_zone,
    )?;
    ensure!(
        safe_number(edit.from_due_at),
        "INVALID_PARAMS: invalid series start"
    );
    let tx = Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)?;
    let outcome = reminder_series::apply(&tx, &edit)?;
    tx.commit()?;
    Ok(json!({"outcome":outcome}))
}

fn enroll_series(db: &Database, params: Value) -> Result<Value> {
    let input: reminder_series::Enrollment =
        serde_json::from_value(params).context("INVALID_PARAMS: invalid series enrollment")?;
    validate_series(
        &input.session_id,
        &input.series_id,
        input.expected_revision,
        &input.time_zone,
    )?;
    ensure!(
        [input.due_at, input.delivered_at, input.now]
            .into_iter()
            .all(safe_number),
        "INVALID_PARAMS: invalid series times"
    );
    let tx = Transaction::new_unchecked(db.conn(), rusqlite::TransactionBehavior::Immediate)?;
    let entry = source(
        db,
        &tx,
        &input.session_id,
        &input.message_id,
        input.expected_revision,
    )?;
    let applied = reminder_series::enroll(&tx, &input, entry)?;
    tx.commit()?;
    Ok(json!({"applied":applied}))
}

pub(super) fn dispatch(db: &Database, method: &str, params: Value) -> Result<Value> {
    ensure!(
        params.is_object(),
        "INVALID_PARAMS: expected reminder object"
    );
    match method {
        "assistant.setReminderSeriesPolicy" => set_series(db, params),
        "assistant.enrollReminderSeries" => enroll_series(db, params),
        "assistant.reminderCheckIns" | "assistant.reminderSeriesPolicies" => {
            let list: List =
                serde_json::from_value(params).context("INVALID_PARAMS: sessionId required")?;
            ensure!(
                valid_id(&list.session_id),
                "INVALID_PARAMS: invalid sessionId"
            );
            if method == "assistant.reminderSeriesPolicies" {
                return Ok(
                    json!({"policies": reminder_series::policies(db.conn(), &list.session_id)?,"configurable":true}),
                );
            }
            Ok(json!({"entries": snapshot(db.conn(), &list.session_id)?}))
        }
        "assistant.setReminderCheckIn" | "assistant.setReminderFollowUp" => {
            edit(db, method, params)
        }
        "assistant.appendReminderFollowUp" => append_follow_up(db, params),
        "assistant.claimReminderFollowUp" => {
            let ClaimRequest {
                session_id,
                message_id,
                expected_revision,
                now,
            } = serde_json::from_value(params)
                .context("INVALID_PARAMS: invalid follow-up claim")?;
            ensure!(safe_number(now), "INVALID_PARAMS: invalid claim time");
            let tx = db.conn().unchecked_transaction()?;
            let entry = source(db, &tx, &session_id, &message_id, expected_revision)?;
            let result = claim(&tx, &session_id, expected_revision, now, entry)?;
            tx.commit()?;
            Ok(serde_json::to_value(result)?)
        }
        _ => anyhow::bail!("INVALID_PARAMS: unknown reminder method"),
    }
}
