use std::collections::HashSet;

use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};

use super::ui_label::label;
use super::{array_of, is_contrib_id, require_permission, PluginManifest};

pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    let Some(value) = map.get("composerTransforms") else {
        return Ok(());
    };
    let entries = array_of(value, "contributes.composerTransforms")?;
    if entries.len() > 32 {
        bail!("PLUGIN_INVALID: at most 32 composer transforms per plugin");
    }
    if !entries.is_empty() {
        require_permission(manifest, "composer.transform", "composer transforms")?;
    }
    let mut seen = HashSet::new();
    for entry in entries {
        let fields = entry.as_object().ok_or_else(|| {
            anyhow!("PLUGIN_INVALID: contributes.composerTransforms entry must be an object")
        })?;
        if fields
            .keys()
            .any(|key| !matches!(key.as_str(), "id" | "title" | "undoTitle"))
        {
            bail!("PLUGIN_INVALID: unknown composer transform field");
        }
        let id = entry["id"]
            .as_str()
            .filter(|id| is_contrib_id(id))
            .ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: composer transform id is missing or invalid")
            })?;
        if !seen.insert(id) {
            bail!("PLUGIN_INVALID: duplicate composer transform id {id}");
        }
        if !label(&entry["title"]) {
            bail!("PLUGIN_INVALID: composer transform {id} requires a valid title");
        }
        if fields.get("undoTitle").is_some_and(|v| !label(v)) {
            bail!("PLUGIN_INVALID: composer transform {id} has an invalid undoTitle");
        }
    }
    Ok(())
}
