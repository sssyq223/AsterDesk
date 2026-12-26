pub(crate) const SCHEMA_LATEST: &str = r#"
CREATE TABLE kv (
  ns         TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ns, key)
) WITHOUT ROWID;

CREATE TABLE projects (
  id             INTEGER PRIMARY KEY,
  path           TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_opened_at INTEGER NOT NULL
);

CREATE TABLE providers (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  vendor_key       TEXT NOT NULL DEFAULT 'custom',
  type             TEXT NOT NULL DEFAULT 'openai_compatible',
  protocol         TEXT NOT NULL DEFAULT 'openai_compatible',
  api_style        TEXT,
  auth_kind        TEXT NOT NULL DEFAULT 'api_key_and_base_url',
  base_url         TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  secret_ref       TEXT,
  default_model_id TEXT,
  config_json      TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  -- Owning plugin id for a row a plugin declared in `contributes.providers`
  -- (schema v17, ADR 0259). NULL is a user-owned row: the plugin refreshes its
  -- own fields on every load, while the user path may edit or delete only the
  -- rows it owns.
  owner_plugin_id  TEXT
);
CREATE INDEX idx_providers_owner ON providers(owner_plugin_id)
  WHERE owner_plugin_id IS NOT NULL;

CREATE TABLE models (
  provider_id       TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'user',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  context_window    INTEGER,
  max_output_tokens INTEGER,
  deprecated        INTEGER NOT NULL DEFAULT 0,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (provider_id, model_id)
) WITHOUT ROWID;

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  title_source TEXT NOT NULL DEFAULT 'legacy'
               CHECK (title_source IN ('legacy', 'default', 'manual', 'generated')),
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  provider_id TEXT,
  model_id    TEXT,
  mode        TEXT NOT NULL DEFAULT 'agent',
  thinking_level TEXT NOT NULL DEFAULT 'off'
                CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium',
                                          'high', 'xhigh', 'max', 'omit')),
  fast_mode INTEGER NOT NULL DEFAULT 0 CHECK (fast_mode IN (0, 1)),
  permission_mode TEXT NOT NULL DEFAULT 'inherit'
                CHECK (permission_mode IN ('inherit', 'ask', 'accept-edits', 'auto')),
  source      TEXT,
  side_ask_parent_json TEXT,
  deleted_at  INTEGER,
  pinned      INTEGER NOT NULL DEFAULT 0,
  last_seq    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);
