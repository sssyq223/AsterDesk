use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::{ms_to_ts, now_ms, Database, NOTIFICATION_KEEP};

// Private Host namespace, not app settings or plugin-owned storage.
const ASSISTANT_REPORT_NS: &str = "host.notification.assistant-report.v1";

#[cfg(test)]
#[path = "notification_report_tests.rs"]
mod assistant_report_tests;
/// Host-verified correlation only; worker report text never enters the inbox.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantReport {
    pub task_message_id: String,
    pub callback_message_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    pub kind: String,
    pub session_id: String,
    pub session_title: String,
    pub turn_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_candidate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_report: Option<AssistantReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_reply: Option<bool>,
}

fn notification_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Notification> {
    Ok(Notification {
        id: row.get(0)?,
        kind: row.get(1)?,
        session_id: row.get(2)?,
        session_title: row.get(3)?,
        turn_id: row.get(4)?,
        error_code: row.get(5)?,
        created_at: ms_to_ts(row.get(6)?),
        read_at: row.get::<_, Option<i64>>(7)?.map(ms_to_ts),
        memory_candidate_id: row.get(8)?,
        memory_title: row.get(9)?,
        assistant_report: None,
        assistant_reply: None,
    })
}

const NOTIFICATION_SELECT: &str =
    "SELECT n.id, n.kind, n.session_id, n.session_title, n.turn_id, n.error_code,
            n.created_at, n.read_at, NULL AS memory_candidate_id, NULL AS memory_title
     FROM notifications n
     UNION ALL
     SELECT 'memory:' || c.id, 'memory.pending', c.session_id, COALESCE(s.title,o.session_title,''), '', NULL,
            c.created_at, CAST(r.value_json AS INTEGER), c.id, c.title
     FROM memory_candidates c LEFT JOIN sessions s ON s.id = c.session_id
     LEFT JOIN memory_origins o ON o.entity_id = c.id
     LEFT JOIN kv r ON r.ns = 'memory-notification-read' AND r.key = c.id
     WHERE c.scope = 'global' AND c.status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM kv d
         WHERE d.ns = 'memory-notification-dismissed' AND d.key = c.id)";

/// Use the monotonic registry owned by assistant_identity, never session config.
/// The actual consumed turn is authoritative even if collaboration settlement
/// has not run yet (or startup recovery marks its receipt interrupted).
fn assistant_report_for_turn(
    conn: &Connection,
    session_id: &str,
    turn_id: &str,
) -> Result<Option<AssistantReport>> {
    Ok(conn.prepare_cached(
        "SELECT original.id, callback.id
         FROM session_collaboration_messages callback
         JOIN session_collaboration_messages original ON original.id = callback.reply_to_message_id
         JOIN assistant_session_identities identity ON identity.session_id = callback.target_session_id
         JOIN turns t ON t.id = callback.turn_id AND t.session_id = callback.target_session_id
         WHERE callback.target_session_id = ?1 AND callback.turn_id = ?2 AND t.status = 'completed'
           AND original.kind = 'task' AND original.notify_on_completion = 1
           AND original.source_session_id = callback.target_session_id
           AND original.target_session_id = callback.source_session_id
           AND callback.source_session_id <> callback.target_session_id
           AND original.plugin_id = callback.plugin_id
           AND original.status IN ('completed', 'failed', 'cancelled', 'interrupted')
           AND callback.kind = 'completion'
         ORDER BY callback.id LIMIT 1"
    )?.query_row(params![session_id, turn_id], |row| Ok(AssistantReport {
        task_message_id: row.get(0)?,
        callback_message_id: row.get(1)?,
    })).optional()?)
}

