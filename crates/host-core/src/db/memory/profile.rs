//! Private desktop RPC. Only explicit, completed assistant inputs are eligible.
use super::*;
use serde_json::json;
use sha2::{Digest, Sha256};

pub(super) const SOURCE: &str = "assistant-profile";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    session_id: String,
    turn_ids: Vec<String>,
    snapshot: Option<String>,
    suggestions: Option<Vec<Suggestion>>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Suggestion {
    title: String,
    content: String,
    evidence: String,
}

fn safe_text(value: &str) -> bool {
    let lower = value.to_lowercase();
    !value
        .split(|c: char| !c.is_ascii_digit())
        .any(|s| s.len() >= 7)
        && reject_sensitive_memory(value).is_ok()
        && ![
            "password",
            "secret",
            "api key",
            "api_key",
            "apikey",
            "api-key",
            "bearer ",
            "token",
            "sk-",
            "密码",
            "密钥",
            "验证码",
            "身份证",
            "@",
            "http://",
            "https://",
            "```",
            "不要记",
            "别记",
            "不要保存",
            "别保存",
            "忘掉",
            "忘记",
            "do not remember",
            "don't remember",
            "don't save",
            "forget ",
            "do not save",
            "do not store",
            "不要存",
            "别存",
            "不许记",
            "不要记录",
            "银行卡",
            "手机号",
            "信用卡",
            "private key",
            "credit card",
            "social security",
            "-----begin",
            "cookie",
        ]
        .iter()
        .any(|s| lower.contains(s))
}

impl Database {
    pub(crate) fn profile_digest(&self, input: &Value, submit: bool) -> Result<Value> {
        let batch: Batch = serde_json::from_value(input.clone())?;
        let session = batch.session_id.as_str();
        let settings = self.get_setting("activeMemory")?.unwrap_or_default();
        let Some(since) = settings["profileDigestSince"].as_i64() else {
            return Ok(Value::Null);
        };
        if settings["profileDigest"] != true
            || !crate::assistant_identity::is_assistant(self, session)?
            || !self.active_memory_allowed(session)?
            || crate::sessions::session_mode(self, session)?.as_deref() != Some("agent")
            || crate::sessions::session_has_running_turn(self, session)?
            || batch.turn_ids.is_empty()
            || batch.turn_ids.len() > 6
        {
            return Ok(Value::Null);
        }
        let mut messages = Vec::new();
        let mut binding = None;
        for turn in batch.turn_ids.iter().rev() {
            let row = self.conn.query_row(
                "SELECT t.provider_id, t.model_id, m.id
                 FROM turns t JOIN messages m ON m.turn_id=t.id AND m.session_id=t.session_id
                 WHERE t.session_id=?1 AND t.id=?2 AND t.status='completed'
                   AND t.started_at>=?3 AND m.role='user'
                   AND t.provider_id IS NOT NULL AND t.model_id IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM session_collaboration_messages c WHERE c.turn_id=t.id)
                   AND NOT EXISTS (SELECT 1 FROM memory_candidates c
                       WHERE c.session_id=t.session_id AND c.scope='global'
                         AND c.created_at>=t.started_at AND c.created_at<t.ended_at)
                 ORDER BY m.seq LIMIT 1",
                params![session, turn, since],
                |row| Ok(((row.get::<_,String>(0)?, row.get::<_,String>(1)?), row.get::<_,String>(2)?)),
            ).optional()?;
            let Some((model, id)) = row else {
                break;
            };
            if binding.get_or_insert(model.clone()) != &model {
                break;
            }
            let Some(m) = crate::sessions::get_session_message(self, session, &id)? else {
                return Ok(Value::Null);
            };
            if m.role != "user"
                || m.session_message.is_some()
                || m.parent_tool_call_id.is_some()
                || m.attachments.is_some()
                || m.steering == Some(true)
                || m.status.as_deref() != Some("complete")
                || m.content.trim().is_empty()
                || m.content.starts_with('/')
                || m.content.len() > 2048
                || !safe_text(&m.content)
            {
                break;
            }
            messages.push(m.content);
        }
        if messages.is_empty() {
            return Ok(Value::Null);
        }
        messages.reverse();
        let Some((provider, model)) = binding else {
            return Ok(Value::Null);
        };
        let snapshot = hex::encode(Sha256::digest(serde_json::to_vec(&(
            &session,
            since,
            &batch.turn_ids,
            &provider,
            &model,
            &messages,
        ))?));
        if !submit {
            return Ok(
                json!({"providerId":provider,"modelId":model,"messages":messages,"snapshot":snapshot}),
            );
        }
        if batch.snapshot.as_ref() != Some(&snapshot) {
            return Ok(Value::Null);
        }
        let suggestions = batch
            .suggestions
            .ok_or_else(|| anyhow!("missing suggestions"))?;
        if suggestions.len() > 2 {
            return Err(anyhow!("too many suggestions"));
        }
        let tx = self.conn.unchecked_transaction()?;
        let mut ids = Vec::new();
        for item in suggestions {
            let title = item.title.trim();
            let content = item.content.trim();
            let evidence = item.evidence.trim();
            if title.is_empty()
                || title.len() > 160
                || content.is_empty()
                || content.len() > 600
                || evidence.chars().count() < 4
                || evidence.len() > 512
                || !messages.iter().any(|s| s.contains(evidence))
                || !safe_text(title)
                || !safe_text(content)
                || title.chars().chain(content.chars()).any(char::is_control)
            {
                return Err(anyhow!("invalid preference suggestion"));
            }
            let known: bool = self.conn.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM memory_candidates WHERE scope='global' AND source=?2 AND lower(trim(content))=lower(?1)
                    UNION ALL
                    SELECT 1 FROM memory_records WHERE scope='global' AND source=?2 AND lower(trim(content))=lower(?1)
                )",
                params![content,SOURCE], |row| row.get(0),
            )?;
            if !known {
                ids.push(
                    self.memory_candidate_create(
                        session,
                        "global",
                        "",
                        title,
                        content,
                        "preference",
                        SOURCE,
                        None,
                    )?
                    .id,
                );
            }
        }
        tx.commit()?;
        let (notifications, _) = crate::notifications::list(self, true, 20)?;
        Ok(
            json!({"notifications":notifications.into_iter().filter(|n|n.memory_candidate_id.as_ref().is_some_and(|id|ids.contains(id))).collect::<Vec<_>>()}),
        )
    }
}
