-- Team preview 625e58c8b, additive schema only.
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
