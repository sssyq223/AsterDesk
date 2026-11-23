CREATE TABLE IF NOT EXISTS session_collaboration_outcomes (
  message_id TEXT PRIMARY KEY REFERENCES session_collaboration_messages(id) ON DELETE CASCADE,
  outcome_json TEXT NOT NULL
);
