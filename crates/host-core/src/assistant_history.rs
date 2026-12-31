//! Read-only evidence from one registered assistant. SQLite owns discovery and
//! turn status. Only the latest live JSONL record can supply visible text.
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::{assistant_identity, db::Database, session_search, sessions, transcripts};

const MAX_ROWS: i64 = 8192;
const MAX_DISCOVERY_BYTES: usize = 8 * 1024 * 1024;
const MAX_LAYOUT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CANDIDATES: usize = 128;
const NEIGHBOR_RADIUS: i64 = 12;
const MAX_CHARS: usize = 600;
const MAX_MESSAGE_ID_CHARS: usize = 4_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session_id: String,
    query: Option<String>,
    message_id: Option<String>,
    before_seq: Option<i64>,
    #[serde(default = "default_limit")]
    limit: usize,
}

fn default_limit() -> usize {
    3
}

fn valid_token(value: &str, limit: usize) -> bool {
    !value.is_empty()
        && value.trim() == value
        && !value.chars().any(char::is_control)
        && value.chars().count() <= limit
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    message_id: String,
    role: String,
    text: String,
    created_at: i64,
    created_at_utc: String,
    revision: String,
    truncated: bool,
}

#[derive(Serialize)]
struct Hit {
    r#match: Message,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<Message>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Page {
    hits: Vec<Hit>,
    has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_before_seq: Option<i64>,
}

struct Candidate {
    id: String,
    seq: i64,
    role: String,
    score: f64,
}

/// Restrict both ends of the indexed (session_id, seq) range before matching.
/// A reference by ID can reach an older message without scanning that range.
fn discover(db: &Database, request: &Request, page: &mut Page) -> Result<Vec<Candidate>> {
    let session = &request.session_id;
    let (start, end) = if let Some(id) = &request.message_id {
        let seq = db
            .conn()
            .query_row(
                "SELECT seq FROM messages WHERE session_id=?1 AND id=?2",
                params![session, id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        let Some(seq) = seq else {
            return Ok(Vec::new());
        };
        (seq, seq)
    } else {
        let last_seq: i64 = db.conn().query_row(
            "SELECT last_seq FROM sessions WHERE id=?1",
            [session],
            |row| row.get(0),
        )?;
        let end = match request.before_seq {
            Some(cursor) if cursor > 0 => last_seq.min(cursor.saturating_sub(1)),
            Some(_) => return Ok(Vec::new()),
            None => last_seq,
        };
        page.has_more = end > MAX_ROWS;
        (end.saturating_sub(MAX_ROWS).max(0), end)
    };
    let mut stmt = db.conn().prepare_cached(
        "SELECT id,seq,role,octet_length(text),text FROM messages
         WHERE session_id=?1 AND seq BETWEEN ?2 AND ?3 AND role IN ('user','assistant')
           AND text IS NOT NULL AND tool_name IS NULL AND is_error=0
         ORDER BY seq DESC",
    )?;
    let mut remaining = MAX_DISCOVERY_BYTES;
    let mut candidates = Vec::new();
    let mut rows = stmt.query(params![session, start, end])?;
    let mut lowest_scanned_seq = end;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(1)?;
        lowest_scanned_seq = lowest_scanned_seq.min(seq);
        let role: String = row.get(2)?;
        let score = if let Some(query) = request.query.as_deref() {
            let bytes = usize::try_from(row.get::<_, i64>(3)?)?;
            if bytes > remaining {
                page.has_more = true;
                continue;
            }
            remaining -= bytes;
            let text = row.get_ref(4)?.as_str()?;
            let Some((raw_score, _)) = crate::db::text_matches_lexical_query(text, query) else {
                continue;
            };
            // Prefer user utterances on ties without starving stronger assistant matches.
            raw_score + if role == "user" { 0.15 } else { 0.0 }
        } else {
            1.0
        };
        if candidates.len() == MAX_CANDIDATES {
            page.has_more = true;
            break;
        }
        candidates.push(Candidate {
            id: row.get(0)?,
            seq,
            role,
            score,
        });
    }
    if request.query.is_some() {
        candidates.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.seq.cmp(&a.seq))
        });
        if page.has_more && lowest_scanned_seq > 0 {
            page.next_before_seq = Some(lowest_scanned_seq);
        }
    }
    Ok(candidates)
}

