use super::*;

const AUDIT_RETENTION_MS: i64 = 90 * 24 * 3600 * 1000;
const TASK_RUNS_KEEP: i64 = 100;

impl Database {
    pub(crate) fn boot_maintenance(&self) -> Result<()> {
        let now = now_ms();
        self.conn.execute("UPDATE kv SET value_json = json_set(value_json, '$.phase', 'interrupted')
            WHERE ns = 'session.compaction-progress.v1' AND json_extract(value_json, '$.phase') IN ('running', 'prepared')", [])?;
        let _ = self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_turns_ended_at ON turns(ended_at DESC)",
            [],
        );
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS memory_candidates (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                scope TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session')),
                scope_key TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                kind TEXT NOT NULL,
                confidence REAL,
                source TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')) DEFAULT 'pending',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                resolved_at INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_memory_candidates_session ON memory_candidates(session_id, status, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_memory_candidates_scope ON memory_candidates(scope, scope_key, status, created_at DESC);",
        )?;
        let tx = self.conn.unchecked_transaction()?;
        // Old queued/action notifications must not replay an execution after
        // restart. Publish only the new, authoritative recovery snapshots.
        tx.execute("DELETE FROM plan_task_slot_changes", [])?;
        tx.execute(
            "UPDATE turns
         SET status = 'aborted', error_code = COALESCE(error_code, 'TURN_ABORTED'),
             ended_at = ?1
         WHERE status = 'running'",
            params![now],
        )?;
        tx.execute(
            "UPDATE task_runs SET status = 'aborted', ended_at = ?1 WHERE status = 'running'",
            params![now],
        )?;

        // The process waiting for the reply no longer exists, even if its
        // turn was already terminal when the host stopped.
        tx.execute(
            "UPDATE expert_confirmations SET status='interrupted' WHERE status='pending'",
            [],
        )?;

        // No durable Plan work is safe to replay after a host restart. Keep
        // terminal approved session configuration intact, but interrupt every
        // pending approval and execution descriptor that could otherwise be
        // returned as queued to the desktop runner.
        let plan_work: Vec<PlanWorkRow> = {
            let mut stmt = tx.prepare_cached(
                "SELECT request_id, session_id, turn_id, tool_call_id, execution_id,
                    status, execution_state
             FROM plan_approvals
             WHERE status = 'pending' OR execution_state IN ('queued', 'running')",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(PlanWorkRow {
                    proposal_id: row.get(0)?,
                    session_id: row.get(1)?,
                    turn_id: row.get(2)?,
                    tool_call_id: row.get(3)?,
                    execution_id: row.get(4)?,
                    status: row.get(5)?,
                    execution_state: row.get(6)?,
                })
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.execute(
            "UPDATE plan_approvals
         SET status = CASE WHEN status = 'pending' THEN 'interrupted' ELSE status END,
             resolved_at = CASE WHEN status = 'pending' THEN ?1 ELSE resolved_at END,
             execution_state = CASE
               WHEN execution_state IN ('queued', 'running') THEN 'interrupted'
               ELSE execution_state
             END,
             updated_at = ?1,
             version = version + 1,
             error_code = CASE
               WHEN status = 'pending' THEN 'PLAN_APPROVAL_INTERRUPTED'
               WHEN execution_state IN ('queued', 'running')
                 THEN 'PLAN_EXECUTION_INTERRUPTED'
               ELSE error_code
             END
         WHERE status = 'pending' OR execution_state IN ('queued', 'running')",
            params![now],
        )?;
        for PlanWorkRow {
            proposal_id,
            session_id,
            turn_id,
            tool_call_id,
            execution_id,
            status,
            execution_state,
        } in plan_work
        {
            if status == "pending" {
                crate::audit::append_tx(
                    &tx,
                    "plan_approval_interrupted",
                    Some(&session_id),
                    serde_json::json!({
                        "proposalId": proposal_id,
                        "sessionId": session_id,
                        "turnId": turn_id,
                        "toolCallId": tool_call_id,
                        "status": "interrupted",
                        "errorCode": "PLAN_APPROVAL_INTERRUPTED",
                        "reason": "host_restart"
                    }),
                )?;
            }
            if matches!(execution_state.as_deref(), Some("queued") | Some("running")) {
                crate::audit::append_tx(
                    &tx,
                    "plan_execution_interrupted",
                    Some(&session_id),
                    serde_json::json!({
                        "proposalId": proposal_id,
                        "sessionId": session_id,
                        "executionId": execution_id,
                        "errorCode": "PLAN_EXECUTION_INTERRUPTED",
                        "reason": "host_restart"
                    }),
                )?;
            }
        }
        // Keep ownership, but never replay a draft, approval or prior attempt.
        tx.execute(
            "UPDATE plan_task_slots SET phase='interrupted',version=version+1,updated_at=?1
            WHERE released_at IS NULL",
            params![now],
        )?;
        // A recovered draft keeps its contract mode even though the slot is
        // interrupted. Snapshot it before any post-handshake mode changes.
        tx.execute(
            "UPDATE plan_task_slot_changes SET payload_json = json_object(
                'sessionId', session_id, 'kind', kind, 'state', 'planning', 'proposalId', proposal_id)
             WHERE phase='interrupted' AND EXISTS (
                SELECT 1 FROM sessions s WHERE s.id=plan_task_slot_changes.session_id
                  AND s.mode=plan_task_slot_changes.kind)",
            [],
        )?;
        tx.commit()?;
        self.conn.execute(
            "DELETE FROM audit_log WHERE ts < ?1 AND kind != 'goal_completion_audit' AND NOT EXISTS (
                SELECT 1 FROM plan_task_slots t WHERE t.session_id=audit_log.session_id AND t.released_at IS NULL)",
            params![now - AUDIT_RETENTION_MS],
        )?;
        self.conn.execute(
            "DELETE FROM task_runs WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY task_id ORDER BY started_at DESC
             ) AS rn FROM task_runs
           ) WHERE rn > ?1
         )",
            params![TASK_RUNS_KEEP],
        )?;
        self.conn.execute(
            "DELETE FROM notifications
         WHERE id IN (
           SELECT id FROM notifications
           ORDER BY created_at DESC, id DESC
           LIMIT -1 OFFSET ?1
         )",
            params![NOTIFICATION_KEEP],
        )?;
        let _ = self.conn.execute_batch("PRAGMA incremental_vacuum;");
        // One-time repair: strip the Windows extended-length path prefix
        // (`//?/X:/...` → `X:/...`) from project paths stored by older versions.
        self.fix_extended_length_project_paths()?;
        Ok(())
    }

    /// Repair project paths that were stored with the Windows extended-length
    /// prefix (`//?/X:/...`). Idempotent: rows already in normal form are
    /// skipped, and duplicates are merged by keeping the most-recently-opened.
    fn fix_extended_length_project_paths(&self) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, path FROM projects WHERE path LIKE '//?/%'")?;
        let rows: Vec<(i64, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (id, old_path) in rows {
            let Some(fixed) = normalize_project_path(&old_path) else {
                continue;
            };
            if fixed == old_path {
                continue;
            }
            // Check if a row with the fixed path already exists.
            let existing: Option<i64> = self
                .conn
                .query_row(
                    "SELECT id FROM projects WHERE path = ?1",
                    params![fixed],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(keep_id) = existing {
                // Merge: reassign FKs pointing to old id, then delete the old row.
                self.conn.execute(
                    "UPDATE sessions SET project_id = ?1 WHERE project_id = ?2",
                    params![keep_id, id],
                )?;
                self.conn.execute(
                    "UPDATE scheduled_tasks SET project_id = ?1 WHERE project_id = ?2",
                    params![keep_id, id],
                )?;
                self.conn
                    .execute("DELETE FROM projects WHERE id = ?1", params![id])?;
            } else {
                self.conn.execute(
                    "UPDATE projects SET path = ?1 WHERE id = ?2",
                    params![fixed, id],
                )?;
            }
        }
        Ok(())
    }
}