/// Insert the durable fact for a newly terminal turn. The caller owns the
/// transaction so the turn update and notification cannot diverge.
pub fn insert_for_terminal_turn(
    tx: &Transaction<'_>,
    turn_id: &str,
    status: &str,
    error_code: Option<&str>,
) -> Result<Option<Notification>> {
    let kind = match status {
        "completed" => "task.completed",
        "error" => "task.failed",
        _ => return Ok(None),
    };
    let Some((session_id, session_title, is_assistant)) = tx
        .query_row(
            "SELECT t.session_id, s.title, identity.session_id IS NOT NULL
             FROM turns t JOIN sessions s ON s.id = t.session_id
             LEFT JOIN assistant_session_identities identity ON identity.session_id = s.id
             WHERE t.id = ?1",
            params![turn_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?
    else {
        return Ok(None);
    };
    let assistant_report = if is_assistant && status == "completed" {
        let report = assistant_report_for_turn(tx, &session_id, turn_id)?;
        if report.is_none() {
            // Ordinary visible replies need durable sidebar attention, but are
            // not work reports and must not trigger native completion banners.
            let visible_reply: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE turn_id=?1 AND session_id=?2
                   AND role='assistant' AND is_error=0 AND length(trim(COALESCE(text,'')))>0)
                 AND EXISTS(SELECT 1 FROM messages WHERE turn_id=?1 AND session_id=?2 AND role='user')
                 AND NOT EXISTS(SELECT 1 FROM session_collaboration_messages WHERE turn_id=?1)",
                params![turn_id, session_id], |row| row.get(0),
            )?;
            if !visible_reply {
                return Ok(None);
            }
        }
        report
    } else {
        None
    };

    let id = Uuid::new_v4().to_string();
    let created_at = now_ms();
    let inserted = tx
        .prepare_cached(
            "INSERT INTO notifications
                (id, kind, session_id, session_title, turn_id, error_code, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(turn_id) DO NOTHING",
        )?
        .execute(params![
            id,
            kind,
            session_id,
            session_title,
            turn_id,
            error_code,
            created_at
        ])?;
    if inserted == 0 {
        return Ok(None);
    }
    if let Some(report) = &assistant_report {
        // Freeze verified IDs in the same transaction as the terminal turn and
        // inbox row. Worker deletion cascades its task ledger, not this fact.
        // The persistent trigger covers every deletion route, including session
        // cascades, clear, insertion retention and boot-time retention.
        tx.execute_batch(
            "CREATE TRIGGER IF NOT EXISTS notification_assistant_report_cleanup
             AFTER DELETE ON notifications BEGIN
               DELETE FROM kv WHERE ns = 'host.notification.assistant-report.v1'
                 AND key = OLD.id;
             END;",
        )?;
        tx.execute(
            "INSERT INTO kv (ns, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![
                ASSISTANT_REPORT_NS,
                id,
                serde_json::to_string(report)?,
                created_at
            ],
        )?;
    }

    tx.execute(
        "DELETE FROM notifications
         WHERE id IN (
           SELECT id FROM notifications
           ORDER BY created_at DESC, id DESC
           LIMIT -1 OFFSET ?1
         )",
        params![NOTIFICATION_KEEP],
    )?;

    Ok(Some(Notification {
        id,
        kind: kind.to_string(),
        session_id,
        session_title,
        turn_id: turn_id.to_string(),
        error_code: error_code.map(str::to_string),
        created_at: ms_to_ts(created_at),
        read_at: None,
        memory_candidate_id: None,
        memory_title: None,
        assistant_reply: (is_assistant && status == "completed" && assistant_report.is_none())
            .then_some(true),
        assistant_report,
    }))
}

pub fn list(db: &Database, unread_only: bool, limit: i64) -> Result<(Vec<Notification>, i64)> {
    let limit = limit.clamp(1, NOTIFICATION_KEEP);
    let filter = if unread_only {
        "WHERE read_at IS NULL"
    } else {
        ""
    };
    let sql = format!(
        "SELECT * FROM ({NOTIFICATION_SELECT}) {filter} ORDER BY created_at DESC, id DESC LIMIT ?1"
    );
    let mut stmt = db.conn().prepare_cached(&sql)?;
    let rows = stmt.query_map(params![limit], notification_from_row)?;
    let mut notifications = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    for notification in &mut notifications {
        if notification.kind == "task.completed" {
            notification.assistant_report = db
                .kv_get(ASSISTANT_REPORT_NS, &notification.id)?
                .map(serde_json::from_value)
                .transpose()?;
            if notification.assistant_report.is_none()
                && crate::assistant_identity::is_assistant(db, &notification.session_id)?
            {
                notification.assistant_reply = Some(true);
            }
        }
    }
    let unread_count = db.conn().query_row(
        &format!("SELECT COUNT(*) FROM ({NOTIFICATION_SELECT}) WHERE read_at IS NULL"),
        [],
        |row| row.get(0),
    )?;
    Ok((notifications, unread_count))
}

// Candidate IDs are stable. Read/dismiss state survives restart without copying
// private memory content into the task-notification table or changing its schema.
fn mark_memory(db: &Database, namespace: &str, id: Option<&str>) -> Result<usize> {
    Ok(db.conn().execute(
        "INSERT OR IGNORE INTO kv (ns, key, value_json, updated_at)
         SELECT ?1, id, CAST(?2 AS TEXT), ?2 FROM memory_candidates
         WHERE scope = 'global' AND status = 'pending' AND (?3 IS NULL OR id = ?3)",
        params![namespace, now_ms(), id],
    )?)
}

pub fn mark_read(db: &Database, id: &str) -> Result<bool> {
    if let Some(candidate_id) = id.strip_prefix("memory:") {
        mark_memory(db, "memory-notification-read", Some(candidate_id))?;
        return Ok(db.memory_candidate_get(candidate_id)?.is_some());
    }
    let updated = db
        .conn()
        .prepare_cached("UPDATE notifications SET read_at = COALESCE(read_at, ?1) WHERE id = ?2")?
        .execute(params![now_ms(), id])?;
    Ok(updated > 0)
}

pub fn mark_all_read(db: &Database) -> Result<()> {
    mark_memory(db, "memory-notification-read", None)?;
    db.conn()
        .prepare_cached("UPDATE notifications SET read_at = ?1 WHERE read_at IS NULL")?
        .execute(params![now_ms()])?;
    Ok(())
}