struct Source<'a> {
    db: &'a Database,
    session: &'a str,
    layout: transcripts::TranscriptLayout,
    reader: transcripts::MessageLineReader,
    remaining: u64,
    incomplete: bool,
}

impl Source<'_> {
    fn read(
        &mut self,
        candidate: &Candidate,
        query: Option<&str>,
        char_limit: usize,
    ) -> Result<Option<Message>> {
        if !valid_token(&candidate.id, 256) {
            return Ok(None);
        }
        // A receipt may have lost its transcript marker on legacy data. The
        // ledger also fences the generated reply to a hidden delivery.
        let allowed: bool = self
            .db
            .conn()
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM messages m
             WHERE m.session_id=?1 AND m.id=?2 AND m.role IN ('user','assistant')
               AND m.is_error=0 AND m.tool_name IS NULL
               AND (m.turn_id IS NULL OR EXISTS (
                 SELECT 1 FROM turns t WHERE t.id=m.turn_id AND t.session_id=m.session_id
                   AND t.status='completed' AND NOT EXISTS (
                     SELECT 1 FROM session_collaboration_messages c WHERE c.turn_id=t.id))))",
            )?
            .query_row(params![self.session, candidate.id], |row| row.get(0))?;
        if !allowed {
            return Ok(None);
        }
        let pos = transcripts::find_message_position(
            self.db.data_dir(),
            self.session,
            &self.layout,
            &candidate.id,
        )?
        .ok_or_else(|| anyhow!("missing history source"))?;
        let bytes = self.layout.message_source_bytes(pos, pos + 1);
        if bytes > self.remaining {
            self.incomplete = true;
            return Ok(None);
        }
        self.remaining -= bytes;
        let record = self
            .reader
            .message_at(&self.layout, pos)?
            .ok_or_else(|| anyhow!("invalid history record"))?;
        if record.id != candidate.id || record.role != candidate.role {
            return Err(anyhow!("history source changed"));
        }
        let meta = record.meta.as_ref().unwrap_or(&Value::Null);
        if record.tool_name.is_some()
            || record.is_error
            || ["sessionMessage", "parentToolCallId", "agentName"]
                .iter()
                .any(|key| meta.get(key).is_some())
            || ["internal", "hidden", "injected", "withdrawn"]
                .iter()
                .any(|key| meta[*key] == true)
            || meta
                .get("status")
                .is_some_and(|status| status != "complete")
        {
            return Ok(None);
        }
        let Some(text) = sessions::record_index_text(&record) else {
            return Ok(None);
        };
        if text.trim().is_empty() {
            return Ok(None);
        }
        let matched_needle = match query {
            Some(q) => match crate::db::text_matches_lexical_query(&text, q) {
                Some((_, needle)) => needle,
                None => return Ok(None),
            },
            None => String::new(),
        };
        let parsed_dt = chrono::DateTime::parse_from_rfc3339(&record.created_at)?;
        let created_at = parsed_dt.timestamp_millis();
        let created_at_utc = parsed_dt
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let revision = hex::encode(Sha256::digest(serde_json::to_vec(&(
            self.session,
            &record.id,
            &record.role,
            created_at,
            &text,
            meta.get("activeRevision"),
        ))?));
        let truncated = text.chars().count() > char_limit;
        let text = if truncated {
            session_search::excerpt(&text, &matched_needle, char_limit.saturating_sub(2))
        } else {
            text
        };
        Ok(Some(Message {
            message_id: record.id,
            role: record.role,
            text,
            created_at,
            created_at_utc,
            revision,
            truncated,
        }))
    }

    fn neighbor(&mut self, seq: i64, before: bool) -> Result<Option<Message>> {
        let (start, end) = if before {
            (seq.saturating_sub(NEIGHBOR_RADIUS), seq.saturating_sub(1))
        } else {
            (seq.saturating_add(1), seq.saturating_add(NEIGHBOR_RADIUS))
        };
        let mut stmt = self.db.conn().prepare_cached(
            "SELECT id,seq,role FROM messages WHERE session_id=?1 AND seq BETWEEN ?2 AND ?3
            AND role IN ('user','assistant') AND text IS NOT NULL ORDER BY seq",
        )?;
        let mut rows = stmt
            .query_map(params![self.session, start, end], |row| {
                Ok(Candidate {
                    id: row.get(0)?,
                    seq: row.get(1)?,
                    role: row.get(2)?,
                    score: 0.0,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if before {
            rows.reverse();
        }
        for row in rows {
            if let Some(message) = self.read(&row, None, MAX_CHARS)? {
                return Ok(Some(message));
            }
        }
        Ok(None)
    }
}

fn page(db: &Database, request: &Request) -> Result<Page> {
    let mut page = Page::default();
    let candidates = discover(db, request, &mut page)?;
    if candidates.is_empty() {
        return Ok(page);
    }
    let session = &request.session_id;
    let Some(layout) = sessions::bounded_session_layout(db, session, MAX_LAYOUT_BYTES)? else {
        page.has_more = true;
        return Ok(page);
    };
    let mut source = Source {
        db,
        session,
        layout,
        reader: transcripts::MessageLineReader::open(db.data_dir(), session)?
            .ok_or_else(|| anyhow!("missing history"))?,
        remaining: MAX_SOURCE_BYTES,
        incomplete: false,
    };
    let match_limit = if request.message_id.is_some() {
        MAX_MESSAGE_ID_CHARS
    } else {
        MAX_CHARS
    };
    let mut min_emitted_seq: Option<i64> = None;
    for candidate in candidates {
        let Some(message) = source.read(&candidate, request.query.as_deref(), match_limit)? else {
            continue;
        };
        if page.hits.len() == request.limit {
            page.has_more = true;
            if let Some(min_seq) = min_emitted_seq {
                page.next_before_seq = Some(
                    page.next_before_seq
                        .map_or(min_seq, |prev| prev.min(min_seq)),
                );
            }
            break;
        }
        min_emitted_seq = Some(min_emitted_seq.map_or(candidate.seq, |m| m.min(candidate.seq)));
        page.hits.push(Hit {
            r#match: message,
            before: source.neighbor(candidate.seq, true)?,
            after: source.neighbor(candidate.seq, false)?,
        });
    }
    page.has_more |= source.incomplete;
    Ok(page)
}

/// The parent transport binds sessionId. Registration, retirement, availability
/// and reads share the Host lock with restart and withdrawal.
pub fn search(db: &Database, input: Value) -> Result<Value> {
    let invalid = || {
        anyhow!(
            "INVALID_PARAMS: provide a valid session, query or messageId, and optional limit (1-5)"
        )
    };
    if input.get("query").is_some() == input.get("messageId").is_some() {
        return Err(invalid());
    }
    let request: Request = serde_json::from_value(input).map_err(|_| invalid())?;
    let session = &request.session_id;
    if !valid_token(session, 200)
        || !(1..=5).contains(&request.limit)
        || !match (&request.query, &request.message_id) {
            (Some(q), None) => valid_token(q, 128),
            (None, Some(id)) => valid_token(id, 256),
            _ => false,
        }
    {
        return Err(invalid());
    }
    if !assistant_identity::is_assistant(db, session)?
        || assistant_identity::restart::is_retired(db.conn(), session)?
        || !sessions::session_exists(db, session)?
        || sessions::session_mode(db, session)?.as_deref() != Some("agent")
    {
        return Err(anyhow!("PERMISSION_DENIED: assistant session unavailable"));
    }
    let result = page(db, &request).map_err(|error| {
        tracing::warn!(
            io = error.is::<std::io::Error>(),
            sql = error.is::<rusqlite::Error>(),
            "assistant history source unavailable"
        );
        anyhow!("assistant history source unavailable")
    })?;
    Ok(serde_json::to_value(result)?)
}
