//! Host-only delivery cards. Main owns the live waiter; SQLite never replays a reply.
use super::{resources, session_binding, Binding, Database, PluginManager};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) const LOOP_GUARD: &str = "revision_loop_guard";
const INVALID: &str = "INVALID_PARAMS: invalid expert confirmation";
const STALE: &str = "NOT_FOUND: expert confirmation unavailable";

fn fields(value: &Value, allowed: &[&str]) -> Result<()> {
    let object = value.as_object().context(INVALID)?;
    ensure!(
        object.keys().all(|k| allowed.contains(&k.as_str())),
        INVALID
    );
    Ok(())
}

fn text(value: &Value, max: usize) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && !s.contains('\0') && s.chars().count() <= max)
        .context(INVALID)
}

fn identifier(value: &Value) -> Result<&str> {
    let id = text(value, 64)?;
    ensure!(
        id == id.trim() && !id.chars().any(char::is_control),
        INVALID
    );
    Ok(id)
}

fn validate(card: &Value, check: &str) -> Result<()> {
    fields(card, &["title", "summary", "previewFilePath", "actions"])?;
    text(&card["title"], 256)?;
    ensure!(text(&card["summary"], 8192)?.len() <= 8192, INVALID);
    if let Some(value) = card.get("previewFilePath") {
        let path = text(value, 1024)?;
        ensure!(
            path.len() <= 1024
                && !path.contains(':')
                && !path.chars().any(char::is_control)
                && path
                    .split(['/', '\\'])
                    .all(|part| !matches!(part, "" | "." | "..") && !part.ends_with(['.', ' '])),
            INVALID
        );
    }
    let actions = card["actions"].as_array().context(INVALID)?;
    ensure!((1..=8).contains(&actions.len()), INVALID);
    let mut ids = HashSet::new();
    for action in actions {
        fields(action, &["id", "label", "variant", "allowNote"])?;
        ensure!(ids.insert(text(&action["id"], 64)?), INVALID);
        text(&action["label"], 128)?;
        if let Some(variant) = action.get("variant") {
            ensure!(
                matches!(variant.as_str(), Some("primary" | "secondary" | "danger")),
                INVALID
            );
        }
        if let Some(allow) = action.get("allowNote") {
            ensure!(allow.is_boolean(), INVALID);
        }
    }
    if check == LOOP_GUARD {
        ensure!(ids == HashSet::from(["continue", "stop"]), INVALID);
    }
    Ok(())
}

struct Card {
    id: String,
    turn: String,
    binding: Binding,
    check: String,
    confirmation: Value,
    pending: bool,
}

impl Card {
    fn response(&self, session: &str) -> Value {
        json!({"card":{
            "sessionId":session,"turnId":self.turn,"confirmationId":self.id,"checkId":self.check,
            "confirmation":self.confirmation,"status":if self.pending {"pending"} else {"interrupted"}
        }})
    }

    fn authorize(&self, db: &Database, manager: &PluginManager, session: &str) -> Result<()> {
        let execution =
            resources::authorized_checks(db, manager, session, &self.binding, &self.turn)?
                .execution
                .context("PERMISSION_DENIED: executable expert required")?;
        ensure!(
            execution
                .checks
                .iter()
                .any(|c| self.check == c.id || self.check == LOOP_GUARD),
            "PERMISSION_DENIED: delivery check required"
        );
        Ok(())
    }
}

fn load(db: &Database, session: &str) -> Result<Option<Card>> {
    let mut stmt = db.conn().prepare_cached(
        "SELECT confirmation_id,turn_id,plugin_id,expert_id,bound_version,check_id,confirmation_json,status
         FROM expert_confirmations WHERE session_id=?1",
    )?;
    let mut rows = stmt.query([session])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let card = Card {
        id: row.get(0)?,
        turn: row.get(1)?,
        binding: Binding {
            plugin_id: row.get(2)?,
            expert_id: row.get(3)?,
            bound_version: row.get(4)?,
        },
        check: row.get(5)?,
        confirmation: serde_json::from_str(&row.get::<_, String>(6)?)?,
        pending: row.get::<_, String>(7)? == "pending",
    };
    validate(&card.confirmation, &card.check)?;
    Ok(Some(card))
}