// ---- legacy database reset ----------------------------------------------

/// Breaking reset for pre-v7 files (D119): transcript content moved out of
/// SQLite and old schemas get no data migration. The file (WAL folded back in
/// by the caller) is archived next to itself for manual recovery; `-wal` /
/// `-shm` leftovers are removed so the fresh database starts clean.
pub(crate) fn archive_legacy_db(path: &Path, version: i64) -> Result<()> {
    let bak = path.with_extension("sqlite.v6.bak");
    // Keep the newest archive if several legacy files are opened in sequence.
    let _ = std::fs::remove_file(&bak);
    std::fs::rename(path, &bak)
        .with_context(|| format!("archive {} -> {}", path.display(), bak.display()))?;
    for suffix in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
    }
    tracing::warn!(
        from_version = version,
        archived = %bak.display(),
        "pre-v7 database archived; starting fresh (D119 transcript-file reset)"
    );
    Ok(())
}

pub(crate) fn migrate_and_validate_top_level_mode(
    value: &mut Value,
    key: &str,
    context: &str,
) -> Result<()> {
    let object = value
        .as_object_mut()
        .ok_or_else(|| anyhow!("{context} must be an object"))?;
    let Some(item) = object.get_mut(key) else {
        return Ok(());
    };
    let mode = item
        .as_str()
        .ok_or_else(|| anyhow!("{context}.{key} must be the string 'agent', 'plan' or 'goal'"))?;
    match mode {
        "chat" => *item = Value::String("plan".into()),
        "agent" | "plan" | "goal" => {}
        other => {
            return Err(anyhow!(
                "{context}.{key} has invalid mode '{other}'; expected 'agent', 'plan' or 'goal'"
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_session_modes(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let invalid: Option<(String, String)> = tx
        .query_row(
            "SELECT id, mode FROM sessions
             WHERE mode NOT IN ('agent', 'plan', 'goal')
             LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((id, mode)) = invalid {
        return Err(anyhow!(
            "session '{id}' has invalid mode '{mode}'; expected 'agent', 'plan' or 'goal'"
        ));
    }
    Ok(())
}

fn validate_default_command_shell(
    settings: &Value,
    catalog: &crate::tools::shell::ShellCatalog,
) -> Result<()> {
    let Some(object) = settings.as_object() else {
        return Err(anyhow!("app settings JSON must be an object"));
    };
    let Some(value) = object.get("defaultCommandShell") else {
        return Ok(());
    };
    let shell_id = value
        .as_str()
        .ok_or_else(|| anyhow!("app settings defaultCommandShell must be a string"))?;
    if !crate::tools::shell::is_known_shell_id(shell_id) {
        return Err(anyhow!(
            "app settings defaultCommandShell has unknown shell ID '{shell_id}'"
        ));
    }
    if !catalog.choices.iter().any(|choice| choice.id == shell_id) {
        return Err(anyhow!(
            "app settings defaultCommandShell '{shell_id}' is unavailable on this platform"
        ));
    }
    Ok(())
}

pub(crate) fn migrate_app_settings(
    tx: &rusqlite::Transaction<'_>,
    catalog: &crate::tools::shell::ShellCatalog,
) -> Result<()> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let Some(raw) = existing else {
        return Ok(());
    };
    let mut settings = serde_json::from_str::<Value>(&raw)
        .with_context(|| "app settings JSON is malformed during migration")?;
    if !settings.is_object() {
        return Err(anyhow!(
            "app settings JSON must be an object during migration"
        ));
    }
    let before = settings.clone();
    strip_obsolete_plan_approval_permission_mode(&mut settings);
    migrate_and_validate_top_level_mode(&mut settings, "defaultMode", "app settings")?;
    validate_default_command_shell(&settings, catalog)?;
    if settings != before {
        tx.execute(
            "UPDATE kv SET value_json = ?1, updated_at = ?2
             WHERE ns = 'app' AND key = 'app'",
            params![settings.to_string(), now_ms()],
        )?;
    }
    Ok(())
}

fn normalize_scheduled_config_modes(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let scheduled: Vec<(String, String)> = {
        let mut stmt = tx.prepare("SELECT id, config_json FROM scheduled_tasks")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (id, raw) in scheduled {
        let mut value = serde_json::from_str::<Value>(&raw)
            .with_context(|| format!("scheduled task '{id}' config_json is malformed"))?;
        if !value.is_object() {
            return Err(anyhow!(
                "scheduled task '{id}' config_json must be an object"
            ));
        }
        let before = value.clone();
        migrate_and_validate_top_level_mode(
            &mut value,
            "mode",
            &format!("scheduled task '{id}' config_json"),
        )?;
        if value != before {
            tx.execute(
                "UPDATE scheduled_tasks SET config_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![value.to_string(), now_ms(), id],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn migrate_v7_to_v8(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let shell_catalog = crate::tools::shell::catalog(None);
    tx.execute("UPDATE sessions SET mode = 'plan' WHERE mode = 'chat'", [])?;
    validate_session_modes(&tx)?;
    migrate_app_settings(&tx, &shell_catalog)?;

    normalize_scheduled_config_modes(&tx)?;

    tx.execute_batch(PLAN_APPROVALS_SCHEMA)?;
    tx.pragma_update(None, "user_version", 8i64)?;
    tx.commit()?;
    Ok(())
}

fn migrate_v8_to_v9_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let has_approvals: bool = tx.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM sqlite_master
             WHERE type = 'table' AND name = 'plan_approvals'
         )",
        [],
        |row| row.get(0),
    )?;

    if has_approvals {
        for index in [
            "idx_plan_approvals_session",
            "idx_plan_approvals_pending",
            "idx_plan_approvals_one_pending_session",
            "idx_plan_approvals_execution_queue",
            "idx_plan_approvals_execution_id",
        ] {
            tx.execute_batch(&format!("DROP INDEX IF EXISTS {index};"))?;
        }
        tx.execute_batch("ALTER TABLE plan_approvals RENAME TO plan_approvals_v8;")?;
    }
    tx.execute_batch(PLAN_APPROVALS_SCHEMA)?;
    if has_approvals {
        let now = now_ms();
        tx.execute(
            "INSERT INTO plan_approvals (
                 request_id, session_id, turn_id, tool_call_id, plan_json,
                 title, question, status, action, target_permission_mode,
                 feedback, created_at, updated_at, expires_at, resolved_at,
                 error_code, version
             )
             SELECT request_id, session_id, turn_id, tool_call_id, plan_json,
                    '', '',
                    CASE WHEN status = 'pending' THEN 'interrupted' ELSE status END,
                    action, target_permission_mode, feedback, created_at,
                    CASE WHEN status = 'pending' THEN ?1
                         ELSE COALESCE(resolved_at, created_at) END,
                    expires_at,
                    CASE WHEN status = 'pending' THEN ?1 ELSE resolved_at END,
                    CASE WHEN status = 'pending' THEN 'PLAN_APPROVAL_INTERRUPTED'
                         ELSE error_code END,
                    CASE WHEN status = 'pending' THEN 2 ELSE 1 END
             FROM plan_approvals_v8",
            params![now],
        )?;
        tx.execute_batch("DROP TABLE plan_approvals_v8;")?;
    }
    Ok(())
}

fn migrate_v9_to_v10_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let shell_catalog = crate::tools::shell::catalog(None);
    migrate_app_settings(tx, &shell_catalog)?;
    normalize_scheduled_config_modes(tx)?;
    validate_session_modes(tx)?;
    let now = now_ms();

    // v9 did not enforce one live turn per session. Abort every old live row
    // before creating the partial unique index, including duplicate rows from
    // a damaged database.
    tx.execute(
        "UPDATE turns
         SET status = 'aborted', error_code = COALESCE(error_code, 'TURN_ABORTED'),
             ended_at = COALESCE(ended_at, ?1)
         WHERE status = 'running'",
        params![now],
    )?;
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_turns_one_running_session
         ON turns(session_id) WHERE status = 'running';",
    )?;
    tx.execute(
        "UPDATE plan_approvals
         SET expires_at = created_at + ?1
         WHERE status = 'pending' AND expires_at IS NULL",
        params![PLAN_APPROVAL_TIMEOUT_MS],
    )?;
    tx.pragma_update(None, "user_version", 10i64)?;
    Ok(())
}

/// v11 adds the Plan/Goal approval discriminator (D198). Legacy rows are Plan
/// contracts by definition, which is exactly the column default.
fn migrate_v10_to_v11_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    // A v8 database migrated in the same chain already created the table from
    // PLAN_APPROVALS_SCHEMA, which carries `kind`; only true v10 files need it.
    let has_kind: bool = tx.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM pragma_table_info('plan_approvals') WHERE name = 'kind'
         )",
        [],
        |row| row.get(0),
    )?;
    if !has_kind {
        tx.execute_batch(
            "ALTER TABLE plan_approvals
             ADD COLUMN kind TEXT NOT NULL DEFAULT 'plan'
             CHECK (kind IN ('plan', 'goal'));",
        )?;
    }
    validate_session_modes(tx)?;
    tx.pragma_update(None, "user_version", 11i64)?;
    Ok(())
}

