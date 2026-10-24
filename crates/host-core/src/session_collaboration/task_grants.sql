CREATE TABLE IF NOT EXISTS assistant_task_grants (
 id TEXT PRIMARY KEY,
 task_id TEXT NOT NULL,
 source_session_id TEXT NOT NULL,
 source_turn_id TEXT NOT NULL,
 plugin_id TEXT NOT NULL,
 project_path TEXT NOT NULL,
 permission_ceiling TEXT NOT NULL CHECK(permission_ceiling IN ('ask','accept-edits','auto')),
 provider_id TEXT NOT NULL,
 model_id TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 max_deliveries INTEGER NOT NULL CHECK(max_deliveries BETWEEN 1 AND 8),
 revoked_at INTEGER,
 remaining_hops INTEGER NOT NULL CHECK(remaining_hops BETWEEN 1 AND 8),
 UNIQUE(plugin_id, source_session_id, task_id)
);
CREATE TABLE IF NOT EXISTS assistant_task_deliveries (
 grant_id TEXT NOT NULL REFERENCES assistant_task_grants(id),
 delivery_key TEXT NOT NULL,
 message_id TEXT NOT NULL UNIQUE,
 request_json TEXT NOT NULL,
 provider_id TEXT NOT NULL,
 model_id TEXT NOT NULL,
 PRIMARY KEY(grant_id, delivery_key)
);
