//! Bounded first-paint metadata for a folded Task. Never copy the retained tail.
use serde_json::{json, Value};

fn identifier<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 1024)
}

fn anchor(value: &Value) -> Option<Value> {
    let mut mark = json!({
        "id": identifier(value, "id")?,
        "throughMessageId": identifier(value, "throughMessageId")?,
        "generation": value.get("generation")?.as_u64()?,
        "summarized": value.get("summarized")?.as_bool()?,
        "summaryTokens": value.get("summaryTokens")?.as_u64()?,
    });
    if let Some(phase @ ("running" | "failed" | "interrupted")) =
        value.get("phase").and_then(Value::as_str)
    {
        mark["phase"] = json!(phase);
        mark["attempt"] = json!(value.get("attempt").and_then(Value::as_u64).unwrap_or(1));
    }
    if value.get("fallback").and_then(Value::as_str) == Some("retained_tail") {
        mark["fallback"] = json!("retained_tail");
    }
    Some(mark)
}

// Legacy and still-running receipts may have only the durable checkpoint.
// Match contextCompactionMark's presentation anchor and UTF-16 estimate.
fn checkpoint_mark(checkpoint: &Value) -> Option<Value> {
    let details = checkpoint.get("details")?;
    let source = details
        .get("presentation")
        .filter(|p| identifier(p, "id").is_some() && identifier(p, "throughMessageId").is_some())
        .unwrap_or(checkpoint);
    let summary = checkpoint.get("summary")?.as_str()?;
    let mut mark = json!({
        "id": identifier(source,"id")?,
        "throughMessageId": identifier(source,"throughMessageId")?,
        "generation": details.get("generation")?.as_u64()?,
        "summarized": details.get("strategy").and_then(Value::as_str) != Some("fresh_window"),
        "summaryTokens": summary.encode_utf16().count().div_ceil(4),
    });
    if details.get("fallback").and_then(Value::as_str) == Some("retained_tail") {
        mark["fallback"] = json!("retained_tail");
    }
    Some(mark)
}

pub(super) fn compactions(details: &Value, budget: usize) -> Vec<Value> {
    let checkpoint = details
        .get("delegateContext")
        .filter(|c| c.get("version").and_then(Value::as_u64) == Some(1))
        .and_then(|c| c.get("checkpoint"));
    let saved = details.get("delegateCompactions").and_then(Value::as_array);
    let previous = saved.or_else(|| {
        checkpoint?
            .pointer("/details/previousDelegateMarks")?
            .as_array()
    });
    let latest = if saved.is_none() {
        checkpoint.and_then(checkpoint_mark)
    } else {
        None
    };
    let mut remaining = budget.saturating_sub(r#","delegateCompactions":[]"#.len());
    let mut marks = Vec::new();
    for mark in latest
        .into_iter()
        .chain(
            previous
                .into_iter()
                .flatten()
                .rev()
                .take(128)
                .filter_map(anchor),
        )
        .take(128)
    {
        let size = serde_json::to_vec(&mark).map_or(usize::MAX, |bytes| bytes.len() + 1);
        if size >= remaining {
            break;
        }
        remaining -= size;
        marks.push(mark);
    }
    marks.reverse();
    marks
}