fn create(db: &Database, manager: &PluginManager, session: &str, p: &Value) -> Result<Value> {
    fields(
        p,
        &[
            "sessionId",
            "turnId",
            "binding",
            "checkId",
            "candidateDigest",
            "confirmation",
        ],
    )?;
    let digest = p["candidateDigest"].as_str().context(INVALID)?;
    ensure!(
        digest.len() == 64 && digest.bytes().all(|c| c.is_ascii_hexdigit()),
        INVALID
    );
    ensure!(p["binding"].is_object(), INVALID);
    let check = identifier(&p["checkId"])?;
    validate(&p["confirmation"], check)?;
    let card = Card {
        id: Uuid::new_v4().to_string(),
        turn: identifier(&p["turnId"])?.into(),
        binding: Binding::deserialize(&p["binding"]).context(INVALID)?,
        check: check.into(),
        confirmation: p["confirmation"].clone(),
        pending: true,
    };
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    card.authorize(db, manager, session)?;
    // A new request supersedes the previous inert card, never a live waiter.
    tx.execute(
        "DELETE FROM expert_confirmations WHERE session_id=?1 AND status='interrupted'",
        [session],
    )?;
    let inserted = tx.execute(
        "INSERT INTO expert_confirmations(confirmation_id,session_id,turn_id,plugin_id,expert_id,
            bound_version,check_id,candidate_digest,confirmation_json,status)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'pending')
         ON CONFLICT(session_id) WHERE status='pending' DO NOTHING",
        params![
            card.id,
            session,
            card.turn,
            card.binding.plugin_id,
            card.binding.expert_id,
            card.binding.bound_version,
            card.check,
            digest,
            card.confirmation.to_string()
        ],
    )?;
    ensure!(inserted == 1, "EXPERT_CONFIRMATION_PENDING: pending card");
    tx.commit()?;
    Ok(card.response(session))
}

fn interrupt(db: &Database, session: &str, turn: &str) -> Result<()> {
    db.conn().execute(
        "UPDATE expert_confirmations SET status='interrupted'
         WHERE session_id=?1 AND turn_id=?2 AND status='pending'
           AND EXISTS(SELECT 1 FROM available_sessions WHERE id=?1 AND deleted_at IS NULL)",
        [session, turn],
    )?;
    Ok(())
}

fn reply(card: &Card, params: &Value) -> Result<Value> {
    let action_id = text(&params["actionId"], 64)?;
    let action = card.confirmation["actions"]
        .as_array()
        .context(INVALID)?
        .iter()
        .find(|a| a["id"] == action_id)
        .context(INVALID)?;
    let mut reply = json!({"confirmationId":card.id,"actionId":action_id});
    if let Some(value) = params.get("note") {
        let note = value.as_str().context(INVALID)?;
        ensure!(note.len() <= 4096 && !note.contains('\0'), INVALID);
        if !note.is_empty() {
            ensure!(action["allowNote"] == true, INVALID);
            reply["note"] = json!(note);
        }
    }
    Ok(json!({"reply":reply}))
}

pub(crate) fn handle(
    db: &Database,
    manager: &PluginManager,
    session: &str,
    operation: &str,
    p: &Value,
) -> Result<Value> {
    match operation {
        "create" => return create(db, manager, session, p),
        "interrupt" => {
            fields(p, &["sessionId", "turnId"])?;
            interrupt(db, session, identifier(&p["turnId"])?)?;
            return Ok(json!({"ok":true}));
        }
        "dismiss" => {
            fields(p, &["sessionId", "confirmationId"])?;
            session_binding(db, session)?.context(STALE)?;
            let n = db.conn().execute(
                "DELETE FROM expert_confirmations WHERE session_id=?1 AND confirmation_id=?2 AND status='interrupted'",
                [session, identifier(&p["confirmationId"])?])?;
            ensure!(n == 1, STALE);
            return Ok(json!({"ok":true}));
        }
        "get" => fields(p, &["sessionId"])?,
        "resolve" => fields(p, &["sessionId", "confirmationId", "actionId", "note"])?,
        _ => bail!(INVALID),
    }
    let tx = db.conn().unchecked_transaction()?;
    let binding = session_binding(db, session)?;
    let Some(mut card) = load(db, session)? else {
        ensure!(operation == "get", STALE);
        return Ok(json!({"card":null}));
    };
    ensure!(
        binding.is_some_and(|(current, _)| current == card.binding),
        STALE
    );
    if operation == "resolve" {
        ensure!(
            card.pending && identifier(&p["confirmationId"])? == card.id,
            STALE
        );
    }
    if card.pending {
        if let Err(error) = card.authorize(db, manager, session) {
            // A lost grant cannot be revived by re-enabling the plugin later.
            interrupt(db, session, &card.turn)?;
            tx.commit()?;
            let reason = error.to_string();
            if operation == "resolve"
                || !matches!(
                    reason.split_once(':').map(|(code, _)| code),
                    Some("EXPERT_UNAVAILABLE" | "EXPERT_VERSION_STALE" | "PERMISSION_DENIED")
                )
            {
                return Err(error);
            }
            card.pending = false;
            return Ok(card.response(session));
        }
    }
    if operation == "get" {
        return Ok(card.response(session));
    }
    let response = reply(&card, p)?;
    let consumed = tx.execute(
        "DELETE FROM expert_confirmations
        WHERE session_id=?1 AND confirmation_id=?2 AND status='pending'",
        [session, &card.id],
    )?;
    ensure!(consumed == 1, STALE);
    tx.commit()?;
    Ok(response)
}
