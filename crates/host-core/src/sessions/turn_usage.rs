use super::{record_is_nested, MessageRecord};
use anyhow::Result;
use rusqlite::{params, Connection};

/// Called only on first indexing or the streaming-to-terminal transition,
/// in the same transaction. Explicit endTurn totals replace this checkpoint.
pub(super) fn checkpoint(
    conn: &Connection,
    session: &str,
    turn: Option<&str>,
    record: &MessageRecord,
) -> Result<()> {
    let (Some(turn), Some(meta)) = (turn, record.meta.as_ref()) else {
        return Ok(());
    };
    if record.role != "assistant" || record_is_nested(record) || meta["status"] == "streaming" {
        return Ok(());
    }
    let Some(usage) = meta.get("usage") else {
        return Ok(());
    };
    let tokens = |key: &str| usage[key].as_i64().unwrap_or_default().max(0);
    conn.prepare_cached(
        "UPDATE turns SET input_tokens=input_tokens+?3, output_tokens=output_tokens+?4,
         usage_json=json_object(
           'inputTokens',input_tokens+?3, 'outputTokens',output_tokens+?4,
           'cacheReadTokens',COALESCE(json_extract(usage_json,'$.cacheReadTokens'),0)+?5,
           'cacheWriteTokens',COALESCE(json_extract(usage_json,'$.cacheWriteTokens'),0)+?6,
           'reasoningTokens',COALESCE(json_extract(usage_json,'$.reasoningTokens'),0)+?7,
           'totalTokens',COALESCE(json_extract(usage_json,'$.totalTokens'),0)+?8)
         WHERE id=?1 AND session_id=?2 AND status='running'",
    )?
    .execute(params![
        turn,
        session,
        tokens("inputTokens"),
        tokens("outputTokens"),
        tokens("cacheReadTokens"),
        tokens("cacheWriteTokens"),
        tokens("reasoningTokens"),
        tokens("totalTokens")
    ])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::*;

    #[test]
    fn usage_survives_interruption_and_explicit_settlement_replaces_partial_costs() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage.sqlite");
        let db = Database::open(&path).unwrap();
        let session = create_session(&db, None, None, None, None, None).unwrap();
        let stats = |db: &Database| {
            get_token_usage_history(db, None, None, "day").unwrap()["totals"].clone()
        };
        for status in ["completed", "error", "running"] {
            let turn = begin_turn(&db, &session.id, None, None).unwrap();
            for i in 0..2 {
                let row: UiMessage = serde_json::from_value(json!({
                    "id":format!("{status}-{i}"), "role":"assistant", "content":"",
                    "status":"complete", "createdAt":ms_to_ts(now_ms()),
                    "usage":{"inputTokens":10,"outputTokens":4,"reasoningTokens":3,
                             "cacheReadTokens":2,"cacheWriteTokens":1,"totalTokens":17}
                }))
                .unwrap();
                for _ in 0..2 {
                    append_message(&db, &session.id, &row, Some(&turn)).unwrap();
                }
            }
            if status == "running" {
                break;
            }
            let rollup = json!({"inputTokens":40,"outputTokens":10,"totalTokens":50});
            end_turn_settling(
                &db,
                &turn,
                status,
                None,
                (status == "completed").then_some(&rollup),
                false,
                false,
            )
            .unwrap();
        }
        assert_eq!(stats(&db)["totalTokens"], 84);
        drop(db);
        let reopened = Database::open(&path).unwrap();
        let totals = stats(&reopened);
        assert_eq!(totals["totalTokens"], 118);
        assert_eq!(totals["reasoningTokens"], 12);
        assert_eq!(totals["turnCount"], 3);
    }
}