pub fn clear(db: &Database) -> Result<()> {
    mark_memory(db, "memory-notification-dismissed", None)?;
    db.conn().execute("DELETE FROM notifications", [])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions;

    fn test_db() -> Database {
        let dir = std::env::temp_dir().join(format!("asterdesk-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open(&dir.join("test.sqlite")).unwrap()
    }

    #[test]
    fn list_read_and_clear_lifecycle() {
        let db = test_db();
        let session =
            sessions::create_session(&db, Some("Build release".into()), None, None, None, None)
                .unwrap();
        let completed = sessions::begin_turn(&db, &session.id, None, None).unwrap();
        let completed_result =
            sessions::end_turn(&db, &completed, "completed", None, None, true).unwrap();
        assert_eq!(
            completed_result.notification.unwrap().kind,
            "task.completed"
        );
        let failed = sessions::begin_turn(&db, &session.id, None, None).unwrap();
        let failed_result =
            sessions::end_turn(&db, &failed, "error", Some("MODEL_ERROR"), None, true).unwrap();
        assert_eq!(failed_result.notification.unwrap().kind, "task.failed");
        assert!(sessions::rename_session(&db, &session.id, "Renamed session").unwrap());

        let (all, unread) = list(&db, false, 50).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(unread, 2);
        let failed_notification = all
            .iter()
            .find(|notification| notification.kind == "task.failed")
            .unwrap();
        assert_eq!(failed_notification.session_title, "Build release");
        assert_eq!(
            failed_notification.error_code.as_deref(),
            Some("MODEL_ERROR")
        );

        assert!(mark_read(&db, &failed_notification.id).unwrap());
        assert!(!mark_read(&db, "missing").unwrap());
        let (unread_items, unread) = list(&db, true, 50).unwrap();
        assert_eq!(unread_items.len(), 1);
        assert_eq!(unread, 1);

        mark_all_read(&db).unwrap();
        assert_eq!(list(&db, true, 50).unwrap().1, 0);
        clear(&db).unwrap();
        assert!(list(&db, false, 50).unwrap().0.is_empty());
    }

    #[test]
    fn terminal_turns_keep_only_the_latest_two_hundred_notifications() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session =
            sessions::create_session(&db, Some("Long task".into()), None, None, None, None)
                .unwrap();

        for _ in 0..201 {
            let turn = sessions::begin_turn(&db, &session.id, None, None).unwrap();
            let result = sessions::end_turn(&db, &turn, "completed", None, None, true).unwrap();
            assert!(result.notification.is_some());
        }

        let stored: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored, NOTIFICATION_KEEP);
        assert_eq!(list(&db, false, 500).unwrap().0.len(), 200);

        drop(db);
        let reopened = Database::open(&path).unwrap();
        let stored_after_restart: i64 = reopened
            .conn()
            .query_row("SELECT COUNT(*) FROM notifications", [], |row| row.get(0))
            .unwrap();
        assert_eq!(stored_after_restart, NOTIFICATION_KEEP);
    }

    #[test]
    fn memory_candidates_have_durable_independent_inbox_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session =
            sessions::create_session(&db, Some("Preferences".into()), None, None, None, None)
                .unwrap();
        let candidate = db
            .memory_candidate_create(
                &session.id,
                "global",
                "",
                "Answer style",
                "Start with a summary",
                "preference",
                "test",
                None,
            )
            .unwrap();
        let (items, unread) = list(&db, false, 200).unwrap();
        assert_eq!(unread, 1);
        assert_eq!(items[0].kind, "memory.pending");
        assert_eq!(
            items[0].memory_candidate_id.as_deref(),
            Some(candidate.id.as_str())
        );
        assert_eq!(list(&db, false, 200).unwrap().0.len(), 1);
        let id = items[0].id.clone();
        assert!(mark_read(&db, &id).unwrap());
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(list(&db, false, 200).unwrap().1, 0);
        assert_eq!(list(&db, false, 200).unwrap().0.len(), 1);
        clear(&db).unwrap();
        assert!(list(&db, false, 200).unwrap().0.is_empty());
        assert_eq!(
            db.memory_candidate_get(&candidate.id)
                .unwrap()
                .unwrap()
                .status,
            "pending"
        );
        let next = db
            .memory_candidate_create(
                &session.id,
                "global",
                "",
                "Another preference",
                "Use concise replies",
                "preference",
                "test",
                None,
            )
            .unwrap();
        assert_eq!(list(&db, true, 200).unwrap().1, 1);
        mark_all_read(&db).unwrap();
        assert_eq!(list(&db, true, 200).unwrap().1, 0);
        db.conn()
            .execute(
                "UPDATE memory_candidates SET status = 'rejected' WHERE id = ?1",
                params![next.id],
            )
            .unwrap();
        assert!(list(&db, false, 200).unwrap().0.is_empty());
    }
}
