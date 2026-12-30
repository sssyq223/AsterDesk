use anyhow::{bail, Result};
use serde_json::{Map, Value};

pub(super) fn validate_catalog(id: &str, provider: &Map<String, Value>) -> Result<()> {
    for (key, limit) in [("category", 128), ("description", 280)] {
        let Some(value) = provider.get(key) else {
            continue;
        };
        // Match the SDK's UTF-16 string length for both plain and localized text.
        let valid = |text: &str| !text.trim().is_empty() && text.encode_utf16().count() <= limit;
        if !value.as_str().is_some_and(valid)
            && !["en", "zh-CN"].iter().all(|locale| {
                value
                    .get(*locale)
                    .and_then(Value::as_str)
                    .is_some_and(valid)
            })
        {
            bail!("PLUGIN_INVALID: provider {id} {key} must be a string or localized strings of at most {limit} characters");
        }
    }
    Ok(())
}

pub(super) fn validate_model(id: &str, model_id: &str, model: &Map<String, Value>) -> Result<()> {
    if let Some(levels) = model.get("thinkingLevels") {
        if !levels
            .as_array()
            .is_some_and(|items| items.iter().all(Value::is_string))
        {
            bail!("PLUGIN_INVALID: provider {id} model {model_id} thinkingLevels must be an array of strings");
        }
    }
    if model
        .get("defaultThinkingLevel")
        .is_some_and(|level| !level.is_string())
    {
        bail!(
            "PLUGIN_INVALID: provider {id} model {model_id} defaultThinkingLevel must be a string"
        );
    }
    for key in ["supportsReasoningEffort", "allowEmptyThinkingSignature"] {
        if model.get(key).is_some_and(|flag| !flag.is_boolean()) {
            bail!("PLUGIN_INVALID: provider {id} model {model_id} {key} must be a boolean");
        }
    }
    Ok(())
}