/// v12 historically created A2A tables. Those tables are dropped in v13, so
/// this step is now a version-only bump.
fn migrate_v11_to_v12_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.pragma_update(None, "user_version", 12i64)?;
    Ok(())
}

/// v13 drops the withdrawn A2A tables (ADR 0165).
fn migrate_v12_to_v13_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        r#"
        DROP TABLE IF EXISTS a2a_push_configs;
        DROP TABLE IF EXISTS a2a_artifacts;
        DROP TABLE IF EXISTS a2a_messages;
        DROP TABLE IF EXISTS a2a_tasks;
        "#,
    )?;
    tx.pragma_update(None, "user_version", 13i64)?;
    Ok(())
}

/// v14 adds the plugin session ownership sidecar and hides soft-deleted
/// plugin sessions from the normal session catalog. Existing sessions remain
/// live and have a null deletion timestamp.
fn migrate_v13_to_v14_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let has_deleted_at: bool = tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'deleted_at'
        )",
        [],
        |row| row.get(0),
    )?;
    if !has_deleted_at {
        tx.execute_batch("ALTER TABLE sessions ADD COLUMN deleted_at INTEGER;")?;
    }
    tx.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_sessions_deleted
          ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS session_import_origins (
          plugin_id    TEXT NOT NULL,
          source_id    TEXT NOT NULL,
          external_id  TEXT NOT NULL,
          session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
          source_label TEXT,
          origin_json  TEXT,
          created_at   INTEGER NOT NULL,
          UNIQUE(plugin_id, source_id, external_id)
        );
        CREATE INDEX IF NOT EXISTS idx_session_import_origins_plugin
          ON session_import_origins(plugin_id, source_id, created_at DESC);
        "#,
    )?;
    tx.pragma_update(None, "user_version", 14i64)?;
    Ok(())
}

