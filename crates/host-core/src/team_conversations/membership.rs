use super::*;

pub fn create_member(
    db: &Database,
    plugin_id: &str,
    input: MemberCreateInput,
) -> Result<TeamDispatchReceipt> {
    let name = validate_text(&input.name, MAX_NAME_CHARS, "name")?;
    let role = validate_text(&input.role, MAX_ROLE_CHARS, "role")?;
    let instructions = validate_instructions(&input.instructions)?;
    let idempotency_key = validate_text(&input.idempotency_key, 200, "idempotencyKey")?;
    let source = member_for_session(db, &input.source_session_id)?;
    let team_id = source.team_id.clone();
    let tx = db.conn().unchecked_transaction()?;
    let create_key = format!("team-create:{idempotency_key}");
    if let Some(existing) = tx.query_row(
        "SELECT id, session_id, name, role, instructions, model_key, parent_id, depth, created_at
         FROM team_members WHERE team_session_id=?1 AND created_by_member_id=?2 AND create_idempotency_key=?3",
        params![team_id, source.id, idempotency_key],
        |row| Ok((
            row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?, row.get::<_, String>(4)?, row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?, row.get::<_, i64>(7)?, row.get::<_, i64>(8)?,
        )),
    ).optional()? {
        if existing.2 != name || existing.3.as_deref() != Some(role.as_str())
            || existing.4 != instructions
            || input.model_key.as_deref().is_some_and(|key| existing.5.as_deref() != Some(key))
        {
            return Err(anyhow!("IDEMPOTENCY_CONFLICT: create key was reused with different member settings"));
        }
        let session_id = existing.1.ok_or_else(|| anyhow!("NOT_FOUND: created member session was removed"))?;
        let dispatch_id: String = db.conn().query_row(
            "SELECT id FROM session_collaboration_messages WHERE plugin_id=?1 AND source_session_id=?2 AND idempotency_key=?3",
            params![plugin_id, input.source_session_id, create_key], |row| row.get(0),
        ).optional()?.ok_or_else(|| anyhow!("NOT_FOUND: team member dispatch receipt is unavailable"))?;
        let dispatch = crate::session_collaboration::get(db, &dispatch_id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: team member dispatch receipt is unavailable"))?;
        let entry = entry_for_key(db, &team_id, &format!("team-create-entry:{}:{idempotency_key}", source.id))?
            .ok_or_else(|| anyhow!("NOT_FOUND: team invitation entry is unavailable"))?;
        tx.commit()?;
        return Ok(TeamDispatchReceipt {
            member: TeamMember {
                id: existing.0, team_id, session_id: Some(session_id), name: existing.2,
                role: existing.3, instructions: existing.4, model_key: existing.5,
                parent_id: existing.6, depth: existing.7,
                created_at: crate::db::ms_to_ts(existing.8),
            },
            entry,
            dispatch,
        });
    }

    let source_turn_valid: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![input.source_turn_id, input.source_session_id],
        |row| row.get(0),
    )?;
    if !source_turn_valid {
        return Err(anyhow!(
            "PERMISSION_DENIED: team member creation requires the active source turn"
        ));
    }

    let member_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM team_members WHERE team_session_id=?1",
        [&team_id],
        |row| row.get(0),
    )?;
    if member_count >= MAX_TEAM_MEMBERS {
        return Err(anyhow!("LIMIT_EXCEEDED: team member limit reached"));
    }
    let child_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM team_members WHERE team_session_id=?1 AND parent_id=?2",
        params![team_id, source.id],
        |row| row.get(0),
    )?;
    if child_count >= MAX_CHILDREN_PER_MEMBER {
        return Err(anyhow!("LIMIT_EXCEEDED: member child limit reached"));
    }
    let depth = source.depth + 1;
    if depth > MAX_MEMBER_DEPTH {
        return Err(anyhow!("LIMIT_EXCEEDED: team nesting depth reached"));
    }

    let result = (|| {
        let source_session = sessions::get_session_with_options(
            db,
            &input.source_session_id,
            sessions::SessionReadOptions {
                message_limit: Some(1),
                content_limit: Some(1),
                ..Default::default()
            },
        )?
        .ok_or_else(|| anyhow!("NOT_FOUND: source member session"))?;
        let (provider_id, model_id, model_key) = resolve_model_key(
            db,
            input.model_key.as_deref(),
            source_session.summary.provider_id.as_deref(),
            source_session.summary.model_id.as_deref(),
        )?;
        let title = repository_title_for_member(&name, &role);
        let created = sessions::create_session_with_options(
            db,
            sessions::SessionCreateOptions {
                title: Some(title),
                mode: Some("agent".into()),
                provider_id,
                model_id,
                project_path: source_session.summary.project_path,
                thinking_level: Some(source_session.summary.thinking_level),
                permission_mode: Some(source_session.summary.permission_mode),
                fast_mode: false,
            },
        )?;
        let now = crate::db::now_ms();
        let member_id = Uuid::new_v4().to_string();
        db.conn().execute(
            "INSERT INTO team_members (id, team_session_id, session_id, name, role, instructions, model_key,
             parent_id, created_by_member_id, create_idempotency_key, depth, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10, ?11)",
            params![member_id, team_id, created.id, name, role, instructions, model_key,
                source.id, idempotency_key, depth, now],
        )?;
        db.conn().execute(
            "INSERT INTO session_collaboration_links(session_id, created_by_session_id, plugin_id, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![created.id, input.source_session_id, plugin_id, now],
        )?;
        let invitation = format!("Invited {name} ({role}) to the team.");
        let entry = append_entry_in_transaction(
            db,
            AppendEntryInput {
                team_id: &team_id,
                kind: "message",
                speaker_kind: speaker_kind(source.depth),
                speaker_member_id: Some(&source.id),
                text: &invitation,
                idempotency_key: Some(&format!(
                    "team-create-entry:{}:{idempotency_key}",
                    source.id
                )),
                source_turn_id: Some(&input.source_turn_id),
            },
        )?;
        let content =
            "Contribute your perspective on the current question in the shared team discussion.";
        check_dispatch_budget(
            db,
            &team_id,
            plugin_id,
            &input.source_session_id,
            &input.source_turn_id,
            &create_key,
        )?;
        let mut dispatch = crate::session_collaboration::send_team_record(
            db,
            MessageAuthor {
                plugin_id,
                source_session_id: &input.source_session_id,
                source_turn_id: &input.source_turn_id,
            },
            &created.id,
            content,
            &create_key,
            true,
        )?;
        record_dispatch_budget(
            db,
            &team_id,
            plugin_id,
            &input.source_session_id,
            &input.source_turn_id,
            &create_key,
            &dispatch.id,
        )?;
        dispatch.team_context = dispatch_context(db, &dispatch)?;
        db.conn().execute(
            "UPDATE team_conversations SET updated_at=?2 WHERE session_id=?1",
            params![team_id, now],
        )?;
        Ok(TeamDispatchReceipt {
            member: TeamMember {
                id: member_id,
                team_id: team_id.clone(),
                session_id: Some(created.id),
                name: name.clone(),
                role: Some(role.clone()),
                instructions: instructions.clone(),
                model_key,
                parent_id: Some(source.id.clone()),
                depth,
                created_at: crate::db::ms_to_ts(now),
            },
            entry,
            dispatch,
        })
    })();
    match result {
        Ok(receipt) => {
            tx.commit()?;
            Ok(receipt)
        }
        Err(error) => {
            let _ = tx.rollback();
            Err(error)
        }
    }
}

