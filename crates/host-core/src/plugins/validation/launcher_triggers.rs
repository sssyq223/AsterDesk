use std::collections::HashSet;

use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};

use super::{array_of, is_contrib_id, require_permission, PluginManifest};

pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    let Some(value) = map.get("launcherTriggers") else {
        return Ok(());
    };
    let entries = array_of(value, "contributes.launcherTriggers")?;
    if entries.len() > 8 {
        bail!("PLUGIN_INVALID: contributes.launcherTriggers allows at most 8 entries");
    }
    if !entries.is_empty() {
        require_permission(manifest, "ui.panel", "launcher triggers")?;
    }
    let mut ids = HashSet::new();
    for entry in entries {
        let fields = entry.as_object().ok_or_else(|| {
            anyhow!("PLUGIN_INVALID: contributes.launcherTriggers entry must be an object")
        })?;
        let id = entry["id"]
            .as_str()
            .filter(|id| is_contrib_id(id))
            .ok_or_else(|| anyhow!("PLUGIN_INVALID: launcher trigger id is missing or invalid"))?;
        if !ids.insert(id) {
            bail!("PLUGIN_INVALID: duplicate launcher trigger id {id}");
        }
        if !entry["pattern"].as_str().is_some_and(safe_pattern) {
            bail!("PLUGIN_INVALID: launcher trigger {id} pattern is unsafe or invalid");
        }
        if let Some(flags) = fields.get("flags") {
            let mut seen = HashSet::new();
            if !flags.as_str().is_some_and(|flags| {
                flags
                    .chars()
                    .all(|ch| "ismu".contains(ch) && seen.insert(ch))
            }) {
                bail!("PLUGIN_INVALID: launcher trigger {id} flags is invalid");
            }
        }
        if let Some(title) = fields.get("title") {
            if !label(title) && !(label(&title["en"]) && label(&title["zh-CN"])) {
                bail!("PLUGIN_INVALID: launcher trigger {id} has an invalid title");
            }
        }
    }
    Ok(())
}

fn label(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 120)
}

fn quantifier(rest: &str) -> bool {
    if rest.starts_with(['*', '+', '?']) {
        return true;
    }
    let Some((range, _)) = rest.strip_prefix('{').and_then(|s| s.split_once('}')) else {
        return false;
    };
    let (min, max) = range.split_once(',').unwrap_or((range, ""));
    !min.is_empty() && min.bytes().chain(max.bytes()).all(|b| b.is_ascii_digit())
}

// JavaScript, not Rust regex, owns compilation. Reject ambiguous repeated groups
// here and again at the matching boundary, including through wrapper groups.
fn safe_pattern(pattern: &str) -> bool {
    if pattern.trim().is_empty() || pattern.chars().count() > 200 {
        return false;
    }
    let mut groups = Vec::new();
    let mut ambiguous = false;
    let mut in_class = false;
    let mut chars = pattern.char_indices().peekable();
    while let Some((index, ch)) = chars.next() {
        match ch {
            '\\' => {
                if chars.next().is_none() {
                    return false;
                }
            }
            ']' if in_class => in_class = false,
            _ if in_class => continue,
            '[' => in_class = true,
            ']' => return false,
            '(' => {
                groups.push(ambiguous);
                ambiguous = false;
                // The question mark in a group modifier is not a quantifier.
                chars.next_if(|(_, ch)| *ch == '?');
            }
            ')' => {
                let Some(parent) = groups.pop() else {
                    return false;
                };
                if ambiguous && quantifier(&pattern[index + 1..]) {
                    return false;
                }
                ambiguous |= parent;
            }
            '|' | '*' | '+' | '?' => ambiguous = true,
            '{' if quantifier(&pattern[index..]) => ambiguous = true,
            _ => {}
        }
    }
    !in_class && groups.is_empty()
}