/// v15 persists the Host-owned turn queue (D375 / ADR 0213). Queued prompts
/// used to live in renderer memory; the table lets a restart restore them in
/// order, held until a controller attaches.
pub(crate) fn migrate_v14_to_v15_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS turn_queue (
          id               TEXT PRIMARY KEY,
          session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          principal        TEXT NOT NULL,
          idempotency_key  TEXT,
          input_hash       TEXT NOT NULL,
          content          TEXT NOT NULL,
          attachments_json TEXT,
          permission_mode  TEXT NOT NULL,
          position         INTEGER NOT NULL,
          created_at       INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_turn_queue_session
          ON turn_queue(session_id, position);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_queue_idempotency
          ON turn_queue(session_id, principal, idempotency_key)
          WHERE idempotency_key IS NOT NULL;
        "#,
    )?;
    tx.pragma_update(None, "user_version", 15i64)?;
    Ok(())
}

/// v18 adds the nullable `priority` column to the turn queue. A promoted entry
/// ("send now") leaves before the plain queue, in the order it was promoted;
/// existing rows stay NULL and keep their `position` order.
pub(crate) fn migrate_v17_to_v18_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let has_queue: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_queue')",
        [],
        |row| row.get(0),
    )?;
    let has_priority: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('turn_queue') WHERE name = 'priority')",
        [],
        |row| row.get(0),
    )?;
    if has_queue && !has_priority {
        tx.execute_batch("ALTER TABLE turn_queue ADD COLUMN priority INTEGER;")?;
    }
    tx.pragma_update(None, "user_version", 18i64)?;
    Ok(())
}

