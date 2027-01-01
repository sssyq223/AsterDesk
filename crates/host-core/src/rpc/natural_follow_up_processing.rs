//! Ordered, bounded reconciliation under one writer lock; ordinary chat is not an answer.
use super::*;
use crate::db::follow_up_candidates as candidates;

pub(super) fn process(db: &Database, session: &str, expected: &auth::Authorization) -> Result<()> {
    let tx = Transaction::new_unchecked(db.conn(), TransactionBehavior::Immediate)?;
    let a = auth::get(&tx, session)?;
    if !a.enabled || a.revision != expected.revision {
        return Ok(());
    }
    let cursor = cursors::get(&tx, session, a.revision)?;
    let now = crate::db::now_ms();
    if cursor.next_run_at.is_none_or(|d| d > now)
        || cursor.pending_until_seq <= cursor.last_processed_seq
    {
        return Ok(());
    }
    // 32 receipts bounds both the candidate contract and one tick's work.
    let page = sessions::owner_inputs::list_through(
        db,
        session,
        cursor.last_processed_seq,
        cursor.pending_until_seq,
        32,
    )?;
    let inputs = page["inputs"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Invalid input page"))?;
    let seqs = inputs.iter().filter_map(|v| v["seq"].as_i64()).collect();
    let texts = sessions::owner_inputs::validated_plain_texts(db, session, &seqs)?;
    for item in store::items(&tx, session, a.revision)?
        .into_iter()
        .filter(|i| i.status == "waiting")
    {
        if !sessions::natural_follow_ups::valid_evidence(db, session, &item)? {
            tx.commit()?;
            return Ok(());
        }
    }
    // Retirement during validation must commit, but must not consume or promote the stale batch.
    let live = auth::get(&tx, session)?;
    if !live.enabled
        || live.revision != a.revision
        || cursors::get(&tx, session, a.revision)? != cursor
    {
        tx.commit()?;
        return Ok(());
    }
    let through = page["nextAfterSeq"]
        .as_i64()
        .ok_or_else(|| anyhow::anyhow!("Invalid input boundary"))?;
    if through <= cursor.last_processed_seq {
        tx.commit()?;
        return Ok(());
    }
    let mut plans = Vec::new();
    for input in inputs {
        let seq = input["seq"]
            .as_i64()
            .ok_or_else(|| anyhow::anyhow!("Invalid input sequence"))?;
        let Some(text) = texts.get(&seq).filter(|t| t.len() == 1).map(|t| &t[0]) else {
            continue;
        };
        let Some((summary, days)) = parse_plan(text) else {
            continue;
        };
        let (created, zone): (i64, Option<String>) = tx.query_row(
            "SELECT created_at,received_time_zone FROM owner_inputs WHERE seq=?1 AND session_id=?2",
            params![seq, session],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if let Some(schedule) = schedule::resolve(created, days, zone.as_deref()) {
            plans.push((seq, text.clone(), summary.to_owned(), created, schedule));
        }
    }
    let request = candidates::CommitArgs {
        session_id: session.into(),
        authorization_revision: a.revision,
        cursor_revision: cursor.revision,
        commit_id: format!("natural:{}:{}:{through}", a.revision, cursor.revision),
        candidates: plans
            .iter()
            .map(|(seq, quote, summary, _, _)| candidates::Proposal {
                source_seq: *seq,
                quote: quote.clone(),
                summary: summary.clone(),
            })
            .collect(),
    };
    let result = candidates::persist(
        &tx,
        &request,
        &cursor,
        &a,
        through,
        through < cursor.pending_until_seq,
        &serde_json::to_string(&request)?,
    )?;
    for input in inputs {
        let seq = input["seq"]
            .as_i64()
            .ok_or_else(|| anyhow::anyhow!("Invalid input sequence"))?;
        let Some(text) = texts.get(&seq).filter(|t| t.len() == 1).map(|t| &t[0]) else {
            continue;
        };
        if let Some((index, (_, quote, summary, created, s))) =
            plans.iter().enumerate().find(|(_, p)| p.0 == seq)
        {
            let id = result["candidateIds"][index]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing candidate identity"))?;
            tx.execute("UPDATE assistant_natural_follow_ups SET status='superseded',revision=revision+1 WHERE session_id=?1 AND status='waiting'",[session])?;
            tx.execute("INSERT INTO assistant_natural_follow_ups(id,session_id,authorization_revision,source_seq,quote,summary,status,created_at,due_at,expires_at,message_id,target_date,time_zone) VALUES(?1,?2,?3,?4,?5,?6,'waiting',?7,?8,?9,?10,?11,?12)",params![id,session,a.revision,seq,quote,summary,created,s.due_at,s.expires_at,format!("assistant-natural-followup:{id}"),s.target_date,s.time_zone])?;
            remember(&tx, id, session, seq, text)?;
        } else {
            let correction = match text.as_str() {
                "改到明天。" => Some(("reschedule", 1)),
                "改到后天。" => Some(("reschedule", 2)),
                "取消了。" | "不做了。" => Some(("cancelled", 0)),
                "已经完成。" | "已经完成了。" | "我已经完成了。" | "已经做完了。" => {
                    Some(("completed", 0))
                }
                _ => None,
            };
            let Some((status, days)) = correction else {
                continue;
            };
            let mut waiting: Vec<_> = store::items(&tx, session, a.revision)?
                .into_iter()
                .filter(|i| i.status == "waiting" && i.source_seq < seq)
                .collect();
            if waiting.len() != 1 {
                continue;
            }
            let item = waiting.remove(0);
            let (created,zone):(i64,Option<String>)=tx.query_row("SELECT created_at,received_time_zone FROM owner_inputs WHERE seq=?1 AND session_id=?2",params![seq,session],|r|Ok((r.get(0)?,r.get(1)?)))?;
            if created >= item.window_ends_at {
                tx.execute("UPDATE assistant_natural_follow_ups SET status='expired',revision=revision+1 WHERE id=?1 AND status='waiting'",[&item.id])?;
                continue;
            }
            if status == "reschedule" {
                let Some(s) = schedule::resolve(created, days, zone.as_deref())
                    .filter(|s| Some(s.time_zone.as_str()) == item.time_zone.as_deref())
                else {
                    continue;
                };
                if store::evidence(&tx, &item)?.len() >= 31 {
                    // Fail closed rather than grow an unbounded correction history.
                    tx.execute("UPDATE assistant_natural_follow_ups SET status='cancelled',revision=revision+1 WHERE id=?1",[&item.id])?;
                } else {
                    tx.execute("UPDATE assistant_natural_follow_ups SET target_date=?2,time_zone=?3,due_at=?4,expires_at=?5,revision=revision+1 WHERE id=?1",params![item.id,s.target_date,s.time_zone,s.due_at,s.expires_at])?;
                }
            } else {
                tx.execute("UPDATE assistant_natural_follow_ups SET status=?2,revision=revision+1 WHERE id=?1",params![item.id,status])?;
            }
            remember(&tx, &item.id, session, seq, text)?;
        }
    }
    tx.commit()?;
    Ok(())
}
fn remember(tx: &Transaction<'_>, item: &str, session: &str, seq: i64, quote: &str) -> Result<()> {
    tx.execute("INSERT INTO assistant_natural_follow_up_evidence(item_id,source_seq,quote,created_at,time_zone) SELECT ?1,seq,?2,created_at,received_time_zone FROM owner_inputs WHERE seq=?3 AND session_id=?4",params![item,quote,seq,session])?;
    Ok(())
}
