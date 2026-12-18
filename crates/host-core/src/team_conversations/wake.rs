use crate::{
    db::{now_ms, Database},
    session_collaboration::Message,
};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};

/// A durable receipt remains queryable after its redundant wake is consumed.
/// Group only callbacks from the same source turn. User rounds stay distinct.
pub(crate) fn claim(db: &Database, notice: &Message) -> Result<()> {
    if notice.kind != "completion" {
        return Ok(());
    }
    let scope: Option<(String, String)> = db
        .conn()
        .query_row(
            "SELECT d.team_session_id,d.source_turn_id FROM team_dispatches d
         WHERE d.message_id=?1 AND d.team_session_id=?2 AND d.source_session_id=?2",
            params![notice.reply_to_message_id, notice.target_session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((team, source_turn)) = scope else {
        return Ok(());
    };
    if !crate::session_collaboration::pending_callbacks(db, Some(&team))?
        .iter()
        .any(|m| m.id == notice.id)
    {
        return Err(anyhow!(
            "CONFLICT: team completion is waiting for member work or another receipt"
        ));
    }
    db.conn().execute(
        "UPDATE session_collaboration_messages SET status='cancelled',updated_at=?4
         WHERE kind='completion' AND target_session_id=?1 AND id<>?2
           AND status='queued' AND turn_id IS NULL AND reply_to_message_id IN (
             SELECT message_id FROM team_dispatches WHERE team_session_id=?1 AND source_session_id=?1 AND source_turn_id=?3)",
        params![team,notice.id,source_turn,now_ms()])?;
    Ok(())
}