use crate::session_collaboration::TeamMessageAuthor as MessageAuthor;
#[derive(Clone, Copy, PartialEq)]
enum MessagePurpose {
    Question,
    PlanRevision,
    TaskExecution,
}

pub fn send_member_message(
    db: &Database,
    plugin_id: &str,
    source_session_id: &str,
    source_turn_id: &str,
    target_member_id: &str,
    text: &str,
    idempotency_key: &str,
) -> Result<(TeamEntry, crate::session_collaboration::Message)> {
    send_member(
        db,
        MessageAuthor {
            plugin_id,
            source_session_id,
            source_turn_id,
        },
        target_member_id,
        text,
        idempotency_key,
        MessagePurpose::Question,
    )
}

pub(super) fn send_plan_notification(
    db: &Database,
    plugin_id: &str,
    source_session_id: &str,
    source_turn_id: &str,
    target_member_id: &str,
    text: &str,
    idempotency_key: &str,
) -> Result<(TeamEntry, crate::session_collaboration::Message)> {
    send_member(
        db,
        MessageAuthor {
            plugin_id,
            source_session_id,
            source_turn_id,
        },
        target_member_id,
        text,
        idempotency_key,
        MessagePurpose::PlanRevision,
    )
}

pub(super) fn send_task_notification(
    db: &Database,
    plugin: &str,
    session: &str,
    turn: &str,
    target: &str,
    text: &str,
    key: &str,
) -> Result<(TeamEntry, crate::session_collaboration::Message)> {
    send_member(
        db,
        MessageAuthor {
            plugin_id: plugin,
            source_session_id: session,
            source_turn_id: turn,
        },
        target,
        text,
        key,
        MessagePurpose::TaskExecution,
    )
}

