//! Verify known team layouts before migration or recovery. This build owns
//! team dispatches and must expose them to the shared session repositories.
use super::{anyhow, Connection, Context, Result};

pub(super) fn validate(conn: &Connection, version: i64) -> Result<()> {
    // The same version numbers may be reused on other branches. Require the
    // preview layout, including the v30 change in source-turn uniqueness.
    let tables: Vec<String> = conn
        .prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB 'team_*' ORDER BY name")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut expected = vec!["team_conversations", "team_entries", "team_members"];
    if version == 30 {
        expected.insert(1, "team_dispatches");
    }
    let signature: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_index_list('team_entries')
                       WHERE name='idx_team_entries_source_turn' AND [unique]=?1 AND partial=1)
            AND (SELECT count(*) FROM pragma_table_info('team_members'))=?2",
        (version == 29, if version == 29 { 7 } else { 12 }),
        |row| row.get(0),
    )?;
    if tables != expected || !signature {
        return Err(anyhow!(
            "unrecognized database layout for schema v{version}"
        ));
    }
    // Resolve columns without reading user rows. Member column order differs
    // between new databases and files upgraded by ALTER TABLE.
    for sql in [
        "SELECT s.id,s.mode,s.fast_mode,s.side_ask_parent_json,s.deleted_at,s.permission_mode FROM sessions s",
        "SELECT id,scope,source,topic_key,revision,status,project_tag FROM memory_records",
        "SELECT id,session_message_id,priority FROM turn_queue",
        "SELECT id,reply_to_message_id,permission_ceiling FROM session_collaboration_messages",
        "SELECT session_id,status,created_at,updated_at,next_seq FROM team_conversations",
        "SELECT id,team_session_id,session_id,name,role,parent_id,created_at FROM team_members",
        "SELECT id,team_session_id,seq,idempotency_key,kind,speaker_kind,speaker_member_id,speaker_name,text,source_turn_id,created_at FROM team_entries",
    ] {
        conn.prepare(sql).context("incompatible team preview database")?;
    }
    if version == 30 {
        conn.prepare("SELECT instructions,model_key,created_by_member_id,create_idempotency_key,depth FROM team_members")?;
        conn.prepare("SELECT message_id,team_session_id,plugin_id,source_session_id,source_turn_id,idempotency_key,created_at FROM team_dispatches")?;
    }
    Ok(())
}

pub(super) fn install(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TEMP VIEW available_sessions AS SELECT * FROM main.sessions;
         CREATE TEMP VIEW reserved_team_messages AS SELECT NULL AS id WHERE 0;",
    )?;
    Ok(())
}