pub(crate) fn migration_backup_path(path: &Path, version: i64) -> PathBuf {
    path.with_extension(format!("sqlite.v{version}.bak"))
}

pub(super) fn verify_migration_backup(path: &Path, expected_version: i64) -> Result<()> {
    let backup = Connection::open(path)
        .with_context(|| format!("open migration backup {}", path.display()))?;
    let version: i64 = backup
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .with_context(|| format!("read migration backup version {}", path.display()))?;
    if version != expected_version {
        return Err(anyhow!(
            "migration backup {} has schema version {version}, expected {expected_version}",
            path.display()
        ));
    }
    let integrity: String = backup
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .with_context(|| format!("check migration backup integrity {}", path.display()))?;
    if integrity != "ok" {
        return Err(anyhow!(
            "migration backup {} failed integrity check: {integrity}",
            path.display()
        ));
    }
    Ok(())
}

pub(crate) fn create_migration_backup(
    conn: &Connection,
    path: &Path,
    version: i64,
) -> Result<PathBuf> {
    let checkpoint: (i64, i64, i64) = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .with_context(|| format!("checkpoint database before v{version} backup"))?;
    if checkpoint.0 != 0 {
        return Err(anyhow!(
            "database WAL is busy; cannot create v{version} migration backup"
        ));
    }

    let backup = migration_backup_path(path, version);
    let backup_name = backup
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| anyhow!("migration backup path is not valid UTF-8"))?;
    let temporary = backup.with_file_name(format!("{backup_name}.tmp"));
    if temporary.exists() {
        std::fs::remove_file(&temporary)
            .with_context(|| format!("remove stale migration backup {}", temporary.display()))?;
    }
    if let Err(error) = std::fs::copy(path, &temporary) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error).with_context(|| {
            format!(
                "copy schema v{version} database {} to temporary backup {}",
                path.display(),
                temporary.display()
            )
        });
    }
    if let Err(error) = verify_migration_backup(&temporary, version) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    if backup.exists() {
        std::fs::remove_file(&backup)
            .with_context(|| format!("replace existing migration backup {}", backup.display()))?;
    }
    if let Err(error) = std::fs::rename(&temporary, &backup) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error).with_context(|| {
            format!(
                "install migration backup {} from {}",
                backup.display(),
                temporary.display()
            )
        });
    }
    Ok(backup)
}

