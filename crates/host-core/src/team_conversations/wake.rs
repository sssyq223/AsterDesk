use crate::{
    db::{now_ms, Database},
    session_collaboration::Message,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};

// Creation delegates work to an owning member. Ordinary member exchanges are
// room contributions, whose acknowledgements must not restart their senders.
pub(crate) const MEMBER_EXCHANGES_SQL: &str = "SELECT message_id FROM team_dispatches
    WHERE source_session_id<>team_session_id AND idempotency_key GLOB 'team-send:*'";

// Follow Host-recorded dispatches, including peer handoffs, back to the
// Leader turn (or human question) that owns the work. Never group by prose.
pub(crate) const ROUTES_SQL: &str = "team_routes(message_id,team_session_id,source_turn_id) AS (
    SELECT d.message_id,d.team_session_id,d.source_turn_id FROM team_dispatches d
    JOIN session_collaboration_messages m ON m.id=d.message_id
      AND m.plugin_id=d.plugin_id AND m.source_session_id=d.source_session_id
    WHERE d.source_session_id=d.team_session_id AND (?1 IS NULL OR d.team_session_id=?1)
    UNION
    SELECT child.message_id,parent.team_session_id,parent.source_turn_id
    FROM team_routes parent
    JOIN session_collaboration_messages original ON original.id=parent.message_id
    JOIN team_dispatches child ON child.source_turn_id=original.turn_id
      AND child.source_session_id=original.target_session_id
      AND child.team_session_id=parent.team_session_id
      AND child.source_session_id<>child.team_session_id
    JOIN session_collaboration_messages delivery ON delivery.id=child.message_id
      AND delivery.plugin_id=child.plugin_id AND delivery.source_session_id=child.source_session_id
)";

pub(crate) const WAKES_SQL: &str = "leader_wake_routes AS (
    SELECT notice.id,route.team_session_id,route.source_turn_id
    FROM session_collaboration_messages notice JOIN team_routes route
      ON route.message_id=CASE WHEN notice.kind='completion'
        THEN notice.reply_to_message_id ELSE notice.id END
    JOIN session_collaboration_messages original ON original.id=route.message_id
    WHERE notice.target_session_id=route.team_session_id
      AND (notice.kind='message' OR (notice.kind='completion'
        AND notice.plugin_id=original.plugin_id AND notice.source_session_id=original.target_session_id
        AND original.notify_on_completion=1))
)";

pub(super) fn source_round(db: &Database, notice: &Message) -> Result<Option<(String, String)>> {
    Ok(db
        .conn()
        .query_row(
            &format!(
                "WITH RECURSIVE {ROUTES_SQL}, {WAKES_SQL}
          SELECT team_session_id,source_turn_id FROM leader_wake_routes WHERE id=?2"
            ),
            params![notice.target_session_id, notice.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub(super) fn failure_context(db: &Database, team: &str, round: &str) -> Result<String> {
    let mut statement = db.conn().prepare(&format!(
        "WITH RECURSIVE {ROUTES_SQL}
         SELECT member.name,delivery.status FROM team_routes route
         JOIN session_collaboration_messages delivery ON delivery.id=route.message_id
         JOIN team_members member ON member.team_session_id=route.team_session_id
           AND member.session_id=delivery.target_session_id
         WHERE route.team_session_id=?1 AND route.source_turn_id=?2
           AND delivery.target_session_id<>route.team_session_id
           AND delivery.status IN ('failed','cancelled','interrupted')
         ORDER BY delivery.created_at LIMIT 32"
    ))?;
    let rows = statement.query_map(params![team, round], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut text = String::new();
    for row in rows {
        let (name, status) = row?;
        text.push_str(&format!("[{name}] {status}\n"));
    }
    Ok(text)
}

/// A durable receipt remains queryable after its redundant wake is consumed.
/// Group only callbacks from the same source turn. User rounds stay distinct.
pub(crate) fn claim(db: &Database, notice: &Message) -> Result<()> {
    if super::executions::claim_handoff(db, notice)? {
        return Ok(());
    }
    let Some((team, source_turn)) = source_round(db, notice)? else {
        return Ok(());
    };
    if !crate::session_collaboration::pending_callbacks(db, Some(&team))?
        .iter()
        .any(|m| m.id == notice.id)
    {
        return Err(anyhow!(
            "CONFLICT: team result is waiting for member work or another result"
        ));
    }
    db.conn().execute(
        &format!(
            "WITH RECURSIVE {ROUTES_SQL}, {WAKES_SQL}
         UPDATE session_collaboration_messages SET status='cancelled',updated_at=?4
         WHERE id<>?2 AND status='queued' AND turn_id IS NULL
           AND NOT EXISTS(SELECT 1 FROM kv WHERE ns='team.execution.handoffs.v1' AND key=session_collaboration_messages.id) AND id IN (
           SELECT id FROM leader_wake_routes WHERE team_session_id=?1 AND source_turn_id=?3)"
        ),
        params![team, notice.id, source_turn, now_ms()],
    )?;
    Ok(())
}