CREATE INDEX idx_sessions_project ON sessions(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX idx_sessions_deleted ON sessions(deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE session_import_origins (
  plugin_id    TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  session_id   TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  source_label TEXT,
  origin_json  TEXT,
  created_at   INTEGER NOT NULL,
  UNIQUE(plugin_id, source_id, external_id)
);
CREATE INDEX idx_session_import_origins_plugin
  ON session_import_origins(plugin_id, source_id, created_at DESC);

CREATE TABLE turns (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'running',
  provider_id   TEXT,
  model_id      TEXT,
  error_code    TEXT,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_json    TEXT,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER
);
CREATE INDEX idx_turns_session ON turns(session_id, started_at DESC);
CREATE INDEX idx_turns_ended_at ON turns(ended_at DESC);
CREATE UNIQUE INDEX idx_turns_one_running_session
  ON turns(session_id) WHERE status = 'running';

CREATE TABLE turn_queue (
  id               TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  principal        TEXT NOT NULL,
  idempotency_key  TEXT,
  input_hash       TEXT NOT NULL,
  content          TEXT NOT NULL,
  attachments_json TEXT,
  session_message_id TEXT,
  permission_mode  TEXT NOT NULL,
  position         INTEGER NOT NULL,
  priority         INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_turn_queue_session ON turn_queue(session_id, position);
CREATE UNIQUE INDEX idx_turn_queue_idempotency
  ON turn_queue(session_id, principal, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE notifications (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('task.completed', 'task.failed')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  session_title TEXT NOT NULL,
  turn_id    TEXT NOT NULL UNIQUE,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  read_at    INTEGER
);
CREATE INDEX idx_notifications_created ON notifications(created_at DESC);
CREATE INDEX idx_notifications_unread
  ON notifications(created_at DESC) WHERE read_at IS NULL;

CREATE TABLE messages (
  mid          INTEGER PRIMARY KEY,
  id           TEXT NOT NULL UNIQUE,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES turns(id) ON DELETE SET NULL,
  seq          INTEGER NOT NULL,
  role         TEXT NOT NULL,
  tool_name    TEXT,
  is_error     INTEGER NOT NULL DEFAULT 0,
  text         TEXT,
  title_visible INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  content='messages', content_rowid='mid',
  tokenize='trigram'
);
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(rowid, text) VALUES (new.mid, new.text); END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.text IS NOT NULL
  BEGIN INSERT INTO messages_fts(messages_fts, rowid, text)
        VALUES ('delete', old.mid, old.text); END;
CREATE TRIGGER messages_au AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
      SELECT 'delete', old.mid, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text)
      SELECT new.mid, new.text WHERE new.text IS NOT NULL;
  END;

CREATE TABLE artifacts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  op         TEXT NOT NULL,
  turn_id    TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, path)
) WITHOUT ROWID;
CREATE INDEX idx_artifacts_time ON artifacts(updated_at DESC);

CREATE TABLE message_revisions (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  root_user_id    TEXT NOT NULL,
  revision_index  INTEGER NOT NULL,
  is_active       INTEGER NOT NULL DEFAULT 0,
  message_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  UNIQUE (session_id, root_user_id, revision_index)
);
CREATE INDEX idx_message_revisions_root
  ON message_revisions(session_id, root_user_id, revision_index);

CREATE TABLE scheduled_tasks (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cadence     TEXT NOT NULL DEFAULT 'manual',
  enabled     INTEGER NOT NULL DEFAULT 1,
  project_id  INTEGER REFERENCES projects(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  last_run_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE task_runs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  status     TEXT NOT NULL DEFAULT 'running',
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX idx_task_runs ON task_runs(task_id, started_at DESC);

CREATE TABLE secrets_meta (
  secret_ref TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL DEFAULT 'provider',
  owner_id   TEXT,
  kind       TEXT NOT NULL DEFAULT 'api_key',
  backend    TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  ts           INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  session_id   TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_audit_ts ON audit_log(ts);
CREATE INDEX idx_audit_session ON audit_log(session_id, ts) WHERE session_id IS NOT NULL;


CREATE TABLE memory_records (
  rowid        INTEGER PRIMARY KEY,
  id           TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'daily')),
  scope_key    TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  source       TEXT NOT NULL,
  confidence   REAL,
  pinned       INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  accessed_at  INTEGER NOT NULL,
  deleted_at   INTEGER,
  revision     INTEGER NOT NULL DEFAULT 1,
  topic_key    TEXT,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'waiting', 'done', 'abandoned', 'reference')),
  project_tag  TEXT,
  profile_section TEXT
);
CREATE INDEX idx_memory_scope ON memory_records(scope, scope_key, deleted_at, updated_at DESC);
CREATE INDEX idx_memory_updated ON memory_records(updated_at DESC);
CREATE INDEX idx_memory_topic ON memory_records(scope, topic_key, deleted_at) WHERE topic_key IS NOT NULL;
CREATE INDEX idx_memory_status ON memory_records(scope, status, deleted_at, updated_at DESC);

CREATE VIRTUAL TABLE memory_records_fts USING fts5(
  title,
  content,
  scope_key,
  topic_key,
  project_tag,
  content='memory_records', content_rowid='rowid',
  tokenize='unicode61'
);
CREATE TRIGGER memory_records_ai AFTER INSERT ON memory_records
  BEGIN INSERT INTO memory_records_fts(rowid, title, content, scope_key, topic_key, project_tag)
    VALUES (new.rowid, new.title, new.content, new.scope_key, COALESCE(new.topic_key, ''), COALESCE(new.project_tag, '')); END;
CREATE TRIGGER memory_records_ad AFTER DELETE ON memory_records
  BEGIN INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key, topic_key, project_tag)
    VALUES ('delete', old.rowid, old.title, old.content, old.scope_key, COALESCE(old.topic_key, ''), COALESCE(old.project_tag, '')); END;
