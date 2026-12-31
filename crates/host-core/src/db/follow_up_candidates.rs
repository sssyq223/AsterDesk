//! Private, untrusted proposals and atomic processing receipts; never delivery authority.
use super::{anyhow, Connection, Context, OptionalExtension, Path, Result, Serialize};
use rusqlite::{params, Transaction, TransactionBehavior};

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Proposal {
    pub source_seq: i64,
    pub quote: String,
    pub summary: String,
}
#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CommitArgs {
    pub session_id: String,
    pub authorization_revision: i64,
    pub cursor_revision: i64,
    pub commit_id: String,
    pub candidates: Vec<Proposal>,
}

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS assistant_follow_up_commits (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  commit_id TEXT NOT NULL CHECK(length(CAST(commit_id AS BLOB)) BETWEEN 1 AND 128),
  authorization_revision INTEGER NOT NULL CHECK(authorization_revision>0),
  authorization_after_seq INTEGER NOT NULL CHECK(authorization_after_seq>=0),
  request_json TEXT NOT NULL CHECK(length(CAST(request_json AS BLOB))<=640000),
  response_json TEXT NOT NULL,
  through_seq INTEGER NOT NULL CHECK(through_seq>0),
  cursor_revision INTEGER NOT NULL CHECK(cursor_revision>0),
  PRIMARY KEY(session_id,commit_id)
);
CREATE TABLE IF NOT EXISTS assistant_follow_up_candidates (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  authorization_revision INTEGER NOT NULL,
  authorization_after_seq INTEGER NOT NULL,
  source_seq INTEGER NOT NULL CHECK(source_seq>0),
  quote TEXT NOT NULL CHECK(length(CAST(quote AS BLOB)) BETWEEN 1 AND 2000),
  summary TEXT NOT NULL CHECK(length(CAST(summary AS BLOB)) BETWEEN 1 AND 1000),
  status TEXT NOT NULL DEFAULT 'candidate' CHECK(status='candidate'),
  FOREIGN KEY(session_id,commit_id) REFERENCES assistant_follow_up_commits(session_id,commit_id) ON DELETE CASCADE,
  UNIQUE(session_id,commit_id,source_seq,quote)
);
CREATE INDEX IF NOT EXISTS follow_up_candidates_epoch ON assistant_follow_up_candidates(session_id,authorization_revision,source_seq,id);
"#;

pub(super) fn migrate(conn: &Connection, path: &Path) -> Result<()> {
    let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if !matches!(version, 29 | 30 | 45) {
        return Ok(());
    }
    let exists:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='assistant_follow_up_commits' AND type='table')",[],|r|r.get(0))?;
    if exists && version != 45 {
        return Ok(());
    }
    let backup = super::reminder_check_ins::reminder_backup(conn, path, version)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(SCHEMA).with_context(|| {
        format!(
            "add follow-up proposals; backup {} remains",
            backup.display()
        )
    })?;
    if version == 45 {
        tx.pragma_update(None, "user_version", 46)?;
    }
    tx.commit()?;
    Ok(())
}

pub(crate) fn receipt(
    conn: &Connection,
    session_id: &str,
    commit_id: &str,
) -> Result<Option<(i64, i64, String, String)>> {
    Ok(conn
        .query_row(
            "SELECT authorization_revision,authorization_after_seq,request_json,response_json
         FROM assistant_follow_up_commits WHERE session_id=?1 AND commit_id=?2",
            params![session_id, commit_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?)
}

// Caller holds the Immediate transaction and has checked all evidence first.
// At most 32 candidate inserts, one receipt insert and one cursor update.
pub(crate) fn persist(
    conn: &Connection,
    request: &CommitArgs,
    cursor: &super::follow_up_cursors::Cursor,
    authorization: &super::follow_up_authorizations::Authorization,
    through: i64,
    more: bool,
    request_json: &str,
) -> Result<serde_json::Value> {
    let revision = cursor
        .revision
        .checked_add(1)
        .ok_or_else(|| anyhow!("follow-up cursor revision exhausted"))?;
    let ids: Vec<String> = request
        .candidates
        .iter()
        .map(|_| uuid::Uuid::new_v4().to_string())
        .collect();
    let response = serde_json::json!({"commitId":request.commit_id,"throughSeq":through,"cursorRevision":revision,"candidateIds":ids});
    conn.execute(
        "INSERT INTO assistant_follow_up_commits(session_id,commit_id,authorization_revision,
         authorization_after_seq,request_json,response_json,through_seq,cursor_revision)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            request.session_id,
            request.commit_id,
            authorization.revision,
            authorization.enabled_after_seq,
            request_json,
            serde_json::to_string(&response)?,
            through,
            revision
        ],
    )?;
    for (proposal, id) in request.candidates.iter().zip(&ids) {
        conn.execute(
            "INSERT INTO assistant_follow_up_candidates(id,session_id,commit_id,authorization_revision,
             authorization_after_seq,source_seq,quote,summary,status)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'candidate')",
            params![id,request.session_id,request.commit_id,authorization.revision,
                authorization.enabled_after_seq,proposal.source_seq,proposal.quote,proposal.summary],
        )?;
    }
    let changed = conn.execute(
        "UPDATE assistant_follow_up_cursors SET last_processed_seq=?3,
         pending_until_seq=CASE WHEN ?5 THEN pending_until_seq ELSE ?3 END,
         last_user_message_at=CASE WHEN ?5 THEN last_user_message_at ELSE NULL END,
         next_run_at=CASE WHEN ?5 THEN next_run_at ELSE NULL END,revision=?4
         WHERE session_id=?1 AND authorization_revision=?2 AND revision=?6",
        params![
            request.session_id,
            authorization.revision,
            through,
            revision,
            more,
            cursor.revision
        ],
    )?;
    if changed != 1 {
        return Err(anyhow!("follow-up cursor revision conflict"));
    }
    Ok(response)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    id: String,
    source_seq: i64,
    quote: String,
    summary: String,
    status: String,
}

pub(crate) fn list(
    conn: &Connection,
    session_id: &str,
    revision: i64,
    after: i64,
    limit: i64,
) -> Result<serde_json::Value> {
    // Historical ledger rows are never active work; live receipt and epoch required.
    let mut stmt=conn.prepare(
        "SELECT c.id,c.source_seq,c.quote,c.summary,c.status
         FROM assistant_follow_up_candidates c
         JOIN assistant_follow_up_commits r ON r.session_id=c.session_id AND r.commit_id=c.commit_id
           AND r.authorization_revision=c.authorization_revision AND r.authorization_after_seq=c.authorization_after_seq
         JOIN owner_inputs o ON o.seq=c.source_seq AND o.session_id=c.session_id
         WHERE c.session_id=?1 AND c.authorization_revision=?2 AND c.authorization_after_seq=?3
           AND c.source_seq>?3 AND c.source_seq<=r.through_seq AND c.status='candidate'
         ORDER BY c.source_seq,c.id LIMIT ?4"
    )?;
    let items = stmt
        .query_map(params![session_id, revision, after, limit], |r| {
            Ok(Candidate {
                id: r.get(0)?,
                source_seq: r.get(1)?,
                quote: r.get(2)?,
                summary: r.get(3)?,
                status: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(serde_json::json!({"items":items}))
}
#[cfg(test)]
#[path = "follow_up_candidates_tests.rs"]
mod tests;
