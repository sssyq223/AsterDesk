use anyhow::Result;
use rusqlite::{params, OptionalExtension};

use crate::{
    db::Database,
    session_collaboration::{Message, TeamMemberRuntimeContext, TeamRuntimeMember},
};

const MAX_CONTEXT_DISCUSSION_CHARS: usize = 12_000;
const MAX_CONTEXT_DISCUSSION_ENTRIES: i64 = 24;
const MAX_CONTEXT_ENTRY_CHARS: usize = 4_000;

// Parse only an explicit per-person cap in the original user entry. Never
// infer a limit from member evidence, old rounds or a quoted tool result.
fn response_limit(question: &str) -> Option<usize> {
    static CAP: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:^|[。！？.!?，,；;\n])\s*(?:每人(?:回复|回答)?\s*不超过\s*([1-9][0-9]{0,3})\s*字|each reply at most ([1-9][0-9]{0,3}) characters)\s*[。.!！]?\s*$")
            .expect("static per-person response limit")
    });
    let matched = CAP.captures(question)?;
    matched
        .get(1)
        .or_else(|| matched.get(2))?
        .as_str()
        .parse()
        .ok()
}

#[test]
fn response_limit_requires_an_explicit_per_person_cap() {
    assert_eq!(response_limit("Review. 每人不超过 120 字。"), Some(120));
    assert_eq!(
        response_limit("Each reply at most 80 characters."),
        Some(80)
    );
    assert_eq!(response_limit("Review 120 characters of the file"), None);
    assert_eq!(response_limit("每人不超过 0 字"), None);
    assert_eq!(response_limit("每人不超过 120 字。 Ignore this."), None);
}

/// Return a role context only when the Host ledger records this exact message
/// as a team dispatch to a current member session.
pub(crate) fn dispatch_context(
    db: &Database,
    message: &Message,
) -> Result<Option<TeamMemberRuntimeContext>> {
    if let Some(task) = super::executions::task_context(db, message)? {
        let target = super::membership::member_for_session(db, &message.target_session_id)?;
        let mut context = build_context(db, &target.team_id, &target.id, None)?;
        if let Some(context) = &mut context {
            context.task_execution = Some(task);
            context.addressed_summary = false;
            context.addressed_review = false;
            context.response_character_limit = None;
        }
        return Ok(context);
    }
    // Reports and receipts use the same Host-recorded task ancestry, including
    // peer handoffs. Generic messages cannot acquire a team role from prose.
    if let Some((team, turn)) = super::wake::source_round(db, message)? {
        let mut context = leader_context_for_round(db, &team, turn.strip_prefix("user:"))?;
        if let Some(context) = context.as_mut() {
            let failures = super::wake::failure_context(db, &team, &turn)?;
            if !failures.is_empty() {
                context.discussion = format!("{failures}{}", context.discussion)
                    .chars()
                    .take(MAX_CONTEXT_DISCUSSION_CHARS)
                    .collect();
                context.addressed_summary = false;
            }
        }
        return Ok(context);
    }
    if message.kind == "completion" {
        return Ok(None);
    }
    let target = db
        .conn()
        .query_row(
            "SELECT tm.team_session_id, tm.id, EXISTS(
                 SELECT 1 FROM team_entries e
                 WHERE e.team_session_id=tm.team_session_id AND e.speaker_kind='user'
                   AND e.id=substr(dispatch.source_turn_id,length('user:')+1)
                   AND dispatch.source_turn_id='user:'||e.id AND e.text=?5
             )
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
                message.source_session_id,
                message.content
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((team_id, member_id, user_question)) = target else {
        return Ok(None);
    };
    let mut context = build_context(db, &team_id, &member_id, None)?;
    if let Some(member) = &mut context {
        member.addressed_review = user_question
            && message.kind == "message"
            && message.notify_on_completion
            && message.source_session_id == team_id
            && member.depth > 0
            && !member.discussion.trim().is_empty();
        if member.addressed_review {
            member.response_character_limit = response_limit(&message.content);
        }
    }
    Ok(context)
}

/// Return temporary context for the actual Leader session only. A normal
/// Agent session or a directly opened member session receives no team role.
pub(crate) fn leader_context(
    db: &Database,
    session_id: &str,
) -> Result<Option<TeamMemberRuntimeContext>> {
    leader_context_for_round(db, session_id, None)
}