CREATE TRIGGER memory_records_au AFTER UPDATE OF title, content, scope_key, topic_key, project_tag ON memory_records
  BEGIN
    INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key, topic_key, project_tag)
      VALUES ('delete', old.rowid, old.title, old.content, old.scope_key, COALESCE(old.topic_key, ''), COALESCE(old.project_tag, ''));
    INSERT INTO memory_records_fts(rowid, title, content, scope_key, topic_key, project_tag)
      VALUES (new.rowid, new.title, new.content, new.scope_key, COALESCE(new.topic_key, ''), COALESCE(new.project_tag, ''));
  END;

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

"#;

/// Additive memory schema used by the v20 -> v21 migration as well as fresh DBs.
pub(crate) const MEMORY_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS memory_records (
  rowid        INTEGER PRIMARY KEY,
  id           TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session', 'daily')),
  scope_key    TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  kind         TEXT NOT NULL,
  source       TEXT NOT NULL,
  confidence   REAL,
  pinned       INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  accessed_at  INTEGER NOT NULL,
  deleted_at   INTEGER,
  revision     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_records(scope, scope_key, deleted_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_updated ON memory_records(updated_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_records_fts USING fts5(
  title, content, scope_key,
  content='memory_records', content_rowid='rowid', tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS memory_records_ai AFTER INSERT ON memory_records
  BEGIN INSERT INTO memory_records_fts(rowid, title, content, scope_key)
    VALUES (new.rowid, new.title, new.content, new.scope_key); END;
CREATE TRIGGER IF NOT EXISTS memory_records_ad AFTER DELETE ON memory_records
  BEGIN INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key)
    VALUES ('delete', old.rowid, old.title, old.content, old.scope_key); END;
CREATE TRIGGER IF NOT EXISTS memory_records_au AFTER UPDATE OF title, content, scope_key ON memory_records
  BEGIN
    INSERT INTO memory_records_fts(memory_records_fts, rowid, title, content, scope_key)
      VALUES ('delete', old.rowid, old.title, old.content, old.scope_key);
    INSERT INTO memory_records_fts(rowid, title, content, scope_key)
      VALUES (new.rowid, new.title, new.content, new.scope_key);
  END;

CREATE TABLE IF NOT EXISTS memory_candidates (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS idx_memory_candidates_session ON memory_candidates(session_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_candidates_scope ON memory_candidates(scope, scope_key, status, created_at DESC);
"#;

/// Approval storage is kept in one batch so fresh databases and migrations
/// cannot drift in table names, checks, or indexes.
pub(crate) const PLAN_APPROVALS_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS plan_approvals (
  request_id             TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id               TEXT NOT NULL,
  tool_call_id          TEXT NOT NULL UNIQUE,
  kind                  TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'goal')),
  plan_json             TEXT NOT NULL,
  title                 TEXT NOT NULL DEFAULT '',
  question              TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'changes_requested', 'rejected',
    'expired', 'interrupted'
  )),
  action                TEXT CHECK (action IN ('approve', 'request_changes', 'reject')),
  target_permission_mode TEXT CHECK (target_permission_mode IN ('ask', 'accept-edits', 'auto')),
  feedback              TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  expires_at            INTEGER,
  resolved_at           INTEGER,
  error_code            TEXT,
  artifact_relative_path TEXT,
  artifact_sha256       TEXT,
  artifact_size_bytes   INTEGER,
  version               INTEGER NOT NULL DEFAULT 1,
  execution_id          TEXT UNIQUE,
  execution_state       TEXT CHECK (execution_state IN (
    'queued', 'running', 'completed', 'interrupted'
  ))
);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_session
  ON plan_approvals(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_approvals_pending
  ON plan_approvals(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_approvals_one_pending_session
  ON plan_approvals(session_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_queue
  ON plan_approvals(execution_state, created_at DESC)
  WHERE execution_state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_plan_approvals_execution_id
  ON plan_approvals(execution_id) WHERE execution_id IS NOT NULL;
"#;