pub(crate) fn migrate_v8_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 8)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v8_to_v9_tx(&tx)?;
    migrate_v9_to_v10_tx(&tx)?;
    migrate_v10_to_v11_tx(&tx)?;
    migrate_v11_to_v12_tx(&tx)?;
    migrate_v12_to_v13_tx(&tx)?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v8 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v9_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 9)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v9_to_v10_tx(&tx)?;
    migrate_v10_to_v11_tx(&tx)?;
    migrate_v11_to_v12_tx(&tx)?;
    migrate_v12_to_v13_tx(&tx)?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v9 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v10_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 10)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v10_to_v11_tx(&tx)?;
    migrate_v11_to_v12_tx(&tx)?;
    migrate_v12_to_v13_tx(&tx)?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v10 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v11_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 11)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v11_to_v12_tx(&tx)?;
    migrate_v12_to_v13_tx(&tx)?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v11 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v12_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 12)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v12_to_v13_tx(&tx)?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v12 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v13_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 13)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v13_to_v14_tx(&tx)?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v13 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

pub(crate) fn migrate_v14_to_v15(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 14)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v14_to_v15_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v14 to v15 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}
pub(crate) fn migrate_v17_to_v18(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 17)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v17_to_v18_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v17 to v18 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

/// v19 widens the session thinking-level CHECK to include `omit` (ADR 0295).
/// SQLite cannot ALTER a CHECK, so the sessions table is rebuilt in place.
pub(crate) fn migrate_v18_to_v19_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "CREATE TABLE sessions_v19 (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  permission_mode TEXT NOT NULL DEFAULT 'inherit'
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,
  deleted_at  INTEGER,
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
INSERT INTO sessions_v19 (
  id, title, project_id, provider_id, model_id, mode, thinking_level,
  permission_mode, source, deleted_at, pinned, last_seq, created_at, updated_at
)
SELECT
  id, title, project_id, provider_id, model_id, mode, thinking_level,
  permission_mode, source, deleted_at, pinned, last_seq, created_at, updated_at
FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_v19 RENAME TO sessions;
CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;",
    )?;
    tx.pragma_update(None, "user_version", 19i64)?;
    Ok(())
}

pub(crate) fn migrate_v18_to_v19(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 18)?;
    conn.pragma_update(None, "foreign_keys", false)?;
    let result = (|| {
        let tx = conn.unchecked_transaction()?;
        migrate_v18_to_v19_tx(&tx)?;
        tx.commit().with_context(|| {
            format!(
                "commit schema v18 to v19 migration; backup {} remains",
                backup.display()
            )
        })
    })();
    let _ = conn.pragma_update(None, "foreign_keys", true);
    result
}