fn send_member(
    db: &Database,
    author: MessageAuthor<'_>,
    target_member_id: &str,
    text: &str,
    idempotency_key: &str,
    purpose: MessagePurpose,
) -> Result<(TeamEntry, crate::session_collaboration::Message)> {
    let MessageAuthor {
        plugin_id,
        source_session_id,
        source_turn_id,
    } = author;
    let text = validate_text(text, MAX_TEXT_CHARS, "text")?;
    let key = validate_text(idempotency_key, 200, "idempotencyKey")?;
    let source = member_for_session(db, source_session_id)?;
    let target = db
        .conn()
        .query_row(
            "SELECT session_id FROM team_members WHERE id=?1 AND team_session_id=?2",
            params![target_member_id, source.team_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .ok_or_else(|| anyhow!("NOT_FOUND: team target member not found"))?;
    let dispatch_key = format!("team-send:{key}");
    let entry_key = format!("team-send:{}:{key}", source.id);
    if let Some(dispatch_id) = db
        .conn()
        .query_row(
            "SELECT id FROM session_collaboration_messages
             WHERE plugin_id=?1 AND source_session_id=?2 AND idempotency_key=?3",
            params![plugin_id, source_session_id, dispatch_key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        let dispatch = crate::session_collaboration::get(db, &dispatch_id)?
            .ok_or_else(|| anyhow!("NOT_FOUND: team dispatch receipt is unavailable"))?;
        if dispatch.target_session_id != target
            || dispatch.content != text
            || dispatch.kind != "message"
        {
            return Err(anyhow!(
                "IDEMPOTENCY_CONFLICT: key was reused with different team message"
            ));
        }
        let entry = entry_for_key(db, &source.team_id, &entry_key)?
            .ok_or_else(|| anyhow!("NOT_FOUND: team message entry is unavailable"))?;
        return Ok((entry, dispatch));
    }
    let turn_valid: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM turns WHERE id=?1 AND session_id=?2 AND status='running')",
        params![source_turn_id, source_session_id],
        |row| row.get(0),
    )?;
    if !turn_valid {
        return Err(anyhow!(
            "PERMISSION_DENIED: team message requires the active source turn"
        ));
    }
    let tx = if db.conn().is_autocommit() {
        Some(db.conn().unchecked_transaction()?)
    } else {
        None
    };
    let result = (|| {
        check_dispatch_budget(
            db,
            &source.team_id,
            plugin_id,
            source_session_id,
            source_turn_id,
            &dispatch_key,
        )?;
        let outstanding: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM team_dispatches d
         JOIN session_collaboration_messages m ON m.id=d.message_id
         WHERE d.team_session_id=?1 AND d.source_session_id=?2 AND m.target_session_id=?3
           AND m.status IN ('queued','running'))",
            params![source.team_id, source_session_id, target],
            |r| r.get(0),
        )?;
        if purpose == MessagePurpose::Question && source.depth == 0 && outstanding {
            return Err(anyhow!(
                "CONFLICT: member work is pending; wait for its completion notification"
            ));
        }
        let mut dispatch = crate::session_collaboration::send_team_record(
            db,
            MessageAuthor {
                plugin_id,
                source_session_id,
                source_turn_id,
            },
            &target,
            &text,
            &dispatch_key,
            source.depth == 0 && purpose != MessagePurpose::TaskExecution,
        )?;
        record_dispatch_budget(
            db,
            &source.team_id,
            plugin_id,
            source_session_id,
            source_turn_id,
            &dispatch_key,
            &dispatch.id,
        )?;
        dispatch.team_context = dispatch_context(db, &dispatch)?;
        let entry = append_entry_in_transaction(
            db,
            AppendEntryInput {
                team_id: &source.team_id,
                kind: "message",
                speaker_kind: speaker_kind(source.depth),
                speaker_member_id: Some(&source.id),
                text: &text,
                idempotency_key: Some(&entry_key),
                source_turn_id: Some(source_turn_id),
            },
        )?;
        Ok((entry, dispatch))
    })();
    match result {
        Ok(receipt) => {
            if let Some(tx) = tx {
                tx.commit()?;
            }
            Ok(receipt)
        }
        Err(error) => {
            if let Some(tx) = tx {
                tx.rollback()?;
            }
            Err(error)
        }
    }
}

