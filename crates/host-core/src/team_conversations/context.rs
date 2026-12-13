use anyhow::Result;
use rusqlite::{params, OptionalExtension};

use crate::{
    db::Database,
    session_collaboration::{Message, TeamMemberRuntimeContext, TeamRuntimeMember},
};

const MAX_CONTEXT_DISCUSSION_CHARS: usize = 12_000;
const MAX_CONTEXT_DISCUSSION_ENTRIES: i64 = 24;
const MAX_CONTEXT_ENTRY_CHARS: usize = 4_000;

/// Return a role context only when the Host ledger records this exact message
/// as a team dispatch to a current member session.
pub(crate) fn dispatch_context(
    db: &Database,
    message: &Message,
) -> Result<Option<TeamMemberRuntimeContext>> {
    let target = db
        .conn()
        .query_row(
            "SELECT tm.team_session_id, tm.id
             FROM team_dispatches dispatch
             JOIN team_members tm ON tm.team_session_id=dispatch.team_session_id
               AND tm.session_id=?2
             WHERE dispatch.message_id=?1
               AND dispatch.plugin_id=?3
               AND dispatch.source_session_id=?4
               AND dispatch.team_session_id=tm.team_session_id",
            params![
                message.id,
                message.target_session_id,
                message.plugin_id,
                message.source_session_id
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((team_id, member_id)) = target else {
        return Ok(None);
    };
    build_context(db, &team_id, &member_id)
}

/// Return temporary context for the actual Leader session only. A normal
/// Agent session or a directly opened member session receives no team role.
pub(crate) fn leader_context(
    db: &Database,
    session_id: &str,
) -> Result<Option<TeamMemberRuntimeContext>> {
    let leader_id = db
        .conn()
        .query_row(
            "SELECT member.id
             FROM team_conversations team
             JOIN sessions session ON session.id=team.session_id
             JOIN team_members member ON member.team_session_id=team.session_id
               AND member.session_id=team.session_id
             WHERE team.session_id=?1 AND session.deleted_at IS NULL",
            [session_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    match leader_id {
        Some(member_id) => build_context(db, session_id, &member_id),
        None => Ok(None),
    }
}

/// Resolve a Host-recorded team route for settlement projection. Legacy
/// leader-to-existing-session links are handled by the caller separately.
pub(crate) fn dispatch_team(db: &Database, message: &Message) -> Result<Option<String>> {
    Ok(db
        .conn()
        .query_row(
            "SELECT team_session_id FROM team_dispatches
             WHERE message_id=?1 AND plugin_id=?2 AND source_session_id=?3",
            params![message.id, message.plugin_id, message.source_session_id],
            |row| row.get(0),
        )
        .optional()?)
}

fn build_context(
    db: &Database,
    team_id: &str,
    member_id: &str,
) -> Result<Option<TeamMemberRuntimeContext>> {
    let member = db
        .conn()
        .query_row(
            "SELECT member.id, member.session_id, member.name, member.role,
                    member.instructions, member.depth
             FROM team_members member
             JOIN sessions session ON session.id=member.session_id
             WHERE member.id=?1 AND member.team_session_id=?2
               AND session.deleted_at IS NULL",
            params![member_id, team_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((member_id, _session_id, name, role, instructions, depth)) = member else {
        return Ok(None);
    };

    let mut statement = db.conn().prepare(
        "SELECT member.id, member.name, COALESCE(member.role, ''), member.depth
         FROM team_members member
         JOIN sessions session ON session.id=member.session_id
         WHERE member.team_session_id=?1 AND session.deleted_at IS NULL
         ORDER BY member.depth, member.created_at, member.id",
    )?;
    let members = statement
        .query_map([team_id], |row| {
            Ok(TeamRuntimeMember {
                id: row.get(0)?,
                name: row.get(1)?,
                role: row.get(2)?,
                depth: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(Some(TeamMemberRuntimeContext {
        team_id: team_id.to_owned(),
        member_id,
        name,
        role: role.unwrap_or_default(),
        instructions,
        depth,
        members,
        discussion: recent_discussion(db, team_id)?,
    }))
}

fn recent_discussion(db: &Database, team_id: &str) -> Result<String> {
    let mut statement = db.conn().prepare(
        "SELECT speaker_name, text FROM team_entries
         WHERE team_session_id=?1 ORDER BY seq DESC LIMIT ?2",
    )?;
    let mut entries = statement
        .query_map(params![team_id, MAX_CONTEXT_DISCUSSION_ENTRIES], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    entries.reverse();

    let mut newest_first = Vec::new();
    let mut remaining = MAX_CONTEXT_DISCUSSION_CHARS;
    for (speaker, text) in entries.into_iter().rev() {
        let label = format!("[{speaker}] ");
        let label_chars = label.chars().count();
        if remaining <= label_chars + 1 {
            break;
        }
        let text_budget = (remaining - label_chars - 1).min(MAX_CONTEXT_ENTRY_CHARS);
        let text_chars = text.chars().count();
        let clipped = if text_chars > text_budget {
            let suffix = text
                .chars()
                .skip(text_chars - text_budget + 1)
                .collect::<String>();
            format!("…{suffix}")
        } else {
            text
        };
        let line = format!("{label}{clipped}");
        remaining = remaining.saturating_sub(line.chars().count() + 1);
        newest_first.push(line);
        if remaining == 0 {
            break;
        }
    }
    newest_first.reverse();
    Ok(newest_first.join("\n"))
}
