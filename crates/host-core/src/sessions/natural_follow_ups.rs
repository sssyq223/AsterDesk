//! Historical follow-up evidence validation; legacy extraction and delivery are retired.
use super::*;
use crate::db::natural_follow_ups::{self as store, Item};

#[cfg(test)]
#[path = "natural_follow_ups_tests.rs"]
mod tests;

pub(crate) fn valid_evidence(db: &Database, session: &str, item: &Item) -> Result<bool> {
    let rows = store::evidence(db.conn(), item)?;
    if rows.len() > 32 {
        return Ok(false);
    }
    let seqs = rows.iter().map(|r| r.0).collect();
    let texts = owner_inputs::validated_plain_texts(db, session, &seqs)?;
    let mut valid = true;
    for (seq, quote, created, zone) in rows {
        let same:bool=db.conn().query_row("SELECT EXISTS(SELECT 1 FROM owner_inputs WHERE seq=?1 AND session_id=?2 AND created_at=?3 AND (?4 IS NULL OR received_time_zone IS ?4))",params![seq,session,created,zone],|r|r.get(0))?;
        valid &= same
            && texts
                .get(&seq)
                .is_some_and(|t| t.len() == 1 && t[0] == quote);
    }
    if !valid {
        db.conn().execute("UPDATE assistant_follow_up_authorizations SET enabled=0,revision=revision+1 WHERE session_id=?1 AND enabled=1",[session])?;
        db.conn().execute("UPDATE assistant_natural_follow_ups SET status='cancelled',revision=revision+1 WHERE id=?1 AND status='waiting'",[&item.id])?;
    }
    Ok(valid)
}