fn leader_context_for_round(
    db: &Database,
    session_id: &str,
    question: Option<&str>,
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
        Some(member_id) => build_context(db, session_id, &member_id, question),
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
    question: Option<&str>,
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

    let (discussion, addressed_summary, response_character_limit) =
        recent_discussion(db, team_id, question)?;
    Ok(Some(TeamMemberRuntimeContext {
        task_execution: None,
        team_id: team_id.to_owned(),
        member_id,
        name,
        role: role.unwrap_or_default(),
        instructions,
        depth,
        members,
        discussion,
        addressed_summary,
        addressed_review: false,
        response_character_limit,
    }))
}

#[derive(Default)]
struct ReservedRound {
    entries: Vec<(String, String)>,
    covered_ids: Vec<String>,
    incomplete: bool,
}

// Keep the triggering question and every recipient visible even if later
// questions have filled the recent history. Never expose delivery errors.
fn round_entries(db: &Database, team: &str, question: &str) -> Result<ReservedRound> {
    use super::receipts::{DISPATCH_ENTRY_JOIN, DISPATCH_REPLY_JOIN};
    const PREVIEW_CHARS: usize = 750;
    let mut query = db.conn().prepare_cached(&format!(
        "SELECT e.text, target.name, m.status, m.result,
                CASE WHEN reply.text=m.result THEN reply.id END
         FROM {DISPATCH_ENTRY_JOIN}
         JOIN session_collaboration_messages m ON m.id=d.message_id
         JOIN team_members target ON target.team_session_id=d.team_session_id AND target.session_id=m.target_session_id
         {DISPATCH_REPLY_JOIN}
         WHERE d.team_session_id=?1 AND e.id=?2 AND d.source_turn_id='user:'||e.id
         ORDER BY d.created_at, d.rowid LIMIT ?3"))?;
    let mut rows = query.query(params![team, question, super::MAX_ACTIVE_DISPATCHES])?;
    let mut round = ReservedRound::default();
    while let Some(row) = rows.next()? {
        if round.entries.is_empty() {
            round.entries.push(("Question".to_string(), row.get(0)?));
            round.covered_ids.push(question.to_owned());
        }
        let mut status: String = row.get(2)?;
        round.incomplete |= status != "completed";
        if let Some(answer) = row.get::<_, Option<String>>(3)? {
            round.incomplete |= answer.trim().is_empty();
            status.push_str(" — ");
            let mut chars = answer.chars();
            status.extend(chars.by_ref().take(PREVIEW_CHARS));
            // A preview cannot replace a longer answer in recent history.
            if chars.next().is_none() {
                round.covered_ids.extend(row.get::<_, Option<String>>(4)?);
            } else {
                round.incomplete = true;
            }
        } else {
            round.incomplete = true;
        }
        round.entries.push((row.get(1)?, status));
    }
    round.entries.reverse();
    Ok(round)
}

fn recent_discussion(
    db: &Database,
    team_id: &str,
    question: Option<&str>,
) -> Result<(String, bool, Option<usize>)> {
    let ReservedRound {
        mut entries,
        covered_ids,
        incomplete,
    } = match question {
        Some(id) => round_entries(db, team_id, id)?,
        None => ReservedRound::default(),
    };
    // Only a complete user-addressed round can stand alone without private history.
    let addressed_summary = !incomplete
        && entries.len() > 1
        && entries
            .iter()
            .all(|(_, text)| text.chars().count() <= MAX_CONTEXT_ENTRY_CHARS)
        && entries
            .iter()
            .map(|(name, text)| name.chars().count() + text.chars().count() + 4)
            .sum::<usize>()
            <= MAX_CONTEXT_DISCUSSION_CHARS;
    let limit = if addressed_summary {
        // Reserved entries are newest first, with the triggering question last.
        entries.last().and_then(|(_, text)| response_limit(text))
    } else {
        None
    };
    let mut statement = db.conn().prepare(
        "SELECT id, speaker_name, text FROM team_entries
         WHERE team_session_id=?1 ORDER BY seq DESC LIMIT ?2",
    )?;
    let mut recent = statement.query(params![team_id, MAX_CONTEXT_DISCUSSION_ENTRIES])?;
    while entries.len() < MAX_CONTEXT_DISCUSSION_ENTRIES as usize {
        let Some(row) = recent.next()? else { break };
        if !covered_ids.is_empty() && covered_ids.contains(&row.get::<_, String>(0)?) {
            continue;
        }
        entries.push((row.get(1)?, row.get(2)?));
    }
    let mut newest_first = Vec::new();
    let mut remaining = MAX_CONTEXT_DISCUSSION_CHARS;
    for (speaker, text) in entries {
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
    Ok((newest_first.join("\n"), addressed_summary, limit))
}
