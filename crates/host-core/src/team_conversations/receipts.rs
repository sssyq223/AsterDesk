use super::*;
use std::collections::HashMap;

// Match the exact request, including multiple tool calls in the same Agent turn.
// Addressed human messages own a single entry and one delivery per recipient.
pub(super) const DISPATCH_ENTRY_JOIN: &str = "team_dispatches d
    JOIN team_members sender ON sender.session_id=d.source_session_id AND sender.team_session_id=d.team_session_id
    JOIN team_entries e ON e.team_session_id=d.team_session_id AND (
      (d.source_turn_id='user:'||e.id AND e.speaker_kind='user') OR
      (e.source_turn_id=d.source_turn_id AND e.speaker_member_id=sender.id AND
       e.idempotency_key=CASE
         WHEN d.idempotency_key GLOB 'team-create:*' THEN 'team-create-entry:'||sender.id||':'||substr(d.idempotency_key,13)
         WHEN d.idempotency_key GLOB 'team-send:*' THEN 'team-send:'||sender.id||':'||substr(d.idempotency_key,11)
       END))";

pub(super) const DISPATCH_REPLY_JOIN: &str = "LEFT JOIN team_entries reply
    ON reply.team_session_id=d.team_session_id AND reply.source_turn_id=m.turn_id
    AND reply.idempotency_key='collaboration:'||m.id||':'||m.turn_id";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamDelivery {
    member_id: String,
    status: String,
}

pub(super) fn project(db: &Database, team: &mut TeamConversation, after: i64) -> Result<()> {
    if team.entries.is_empty() {
        return Ok(());
    }
    let mut query = db.conn().prepare_cached(&format!(
        "SELECT e.id, target.id, m.status, reply.id
         FROM {DISPATCH_ENTRY_JOIN}
         JOIN session_collaboration_messages m ON m.id=d.message_id
         JOIN team_members target ON target.team_session_id=d.team_session_id AND target.session_id=m.target_session_id
         {DISPATCH_REPLY_JOIN}
         WHERE d.team_session_id=?1 AND (e.seq BETWEEN ?2 AND ?3 OR reply.seq BETWEEN ?2 AND ?3)
         ORDER BY d.created_at, d.rowid"))?;
    let end = after.saturating_add(team.entries.len() as i64);
    let mut rows = query.query(params![team.id, after.saturating_add(1), end])?;
    let mut entries: HashMap<_, _> = team.entries.iter_mut().map(|e| (e.id.clone(), e)).collect();
    while let Some(row) = rows.next()? {
        let request: String = row.get(0)?;
        if let Some(entry) = entries.get_mut(&request) {
            entry.deliveries.push(TeamDelivery {
                member_id: row.get(1)?,
                status: row.get(2)?,
            });
        }
        if let Some(reply) = row.get::<_, Option<String>>(3)? {
            if let Some(entry) = entries.get_mut(&reply) {
                entry.reply_to_entry_id = Some(request);
            }
        }
    }
    Ok(())
}

/// A desktop user selects roster IDs. Never accept session IDs or permissions
/// from the caller. The existing collaboration outbox owns admission and retry.
pub(crate) fn address(
    db: &Database,
    team_id: &str,
    text: &str,
    key: &str,
    ids: &[String],
) -> Result<TeamEntry> {
    const PLUGIN: &str = "pi.session-orchestrator";
    let key = format!("address:{}", validate_text(key, 160, "idempotencyKey")?);
    if ids.is_empty() || ids.len() > MAX_ACTIVE_DISPATCHES as usize + 1 {
        return Err(anyhow!("LIMIT_EXCEEDED: invalid recipient count"));
    }
    let tx = db.conn().unchecked_transaction()?;
    let mut targets = std::collections::BTreeSet::new();
    let mut notify = false;
    for id in ids {
        let target: String = tx
            .query_row(
                "SELECT tm.session_id FROM team_members tm JOIN sessions s ON s.id=tm.session_id
             WHERE tm.team_session_id=?1 AND tm.id=?2 AND s.deleted_at IS NULL",
                params![team_id, id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| anyhow!("INVALID_ARGUMENT: missing or inactive team member"))?;
        if target == team_id {
            notify = true;
        } else {
            targets.insert(target);
        }
    }
    if targets.is_empty() {
        return Err(anyhow!("INVALID_ARGUMENT: a member is required"));
    }
    let entry = append_entry_in_transaction(
        db,
        AppendEntryInput {
            team_id,
            kind: "message",
            speaker_kind: "user",
            speaker_member_id: None,
            text,
            idempotency_key: Some(&key),
            source_turn_id: None,
        },
    )?;
    let source = format!("user:{}", entry.id);
    let existing:Vec<(String,bool)>=tx.prepare("SELECT m.target_session_id,m.notify_on_completion FROM team_dispatches d
        JOIN session_collaboration_messages m ON m.id=d.message_id WHERE d.team_session_id=?1 AND d.source_turn_id=?2 ORDER BY m.target_session_id")?
        .query_map(params![team_id,source],|r| Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    if !existing.is_empty() {
        if existing
            != targets
                .into_iter()
                .map(|id| (id, notify))
                .collect::<Vec<_>>()
        {
            return Err(anyhow!("IDEMPOTENCY_CONFLICT: different recipients"));
        }
    } else {
        for target in targets {
            let dispatch_key = format!("{source}:{target}");
            membership::check_dispatch_budget(
                db,
                team_id,
                PLUGIN,
                team_id,
                &source,
                &dispatch_key,
            )?;
            let message = crate::session_collaboration::send_record(
                db,
                &serde_json::json!({
                    "sourceSessionId":team_id,"pluginId":PLUGIN,"content":entry.text,
                    "idempotencyKey":dispatch_key,"notifyOnCompletion":notify
                }),
                &target,
                "message",
            )?;
            membership::record_dispatch_budget(
                db,
                team_id,
                PLUGIN,
                team_id,
                &source,
                &dispatch_key,
                &message.id,
            )?;
        }
    }
    tx.commit()?;
    Ok(entry)
}

/// Recover the user entry that requested this Leader callback, if any.
pub(super) fn addressed_round(db: &Database, team: &str, turn: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .query_row(
            "SELECT d.source_turn_id FROM session_collaboration_messages receipt
         JOIN team_dispatches d ON d.message_id=receipt.reply_to_message_id
         WHERE receipt.kind='completion' AND receipt.turn_id=?1 AND receipt.target_session_id=?2
           AND d.team_session_id=?2 AND d.source_session_id=?2 AND d.source_turn_id GLOB 'user:*'",
            params![turn, team],
            |row| row.get(0),
        )
        .optional()?)
}