pub fn update_member(
    db: &Database,
    team_id: &str,
    source_session_id: &str,
    member_id: &str,
    name: Option<&str>,
    role: Option<&str>,
    instructions: Option<&str>,
) -> Result<TeamMember> {
    let source = member_for_session(db, source_session_id)?;
    if source.team_id != team_id {
        return Err(anyhow!(
            "PERMISSION_DENIED: active session is outside this team"
        ));
    }
    let target = read_members(db, team_id)?
        .into_iter()
        .find(|member| member.id == member_id)
        .ok_or_else(|| anyhow!("NOT_FOUND: team member not found"))?;
    let source_is_leader = source.session_id.as_deref() == Some(team_id)
        && source.depth == 0
        && source.parent_id.is_none();
    if !source_is_leader && source.id != target.id {
        return Err(anyhow!(
            "PERMISSION_DENIED: members may edit only their own team role"
        ));
    }
    if target.session_id.is_none() {
        return Err(anyhow!("NOT_FOUND: team member session no longer exists"));
    }
    let name = name
        .map(|value| validate_text(value, MAX_NAME_CHARS, "name"))
        .transpose()?;
    let role = role
        .map(|value| validate_text(value, MAX_ROLE_CHARS, "role"))
        .transpose()?;
    let instructions = instructions.map(validate_instructions).transpose()?;
    if name.is_none() && role.is_none() && instructions.is_none() {
        return Err(anyhow!(
            "INVALID_ARGUMENT: at least one member field is required"
        ));
    }
    db.conn().execute(
        "UPDATE team_members SET name=COALESCE(?2,name), role=COALESCE(?3,role),
         instructions=COALESCE(?4,instructions) WHERE id=?1 AND team_session_id=?5",
        params![member_id, name, role, instructions, team_id],
    )?;
    db.conn().execute(
        "UPDATE team_conversations SET updated_at=?2 WHERE session_id=?1",
        params![team_id, crate::db::now_ms()],
    )?;
    read_members(db, team_id)?
        .into_iter()
        .find(|member| member.id == member_id)
        .ok_or_else(|| anyhow!("NOT_FOUND: team member not found"))
}

pub(super) fn check_dispatch_budget(
    db: &Database,
    team_id: &str,
    plugin_id: &str,
    source_session_id: &str,
    source_turn_id: &str,
    idempotency_key: &str,
) -> Result<()> {
    let replay: bool = db.conn().query_row(
        "SELECT EXISTS(SELECT 1 FROM team_dispatches WHERE plugin_id=?1
         AND source_session_id=?2 AND idempotency_key=?3)",
        params![plugin_id, source_session_id, idempotency_key],
        |row| row.get(0),
    )?;
    if replay {
        return Ok(());
    }
    // Use timeline order, not wall time. Several invitations and a follow-up
    // can share a millisecond. Each explicit user target counts separately.
    let total: i64 = db.conn().query_row(
        &format!(
            "SELECT COUNT(*) FROM {} WHERE d.team_session_id=?1 AND e.seq >= COALESCE((
                SELECT MAX(seq) FROM team_entries WHERE team_session_id=?1 AND speaker_kind='user'
            ), 0)",
            super::receipts::DISPATCH_ENTRY_JOIN
        ),
        [team_id],
        |row| row.get(0),
    )?;
    if total >= MAX_DISPATCHES_PER_QUESTION {
        return Err(anyhow!(
            "LIMIT_EXCEEDED: team dispatch budget reached; publish an analysis summary"
        ));
    }
    let turn_count: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM team_dispatches WHERE team_session_id=?1 AND source_session_id=?2 AND source_turn_id=?3",
        params![team_id, source_session_id, source_turn_id], |row| row.get(0),
    )?;
    let limit = if source_session_id == team_id && source_turn_id.starts_with("user:") {
        MAX_ACTIVE_DISPATCHES
    } else {
        MAX_DISPATCHES_PER_TURN
    };
    if turn_count >= limit {
        return Err(anyhow!(
            "LIMIT_EXCEEDED: per-turn team dispatch budget reached"
        ));
    }
    let active: i64 = db.conn().query_row(
        "SELECT COUNT(*) FROM team_dispatches d JOIN session_collaboration_messages m ON m.id=d.message_id
         WHERE d.team_session_id=?1 AND m.status IN ('queued','running')",
        [team_id], |row| row.get(0),
    )?;
    if active >= MAX_ACTIVE_DISPATCHES {
        return Err(anyhow!(
            "LIMIT_EXCEEDED: team dispatch concurrency limit reached"
        ));
    }
    Ok(())
}

