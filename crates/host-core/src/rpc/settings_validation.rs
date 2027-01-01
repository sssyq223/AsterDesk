use super::*;

pub(super) fn validate_settings_value(value: &Value) -> Result<(), JsonRpcError> {
    super::context_strategy::validate_setting(value)?;
    if value
        .get("assistantTimeAwareness")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "assistantTimeAwareness must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(name) = value.get("assistantName") {
        if !name.as_str().is_some_and(|text| {
            text.encode_utf16().count() <= 40 && !text.chars().any(char::is_control)
        }) {
            return Err(rpc_err(
                1002,
                "assistantName must be a single line of at most 40 UTF-16 units",
                "INVALID_PARAMS",
            ));
        }
    }
    if let Some(persona) = value.get("assistantPersona") {
        if !persona
            .as_str()
            .is_some_and(|text| text.encode_utf16().count() <= 8000)
        {
            return Err(rpc_err(
                1002,
                "assistantPersona must be a string of at most 8000 UTF-16 units",
                "INVALID_PARAMS",
            ));
        }
    }
    let Some(object) = value.as_object() else {
        return Ok(());
    };
    if object
        .get("allowSubagents")
        .is_some_and(|value| !value.is_boolean())
    {
        return Err(rpc_err(
            1002,
            "allowSubagents must be a boolean",
            "INVALID_PARAMS",
        ));
    }
    if let Some(template_value) = object.get("promptEnhancementUserTemplate") {
        if let Some(message) =
            prompt_enhancement_template_error("promptEnhancementUserTemplate", template_value)
        {
            return Err(rpc_err(1002, message, "INVALID_PARAMS"));
        }
    }
    if let Some(threshold_value) = object.get("largePasteThreshold") {
        let Some(threshold) = threshold_value.as_i64() else {
            return Err(rpc_err(
                1002,
                "largePasteThreshold must be an integer",
                "INVALID_PARAMS",
            ));
        };
        if !(MIN_LARGE_PASTE_THRESHOLD..=MAX_LARGE_PASTE_THRESHOLD).contains(&threshold) {
            return Err(rpc_err(
                1002,
                format!(
                    "largePasteThreshold must be between {MIN_LARGE_PASTE_THRESHOLD} and {MAX_LARGE_PASTE_THRESHOLD}"
                ),
                "INVALID_PARAMS",
            ));
        }
    }
    if let Err(message) = crate::network_proxy::validate_network_proxy(value) {
        return Err(rpc_err(1002, message, "INVALID_PARAMS"));
    }
    let Some(shell_value) = object.get("defaultCommandShell") else {
        return Ok(());
    };
    let Some(shell_id) = shell_value.as_str() else {
        return Err(rpc_err(
            1002,
            "defaultCommandShell must be a supported command shell ID",
            "COMMAND_SHELL_INVALID",
        ));
    };
    if !tools::shell::is_known_shell_id(shell_id) {
        return Err(rpc_err(
            1002,
            format!("unknown command shell ID '{shell_id}'"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    let catalog = tools::shell::catalog(None);
    if !catalog
        .choices
        .iter()
        .any(|choice| choice.id == shell_id && choice.available)
    {
        return Err(rpc_err(
            1002,
            format!("command shell ID '{shell_id}' is unavailable on this platform"),
            "COMMAND_SHELL_INVALID",
        ));
    }
    Ok(())
}
