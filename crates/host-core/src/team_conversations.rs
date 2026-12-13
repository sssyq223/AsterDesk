//! Host-owned team conversations. Their public timeline is separate from the
//! leader Agent transcript, while the entry session supplies the existing
//! sidebar, project, pin and navigation identity.

use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{db::Database, sessions};

pub(crate) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS team_conversations (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'discussion' CHECK (status IN ('discussion', 'summary_complete')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq > 0)
);
CREATE INDEX IF NOT EXISTS idx_team_conversations_updated ON team_conversations(updated_at DESC);

CREATE TABLE IF NOT EXISTS team_members (
  id TEXT PRIMARY KEY,
  team_session_id TEXT NOT NULL REFERENCES team_conversations(session_id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  role TEXT,
  parent_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(team_session_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_session_id, created_at, id);

CREATE TABLE IF NOT EXISTS team_entries (
  id TEXT PRIMARY KEY,
  team_session_id TEXT NOT NULL REFERENCES team_conversations(session_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  idempotency_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'summary')),
  speaker_kind TEXT NOT NULL CHECK (speaker_kind IN ('user', 'leader', 'member')),
  speaker_member_id TEXT,
  speaker_name TEXT NOT NULL,
  text TEXT NOT NULL,
  source_turn_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(team_session_id, seq),
  UNIQUE(team_session_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_team_entries_order ON team_entries(team_session_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_entries_source_turn
  ON team_entries(team_session_id, source_turn_id) WHERE source_turn_id IS NOT NULL;
"#;

const MAX_TITLE_CHARS: usize = 80;
const MAX_NAME_CHARS: usize = 80;
const MAX_ROLE_CHARS: usize = 120;
const MAX_TEXT_CHARS: usize = 65_536;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub id: String,
    pub team_id: String,
    pub session_id: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamEntry {
    pub id: String,
    pub team_id: String,
    pub kind: String,
    pub speaker_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_member_id: Option<String>,
    pub text: String,
    pub created_at: String,
}

struct AppendEntryInput<'a> {
    team_id: &'a str,
    kind: &'a str,
    speaker_kind: &'a str,
    speaker_member_id: Option<&'a str>,
    text: &'a str,
    idempotency_key: Option<&'a str>,
    source_turn_id: Option<&'a str>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamConversation {
    pub id: String,
    pub title: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    pub members: Vec<TeamMember>,
    pub entries: Vec<TeamEntry>,
}

#[derive(Debug, Default)]
pub struct CreateInput {
    pub title: Option<String>,
    pub project_path: Option<String>,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
}

pub fn create(db: &Database, input: CreateInput) -> Result<TeamConversation> {
    let title = validate_text(
        input.title.as_deref().unwrap_or("New team"),
        MAX_TITLE_CHARS,
        "title",
    )?;
    db.conn().execute_batch("BEGIN IMMEDIATE")?;
    let result = (|| {
        let session = sessions::create_session_with_options(
            db,
            sessions::SessionCreateOptions {
                title: Some(title),
                mode: Some("agent".into()),
                provider_id: input.provider_id,
                model_id: input.model_id,
                project_path: input.project_path,
                thinking_level: None,
                permission_mode: None,
                fast_mode: false,
            },
        )?;
        let now = crate::db::now_ms();
        db.conn().execute(
            "INSERT INTO team_conversations (session_id, status, created_at, updated_at)
             VALUES (?1, 'discussion', ?2, ?2)",
            params![session.id, now],
        )?;
        let leader_id = Uuid::new_v4().to_string();
        db.conn().execute(
            "INSERT INTO team_members (id, team_session_id, session_id, name, role, created_at)
             VALUES (?1, ?2, ?2, 'Leader', 'Leader', ?3)",
            params![leader_id, session.id, now],
        )?;
        Ok(session.id)
    })();
    match result {
        Ok(id) => {
            if let Err(error) = db.conn().execute_batch("COMMIT") {
                let _ = db.conn().execute_batch("ROLLBACK");
                return Err(error.into());
            }
            get(db, &id, None, None)
        }
        Err(error) => {
            let _ = db.conn().execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

pub fn list(db: &Database) -> Result<Vec<TeamConversation>> {
    let mut statement = db.conn().prepare(
        "SELECT s.id FROM team_conversations t JOIN sessions s ON s.id=t.session_id
         WHERE s.deleted_at IS NULL ORDER BY s.updated_at DESC, s.id",
    )?;
    let ids = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    ids.iter().map(|id| get(db, id, Some(0), Some(0))).collect()
}

pub fn ids(db: &Database) -> Result<Vec<String>> {
    let mut statement = db
        .conn()
        .prepare("SELECT session_id FROM team_conversations")?;
    let rows = statement.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn get(
    db: &Database,
    team_id: &str,
    after_seq: Option<i64>,
    limit: Option<usize>,
) -> Result<TeamConversation> {
    let header = db
        .conn()
        .query_row(
            "SELECT s.title, t.status, t.created_at, s.updated_at
             FROM team_conversations t JOIN sessions s ON s.id=t.session_id
             WHERE t.session_id=?1 AND s.deleted_at IS NULL",
            [team_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: team conversation not found"))?;
    let members = read_members(db, team_id)?;
    let mut conversation = TeamConversation {
        id: team_id.to_owned(),
        title: header.0,
        status: header.1,
        created_at: crate::db::ms_to_ts(header.2),
        updated_at: crate::db::ms_to_ts(header.3),
        members,
        entries: Vec::new(),
    };
    if limit == Some(0) {
        return Ok(conversation);
    }
    let limit = limit.unwrap_or(100).clamp(1, 500);
    let mut statement = db.conn().prepare(
        "SELECT id, kind, speaker_kind, speaker_member_id, text, created_at
         FROM team_entries WHERE team_session_id=?1 AND seq>?2 ORDER BY seq LIMIT ?3",
    )?;
    let rows = statement.query_map(
        params![team_id, after_seq.unwrap_or(0), limit as i64],
        |row| {
            let created_at: i64 = row.get(5)?;
            Ok(TeamEntry {
                id: row.get(0)?,
                team_id: team_id.to_owned(),
                kind: row.get(1)?,
                speaker_kind: row.get(2)?,
                speaker_member_id: row.get(3)?,
                text: row.get(4)?,
                created_at: crate::db::ms_to_ts(created_at),
            })
        },
    )?;
    conversation.entries = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(conversation)
}

pub fn add_member(
    db: &Database,
    team_id: &str,
    session_id: &str,
    name: &str,
    role: Option<&str>,
    parent_id: Option<&str>,
) -> Result<TeamMember> {
    let name = validate_text(name, MAX_NAME_CHARS, "name")?;
    let role = role
        .map(|value| validate_text(value, MAX_ROLE_CHARS, "role"))
        .transpose()?;
    let agent_mode = db
        .conn()
        .query_row(
            "SELECT mode FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            [session_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: member session not found"))?;
    if agent_mode != "agent" {
        return Err(anyhow!(
            "INVALID_ARGUMENT: team members must use Agent mode"
        ));
    }
    let parent_id = parent_id
        .map(|value| validate_text(value, 128, "parentId"))
        .transpose()?;
    if let Some(parent_id) = parent_id.as_deref() {
        let parent_exists: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM team_members WHERE id=?1 AND team_session_id=?2)",
            params![parent_id, team_id],
            |row| row.get(0),
        )?;
        if !parent_exists {
            return Err(anyhow!("NOT_FOUND: parent team member not found"));
        }
    }
    let id = Uuid::new_v4().to_string();
    let now = crate::db::now_ms();
    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "INSERT INTO team_members (id, team_session_id, session_id, name, role, parent_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![id, team_id, session_id, name, role, parent_id, now],
    )
    .map_err(|error| {
        if error.to_string().contains("UNIQUE constraint failed") {
            anyhow!("CONFLICT: session is already a member of this team")
        } else {
            error.into()
        }
    })?;
    tx.execute(
        "UPDATE team_conversations SET updated_at=?2 WHERE session_id=?1",
        params![team_id, now],
    )?;
    tx.commit()?;
    Ok(TeamMember {
        id,
        team_id: team_id.to_owned(),
        session_id: Some(session_id.to_owned()),
        name,
        role,
        parent_id,
        created_at: crate::db::ms_to_ts(now),
    })
}

/// Register an Agent targeted by a Host-validated collaboration message.
/// The caller owns the surrounding delivery transaction. Non-team sources
/// return `None`, while team leaders attach targets directly below themselves.
pub(crate) fn register_collaboration_target(
    db: &Database,
    team_id: &str,
    source_session_id: &str,
    target_session_id: &str,
) -> Result<Option<TeamMember>> {
    if team_id != source_session_id {
        return Ok(None);
    }
    let leader = db
        .conn()
        .query_row(
            "SELECT id FROM team_members WHERE team_session_id=?1 AND session_id=?1",
            [team_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(leader_id) = leader else {
        return Ok(None);
    };
    let target = db
        .conn()
        .query_row(
            "SELECT title, mode FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            [target_session_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: member session not found"))?;
    if target.1 != "agent" {
        return Err(anyhow!(
            "INVALID_ARGUMENT: team members must use Agent mode"
        ));
    }
    if let Some(existing) = db
        .conn()
        .query_row(
            "SELECT id, name, role, parent_id, created_at FROM team_members
             WHERE team_session_id=?1 AND session_id=?2",
            params![team_id, target_session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?
    {
        if existing.3.as_deref() != Some(leader_id.as_str()) {
            return Err(anyhow!(
                "CONFLICT: target session is already attached elsewhere in this team"
            ));
        }
        return Ok(Some(TeamMember {
            id: existing.0,
            team_id: team_id.to_owned(),
            session_id: Some(target_session_id.to_owned()),
            name: existing.1,
            role: existing.2,
            parent_id: existing.3,
            created_at: crate::db::ms_to_ts(existing.4),
        }));
    }
    let id = Uuid::new_v4().to_string();
    let now = crate::db::now_ms();
    db.conn().execute(
        "INSERT INTO team_members (id, team_session_id, session_id, name, role, parent_id, created_at)
         VALUES (?1, ?2, ?3, ?4, 'Team member', ?5, ?6)",
        params![id, team_id, target_session_id, target.0, leader_id, now],
    )?;
    db.conn().execute(
        "UPDATE team_conversations SET updated_at=?2 WHERE session_id=?1",
        params![team_id, now],
    )?;
    Ok(Some(TeamMember {
        id,
        team_id: team_id.to_owned(),
        session_id: Some(target_session_id.to_owned()),
        name: target.0,
        role: Some("Team member".to_owned()),
        parent_id: Some(leader_id),
        created_at: crate::db::ms_to_ts(now),
    }))
}

pub(crate) fn is_team_leader_session(db: &Database, session_id: &str) -> Result<bool> {
    Ok(db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM team_members WHERE team_session_id=?1 AND session_id=?1)",
        [session_id],
        |row| row.get(0),
    )?)
}

/// Prevent a team member from bypassing the shared discussion to message a
/// teammate directly. The Leader may still address a selected member.
pub(crate) fn check_collaboration_target(
    db: &Database,
    source_session_id: &str,
    target_session_id: &str,
) -> Result<()> {
    let member_to_member: bool = db.conn().query_row(
        "SELECT EXISTS(
           SELECT 1 FROM team_members source
           JOIN team_members target ON target.team_session_id=source.team_session_id
           WHERE source.session_id=?1 AND target.session_id=?2
             AND source.session_id!=source.team_session_id
         )",
        params![source_session_id, target_session_id],
        |row| row.get(0),
    )?;
    if member_to_member {
        return Err(anyhow!(
            "PERMISSION_DENIED: team members must communicate through the shared discussion"
        ));
    }
    Ok(())
}

/// Project a successfully settled Agent result into the shared discussion.
/// The collaboration row and completed durable turn provide the provenance.
pub(crate) fn project_collaboration_turn(
    db: &Database,
    message: &crate::session_collaboration::Message,
    turn_id: &str,
    text: &str,
) -> Result<()> {
    if message.kind == "completion" || message.status != "completed" {
        return Ok(());
    }
    let text = validate_text(text, 12_000, "text")?;
    let member = db
        .conn()
        .query_row(
            "SELECT tm.id FROM team_members tm
             JOIN team_conversations tc ON tc.session_id=tm.team_session_id
             JOIN team_members leader ON leader.team_session_id=tc.session_id
               AND leader.session_id=tc.session_id AND tm.parent_id=leader.id
             WHERE tc.session_id=?1 AND tm.session_id=?2",
            params![message.source_session_id, message.target_session_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(member_id) = member else {
        return Ok(());
    };
    let valid_turn: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='completed')",
        params![turn_id, message.target_session_id],
        |row| row.get(0),
    )?;
    if !valid_turn || message.turn_id.as_deref() != Some(turn_id) {
        return Err(anyhow!(
            "PERMISSION_DENIED: collaboration result is not bound to the completed target turn"
        ));
    }
    let idempotency_key = format!("collaboration:{}:{turn_id}", message.id);
    if let Some(existing) = db
        .conn()
        .query_row(
            "SELECT text, speaker_member_id FROM team_entries
             WHERE team_session_id=?1 AND idempotency_key=?2",
            params![message.source_session_id, idempotency_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?
    {
        if existing.0 != text || existing.1.as_deref() != Some(member_id.as_str()) {
            return Err(anyhow!(
                "CONFLICT: collaboration turn was already projected with different content"
            ));
        }
        return Ok(());
    }
    let seq: i64 = db.conn().query_row(
        "SELECT next_seq FROM team_conversations WHERE session_id=?1",
        [&message.source_session_id],
        |row| row.get(0),
    )?;
    let now = crate::db::now_ms();
    db.conn().execute(
        "INSERT INTO team_entries (id, team_session_id, seq, idempotency_key, kind, speaker_kind, speaker_member_id, speaker_name, text, source_turn_id, created_at)
         SELECT ?1, ?2, ?3, ?4, 'message', 'member', ?5, name, ?6, ?7, ?8
         FROM team_members WHERE id=?5 AND team_session_id=?2",
        params![Uuid::new_v4().to_string(), message.source_session_id, seq, idempotency_key, member_id, text, turn_id, now],
    )?;
    db.conn().execute(
        "UPDATE team_conversations SET next_seq=next_seq+1, status='discussion', updated_at=?2 WHERE session_id=?1",
        params![message.source_session_id, now],
    )?;
    db.conn().execute(
        "UPDATE sessions SET updated_at=?2 WHERE id=?1",
        params![message.source_session_id, now],
    )?;
    Ok(())
}

/// Project the completed Leader response to the shared discussion timeline.
/// The caller supplies text selected from the indexed transcript for this
/// completed turn, and the unique source-turn index makes settlement retries safe.
pub(crate) fn project_leader_turn(db: &Database, turn_id: &str, text: &str) -> Result<()> {
    let text = validate_text(text, 12_000, "text")?;
    let turn = db
        .conn()
        .query_row(
            "SELECT session_id, status FROM turns WHERE id=?1",
            [turn_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((session_id, status)) = turn else {
        return Err(anyhow!("NOT_FOUND: completed Leader turn not found"));
    };
    if status != "completed" {
        return Err(anyhow!(
            "PERMISSION_DENIED: Leader response turn is not completed"
        ));
    }
    let leader = db
        .conn()
        .query_row(
            "SELECT tc.session_id, tm.id, tm.name FROM team_conversations tc
             JOIN team_members tm ON tm.team_session_id=tc.session_id
             WHERE tc.session_id=?1 AND tm.session_id=tc.session_id",
            [&session_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((team_id, leader_id, leader_name)) = leader else {
        return Ok(());
    };
    let summary_exists: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM team_entries WHERE team_session_id=?1 AND source_turn_id=?2 AND kind='summary')",
        params![team_id, turn_id],
        |row| row.get(0),
    )?;
    if summary_exists {
        return Ok(());
    }
    let idempotency_key = format!("leader-turn:{turn_id}");
    if let Some(existing) = db
        .conn()
        .query_row(
            "SELECT text, speaker_member_id FROM team_entries
             WHERE team_session_id=?1 AND idempotency_key=?2",
            params![team_id, idempotency_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?
    {
        if existing.0 != text || existing.1.as_deref() != Some(leader_id.as_str()) {
            return Err(anyhow!(
                "CONFLICT: Leader turn was already projected with different content"
            ));
        }
        return Ok(());
    }
    let seq: i64 = db.conn().query_row(
        "SELECT next_seq FROM team_conversations WHERE session_id=?1",
        [&team_id],
        |row| row.get(0),
    )?;
    let now = crate::db::now_ms();
    db.conn().execute(
        "INSERT INTO team_entries (id, team_session_id, seq, idempotency_key, kind, speaker_kind, speaker_member_id, speaker_name, text, source_turn_id, created_at)
         VALUES (?1, ?2, ?3, ?4, 'message', 'leader', ?5, ?6, ?7, ?8, ?9)",
        params![Uuid::new_v4().to_string(), team_id, seq, idempotency_key, leader_id, leader_name, text, turn_id, now],
    )?;
    db.conn().execute(
        "UPDATE team_conversations SET next_seq=next_seq+1, status='discussion', updated_at=?2 WHERE session_id=?1",
        params![team_id, now],
    )?;
    db.conn().execute(
        "UPDATE sessions SET updated_at=?2 WHERE id=?1",
        params![team_id, now],
    )?;
    Ok(())
}

pub fn append_entry(
    db: &Database,
    team_id: &str,
    kind: &str,
    speaker_kind: &str,
    speaker_member_id: Option<&str>,
    text: &str,
    idempotency_key: Option<&str>,
) -> Result<TeamEntry> {
    append_entry_with_turn(
        db,
        AppendEntryInput {
            team_id,
            kind,
            speaker_kind,
            speaker_member_id,
            text,
            idempotency_key,
            source_turn_id: None,
        },
    )
}

fn append_entry_with_turn(db: &Database, input: AppendEntryInput<'_>) -> Result<TeamEntry> {
    let AppendEntryInput {
        team_id,
        kind,
        speaker_kind,
        speaker_member_id,
        text,
        idempotency_key,
        source_turn_id,
    } = input;
    if !matches!(kind, "message" | "summary") {
        return Err(anyhow!("INVALID_ARGUMENT: kind must be message or summary"));
    }
    if !matches!(speaker_kind, "user" | "leader" | "member") {
        return Err(anyhow!(
            "INVALID_ARGUMENT: speakerKind must be user, leader or member"
        ));
    }
    let text = validate_text(text, MAX_TEXT_CHARS, "text")?;
    if kind == "summary" && speaker_kind != "leader" {
        return Err(anyhow!(
            "INVALID_ARGUMENT: only the leader can publish a summary"
        ));
    }
    if idempotency_key.is_some_and(|key| key.is_empty() || key.len() > 256) {
        return Err(anyhow!(
            "INVALID_ARGUMENT: idempotencyKey must contain 1 to 256 characters"
        ));
    }
    let tx = db.conn().unchecked_transaction()?;
    let existing = if let Some(key) = idempotency_key {
        tx.query_row(
            "SELECT id, kind, speaker_kind, speaker_member_id, text, created_at
             FROM team_entries WHERE team_session_id=?1 AND idempotency_key=?2",
            params![team_id, key],
            |row| entry_from_row(row, team_id),
        )
        .optional()?
    } else {
        None
    };
    if let Some(entry) = existing {
        if entry.kind != kind
            || entry.speaker_kind != speaker_kind
            || entry.speaker_member_id.as_deref() != speaker_member_id
            || entry.text != text
        {
            return Err(anyhow!(
                "CONFLICT: idempotency key reused with different team message"
            ));
        }
        tx.commit()?;
        return Ok(entry);
    }
    let (member_id, speaker_name) =
        match speaker_kind {
            "user" => {
                if speaker_member_id.is_some() {
                    return Err(anyhow!(
                        "INVALID_ARGUMENT: user messages cannot include speakerMemberId"
                    ));
                }
                (None, "You".to_owned())
            }
            "leader" => {
                let member = tx.query_row(
                "SELECT id, name FROM team_members WHERE team_session_id=?1 AND session_id=?1",
                [team_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            ).optional()?.ok_or_else(|| anyhow!("NOT_FOUND: team leader member not found"))?;
                if speaker_member_id.is_some_and(|value| value != member.0) {
                    return Err(anyhow!(
                        "INVALID_ARGUMENT: speakerMemberId does not identify the leader"
                    ));
                }
                (Some(member.0), member.1)
            }
            _ => {
                let member_id = speaker_member_id.ok_or_else(|| {
                    anyhow!("INVALID_ARGUMENT: speakerMemberId required for member messages")
                })?;
                let member = tx.query_row(
                "SELECT name, session_id FROM team_members WHERE team_session_id=?1 AND id=?2",
                params![team_id, member_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            ).optional()?.ok_or_else(|| anyhow!("NOT_FOUND: team member not found"))?;
                if member.1.is_none() {
                    return Err(anyhow!("NOT_FOUND: team member session no longer exists"));
                }
                (Some(member_id.to_owned()), member.0)
            }
        };
    let seq: i64 = tx
        .query_row(
            "SELECT next_seq FROM team_conversations WHERE session_id=?1",
            [team_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: team conversation not found"))?;
    let id = Uuid::new_v4().to_string();
    let now = crate::db::now_ms();
    tx.execute(
        "INSERT INTO team_entries (id, team_session_id, seq, idempotency_key, kind, speaker_kind, speaker_member_id, speaker_name, text, source_turn_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![id, team_id, seq, idempotency_key, kind, speaker_kind, member_id, speaker_name, text, source_turn_id, now],
    )?;
    tx.execute(
        "UPDATE team_conversations SET next_seq=next_seq+1, status=?2, updated_at=?3 WHERE session_id=?1",
        params![team_id, if kind == "summary" { "summary_complete" } else { "discussion" }, now],
    )?;
    tx.execute(
        "UPDATE sessions SET updated_at=?2 WHERE id=?1",
        params![team_id, now],
    )?;
    tx.commit()?;
    Ok(TeamEntry {
        id,
        team_id: team_id.to_owned(),
        kind: kind.to_owned(),
        speaker_kind: speaker_kind.to_owned(),
        speaker_member_id: member_id,
        text,
        created_at: crate::db::ms_to_ts(now),
    })
}

/// Publish the Leader's final team summary after checking its session identity.
pub(crate) fn publish_summary(
    db: &Database,
    team_id: &str,
    source_session_id: &str,
    source_turn_id: &str,
    text: &str,
    idempotency_key: Option<&str>,
) -> Result<TeamEntry> {
    if source_session_id != team_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: only the team Leader session can publish a summary"
        ));
    }
    let turn_is_active: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![source_turn_id, source_session_id],
        |row| row.get(0),
    )?;
    if !turn_is_active {
        return Err(anyhow!(
            "PERMISSION_DENIED: summary must be published during the active Leader turn"
        ));
    }
    let leader_id = db
        .conn()
        .query_row(
            "SELECT id FROM team_members WHERE team_session_id=?1 AND session_id=?1",
            [team_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| anyhow!("NOT_FOUND: team Leader not found"))?;
    append_entry_with_turn(
        db,
        AppendEntryInput {
            team_id,
            kind: "summary",
            speaker_kind: "leader",
            speaker_member_id: Some(&leader_id),
            text,
            idempotency_key,
            source_turn_id: Some(source_turn_id),
        },
    )
}

fn read_members(db: &Database, team_id: &str) -> Result<Vec<TeamMember>> {
    let mut statement = db.conn().prepare(
        "SELECT id, session_id, name, role, parent_id, created_at
         FROM team_members WHERE team_session_id=?1 ORDER BY created_at, id",
    )?;
    let rows = statement.query_map([team_id], |row| {
        let created_at: i64 = row.get(5)?;
        Ok(TeamMember {
            id: row.get(0)?,
            team_id: team_id.to_owned(),
            session_id: row.get(1)?,
            name: row.get(2)?,
            role: row.get(3)?,
            parent_id: row.get(4)?,
            created_at: crate::db::ms_to_ts(created_at),
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn entry_from_row(row: &rusqlite::Row<'_>, team_id: &str) -> rusqlite::Result<TeamEntry> {
    let created_at: i64 = row.get(5)?;
    Ok(TeamEntry {
        id: row.get(0)?,
        team_id: team_id.to_owned(),
        kind: row.get(1)?,
        speaker_kind: row.get(2)?,
        speaker_member_id: row.get(3)?,
        text: row.get(4)?,
        created_at: crate::db::ms_to_ts(created_at),
    })
}

fn validate_text(value: &str, max_chars: usize, field: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        return Err(anyhow!("INVALID_ARGUMENT: {field} is required"));
    }
    if value.chars().count() > max_chars || value.chars().any(char::is_control) && field != "text" {
        return Err(anyhow!("INVALID_ARGUMENT: {field} is invalid or too long"));
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        (dir, db)
    }

    #[test]
    fn team_is_one_session_identity_with_ordered_separate_discussion() {
        let (_dir, db) = db();
        let team = create(
            &db,
            CreateInput {
                title: Some("Project review".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(team.id, team.members[0].team_id);
        assert_eq!(
            team.members[0].session_id.as_deref(),
            Some(team.id.as_str())
        );
        assert!(team.entries.is_empty());
        let user = append_entry(
            &db,
            &team.id,
            "message",
            "user",
            None,
            "Please compare the options.",
            Some("user-1"),
        )
        .unwrap();
        let member = add_member(
            &db,
            &team.id,
            &sessions::create_session(&db, Some("Frontend".into()), None, None, None, None)
                .unwrap()
                .id,
            "Frontend",
            Some("UI"),
            None,
        )
        .unwrap();
        let reply = append_entry(
            &db,
            &team.id,
            "message",
            "member",
            Some(&member.id),
            "The current layout supports this.",
            None,
        )
        .unwrap();
        let summary = append_entry(
            &db,
            &team.id,
            "summary",
            "leader",
            Some(&team.members[0].id),
            "The team agrees on the layout.",
            None,
        )
        .unwrap();
        let loaded = get(&db, &team.id, None, None).unwrap();
        assert_eq!(loaded.status, "summary_complete");
        assert_eq!(
            loaded
                .entries
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec![user.id.as_str(), reply.id.as_str(), summary.id.as_str()]
        );
        assert_eq!(
            loaded.entries[1].speaker_member_id.as_deref(),
            Some(member.id.as_str())
        );
        assert_eq!(
            sessions::get_session_summary(&db, &team.id)
                .unwrap()
                .unwrap()
                .message_count,
            0
        );
    }

    #[test]
    fn deleting_member_session_preserves_member_and_discussion_snapshot() {
        let (_dir, db) = db();
        let team = create(&db, CreateInput::default()).unwrap();
        let session =
            sessions::create_session(&db, Some("Backend".into()), None, None, None, None).unwrap();
        let member = add_member(&db, &team.id, &session.id, "Backend", Some("API"), None).unwrap();
        let entry = append_entry(
            &db,
            &team.id,
            "message",
            "member",
            Some(&member.id),
            "Endpoint behavior checked.",
            None,
        )
        .unwrap();
        db.conn()
            .execute("DELETE FROM sessions WHERE id=?1", [&session.id])
            .unwrap();
        let loaded = get(&db, &team.id, None, None).unwrap();
        let stored_member = loaded
            .members
            .iter()
            .find(|row| row.id == member.id)
            .unwrap();
        assert!(stored_member.session_id.is_none());
        assert_eq!(stored_member.name, "Backend");
        assert_eq!(loaded.entries[0].text, entry.text);
        assert_eq!(
            loaded.entries[0].speaker_member_id.as_deref(),
            Some(member.id.as_str())
        );
    }

    #[test]
    fn create_rolls_back_shell_session_if_team_insert_fails() {
        let (_dir, db) = db();
        db.conn().execute_batch("CREATE TRIGGER reject_team BEFORE INSERT ON team_conversations BEGIN SELECT RAISE(ABORT, 'rejected'); END;").unwrap();
        assert!(create(&db, CreateInput::default()).is_err());
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn idempotent_append_and_invalid_summary_are_bounded() {
        let (_dir, db) = db();
        let team = create(&db, CreateInput::default()).unwrap();
        let first = append_entry(
            &db,
            &team.id,
            "message",
            "user",
            None,
            "Question",
            Some("k1"),
        )
        .unwrap();
        let retry = append_entry(
            &db,
            &team.id,
            "message",
            "user",
            None,
            "Question",
            Some("k1"),
        )
        .unwrap();
        assert_eq!(first.id, retry.id);
        assert!(append_entry(&db, &team.id, "summary", "member", Some("x"), "No", None).is_err());
        assert!(append_entry(
            &db,
            &team.id,
            "message",
            "user",
            None,
            "Question",
            Some("k1")
        )
        .is_ok());
    }
}