pub(super) fn record_dispatch_budget(
    db: &Database,
    team_id: &str,
    plugin_id: &str,
    source_session_id: &str,
    source_turn_id: &str,
    idempotency_key: &str,
    message_id: &str,
) -> Result<()> {
    db.conn().execute(
        "INSERT INTO team_dispatches(message_id,team_session_id,plugin_id,source_session_id,source_turn_id,idempotency_key,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![message_id, team_id, plugin_id, source_session_id, source_turn_id, idempotency_key, crate::db::now_ms()],
    )?;
    Ok(())
}

pub(super) fn member_for_session(db: &Database, session_id: &str) -> Result<TeamMember> {
    let team_id: Option<String> = db
        .conn()
        .query_row(
            "SELECT team_session_id FROM team_members WHERE session_id=?1 AND (team_session_id=session_id OR create_idempotency_key IS NOT NULL)",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    let team_id =
        team_id.ok_or_else(|| anyhow!("PERMISSION_DENIED: session is not a team member"))?;
    read_members(db, &team_id)?
        .into_iter()
        .find(|member| member.session_id.as_deref() == Some(session_id))
        .ok_or_else(|| anyhow!("PERMISSION_DENIED: session is not a team member"))
}

fn resolve_model_key(
    db: &Database,
    requested: Option<&str>,
    inherited_provider: Option<&str>,
    inherited_model: Option<&str>,
) -> Result<(Option<String>, Option<String>, Option<String>)> {
    let (provider_id, model_id) = match requested {
        Some(value) => {
            let value = validate_text(value, 512, "modelKey")?;
            let (provider_id, model_id) = value
                .split_once('/')
                .filter(|(provider, model)| !provider.is_empty() && !model.is_empty())
                .ok_or_else(|| anyhow!("INVALID_ARGUMENT: modelKey must be providerId/modelId"))?;
            let available: bool = db.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM providers p JOIN models m ON m.provider_id=p.id
                 WHERE p.id=?1 AND p.enabled=1 AND m.model_id=?2)",
                params![provider_id, model_id],
                |row| row.get(0),
            )?;
            if !available {
                return Err(anyhow!("NOT_FOUND: selected team model is unavailable"));
            }
            (Some(provider_id.to_owned()), Some(model_id.to_owned()))
        }
        None => (
            inherited_provider.map(str::to_owned),
            inherited_model.map(str::to_owned),
        ),
    };
    let key = provider_id
        .as_ref()
        .zip(model_id.as_ref())
        .map(|(provider, model)| format!("{provider}/{model}"));
    Ok((provider_id, model_id, key))
}

fn repository_title_for_member(name: &str, role: &str) -> String {
    format!("{} - {}", name, role)
        .chars()
        .take(MAX_TITLE_CHARS)
        .collect()
}

fn speaker_kind(depth: i64) -> &'static str {
    if depth == 0 {
        "leader"
    } else {
        "member"
    }
}

fn validate_instructions(value: &str) -> Result<String> {
    let value = value.trim();
    if value.chars().count() > MAX_MEMBER_INSTRUCTIONS_CHARS {
        return Err(anyhow!("LIMIT_EXCEEDED: instructions too long"));
    }
    Ok(value.to_owned())
}

fn entry_for_key(db: &Database, team_id: &str, key: &str) -> Result<Option<TeamEntry>> {
    Ok(db
        .conn()
        .query_row(
            "SELECT id, kind, speaker_kind, speaker_member_id, text, created_at,
                idempotency_key GLOB 'team-create-entry:*' AND source_turn_id IS NOT NULL
         FROM team_entries
         WHERE team_session_id=?1 AND idempotency_key=?2",
            params![team_id, key],
            |row| entry_from_row(row, team_id),
        )
        .optional()?)
}