/// v20 persists SideAsk provenance on the child session itself. This is
/// intentionally additive: transcript files and ordinary sessions are left
/// untouched, while a renderer restart can still distinguish hidden SideAsk
/// branches from normal conversations.
pub(crate) fn migrate_v19_to_v20(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 19)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch("ALTER TABLE sessions ADD COLUMN side_ask_parent_json TEXT;")?;
    tx.pragma_update(None, "user_version", 20i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v19 to v20 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

/// v21 introduces the local-first, scope-isolated active memory store.
pub(crate) fn migrate_v20_to_v21(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 20)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(MEMORY_SCHEMA)?;
    tx.pragma_update(None, "user_version", 21i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v20 to v21 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

/// Add daily scope without changing durable record ids, revisions or soft deletion.
pub(crate) fn migrate_v21_to_v22(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 21)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TEMP TABLE memory_records_v21_backup AS
         SELECT rowid, id, scope, scope_key, title, content, kind, source, confidence,
                pinned, created_at, updated_at, accessed_at, deleted_at, revision
         FROM memory_records;
        DROP TRIGGER memory_records_ai;
        DROP TRIGGER memory_records_ad;
        DROP TRIGGER memory_records_au;
        DROP TABLE memory_records_fts;
        DROP TABLE memory_records;",
    )?;
    tx.execute_batch(MEMORY_SCHEMA)?;
    tx.execute_batch(
        "INSERT INTO memory_records SELECT * FROM memory_records_v21_backup;
        DROP TABLE memory_records_v21_backup;",
    )?;
    tx.pragma_update(None, "user_version", 22i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit daily memory migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

/// Preserve pending memory and source names independently of conversation lifetime.
pub(crate) fn migrate_v22_to_v23(conn: &Connection, path: &Path) -> Result<()> {
    let _backup = create_migration_backup(conn, path, 22)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute_batch(r#"CREATE TEMP TABLE memory_candidates_v22 AS SELECT * FROM memory_candidates;
DROP TABLE memory_candidates;
CREATE TABLE memory_candidates (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL ,
  scope       TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session')),
  scope_key   TEXT NOT NULL,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  confidence  REAL,
  source      TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')) DEFAULT 'pending',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX idx_memory_candidates_session ON memory_candidates(session_id, status, created_at DESC);
CREATE INDEX idx_memory_candidates_scope ON memory_candidates(scope, scope_key, status, created_at DESC);

INSERT INTO memory_candidates SELECT * FROM memory_candidates_v22;
DROP TABLE memory_candidates_v22;
CREATE TABLE memory_origins (
 entity_id TEXT PRIMARY KEY,
 session_id TEXT NOT NULL,
 session_title TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO memory_origins SELECT c.id,c.session_id,COALESCE(s.title,'') FROM memory_candidates c LEFT JOIN sessions s ON s.id=c.session_id;
INSERT OR IGNORE INTO memory_origins SELECT m.id,substr(m.source,7),COALESCE(s.title,'') FROM memory_records m LEFT JOIN sessions s ON s.id=substr(m.source,7) WHERE m.source LIKE 'agent:%';
INSERT OR IGNORE INTO memory_origins SELECT json_extract(a.payload_json,'$.memoryId'),c.session_id,COALESCE(s.title,'') FROM audit_log a JOIN memory_candidates c ON c.id=json_extract(a.payload_json,'$.candidateId') LEFT JOIN sessions s ON s.id=c.session_id WHERE a.kind='memory_candidate_saved' AND json_extract(a.payload_json,'$.memoryId') IS NOT NULL;
CREATE TRIGGER memory_candidate_origin AFTER INSERT ON memory_candidates BEGIN
 INSERT OR IGNORE INTO memory_origins VALUES(NEW.id,NEW.session_id,COALESCE((SELECT title FROM sessions WHERE id=NEW.session_id),'')); END;
CREATE TRIGGER memory_record_origin AFTER INSERT ON memory_records WHEN NEW.source LIKE 'agent:%' BEGIN
 INSERT OR IGNORE INTO memory_origins VALUES(NEW.id,substr(NEW.source,7),COALESCE((SELECT title FROM sessions WHERE id=substr(NEW.source,7)),'')); END;
CREATE TRIGGER memory_confirmation_origin AFTER INSERT ON audit_log WHEN NEW.kind='memory_candidate_saved' BEGIN
 INSERT OR IGNORE INTO memory_origins SELECT json_extract(NEW.payload_json,'$.memoryId'),session_id,session_title FROM memory_origins WHERE entity_id=json_extract(NEW.payload_json,'$.candidateId'); END;
CREATE TRIGGER memory_origin_before_session_delete BEFORE DELETE ON sessions BEGIN
 UPDATE memory_origins SET session_title=OLD.title WHERE session_id=OLD.id; END;

PRAGMA user_version = 23;"#)?;
    tx.commit()?;
    Ok(())
}
