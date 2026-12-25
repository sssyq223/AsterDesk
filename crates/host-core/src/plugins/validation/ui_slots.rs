use std::collections::HashSet;

use anyhow::{bail, Result};
use serde_json::{Map, Value};

use super::{array_of, is_contrib_id};

fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        !text.trim().is_empty()
            && text.len() <= 128
            && !text.bytes().any(|byte| byte < 32 || byte == 127)
    })
}

fn label(value: &Value) -> bool {
    text(value)
        || value
            .as_object()
            .is_some_and(|labels| labels.len() == 2 && text(&value["en"]) && text(&value["zh-CN"]))
}

fn valid_slot(entry: &Value, commands: &HashSet<&str>) -> bool {
    let Some(fields) = entry.as_object() else {
        return false;
    };
    let allowed = [
        "id", "slot", "position", "title", "command", "items", "order", "tone",
    ];
    if fields.keys().any(|key| !allowed.contains(&key.as_str()))
        || !matches!(
            entry["slot"].as_str(),
            Some("userAction" | "assistantAction" | "composerControl")
        )
        || !matches!(entry["position"].as_str(), Some("left" | "right"))
        || !label(&entry["title"])
        || fields
            .get("order")
            .is_some_and(|order| !matches!(order.as_i64(), Some(-1000..=1000)))
    {
        return false;
    }
    let owned = |command: &Value| {
        command.as_str().is_some_and(|id| {
            !id.starts_with("builtin.") && !id.starts_with("extension:") && commands.contains(id)
        })
    };
    match (
        fields.get("command"),
        fields.get("items"),
        fields.get("tone"),
    ) {
        (None, None, None) => true,
        (Some(command), None, None) => owned(command),
        (None, None, Some(tone)) => matches!(
            tone.as_str(),
            Some("neutral" | "success" | "warning" | "error")
        ),
        (None, Some(items), None) => items.as_array().is_some_and(|items| {
            (1..=12).contains(&items.len())
                && items.iter().all(|item| {
                    item.as_object().is_some_and(|fields| fields.len() == 2)
                        && label(&item["title"])
                        && owned(&item["command"])
                })
        }),
        _ => false,
    }
}

pub(super) fn validate(map: &Map<String, Value>) -> Result<()> {
    let Some(value) = map.get("uiSlots") else {
        return Ok(());
    };
    let slots = array_of(value, "contributes.uiSlots")?;
    let mut commands = HashSet::new();
    if let Some(entries) = map.get("commands") {
        for command in array_of(entries, "contributes.commands")? {
            let Some(id) = command["id"].as_str().filter(|id| !id.trim().is_empty()) else {
                bail!("PLUGIN_INVALID: invalid command declaration for contributes.uiSlots");
            };
            commands.insert(id);
        }
    }
    let mut ids = HashSet::new();
    if slots.len() > 32
        || slots.iter().any(|slot| {
            let id = slot["id"].as_str().unwrap_or_default();
            !is_contrib_id(id) || !ids.insert(id) || !valid_slot(slot, &commands)
        })
    {
        bail!("PLUGIN_INVALID: invalid contributes.uiSlots");
    }
    Ok(())
}
