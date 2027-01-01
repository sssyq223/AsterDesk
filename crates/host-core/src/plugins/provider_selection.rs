//! User-owned model selection within a discovery-only plugin declaration.
use super::*;
use crate::db::{now_ms, Database};
use crate::providers::{self, ProviderPublic, ProviderUpdateInput};
use crate::secrets::SecretStore;
use rusqlite::params;

// Host-written provenance, not a renderer permission or a manifest field.
const SELECTION_KEY: &str = "pluginModelSelection";

pub(crate) fn selection_config(
    raw: &str,
    models: &[providers::ModelBinding],
    selected: bool,
) -> Result<String> {
    let mut config: Value =
        serde_json::from_str(&providers::config_with_model_bindings(raw, models)?)?;
    if selected {
        config[SELECTION_KEY] = json!(true);
    } else if let Some(object) = config.as_object_mut() {
        object.remove(SELECTION_KEY);
    }
    // Legacy fallback must not resurrect bindings after clearing a selection.
    if let Some(object) = config.as_object_mut() {
        object.remove("modelId");
    }
    Ok(config.to_string())
}

pub(crate) fn selected_models(raw: &str) -> Option<Vec<providers::ModelBinding>> {
    let config: Value = serde_json::from_str(raw).ok()?;
    config
        .get(SELECTION_KEY)?
        .as_bool()?
        .then(|| providers::config_model_bindings(raw, None))
}

pub(crate) fn plugin_models_editable(plugins: &PluginManager, provider: &ProviderPublic) -> bool {
    let Some(owner) = provider.owner_plugin_id.as_deref() else {
        return false;
    };
    if !provider.enabled {
        return false;
    }
    if !plugins.list().iter().any(|plugin| {
        plugin.id == owner
            && plugin.enabled
            && plugin
                .permissions
                .iter()
                .any(|permission| permission == "provider.register")
    }) {
        return false;
    }
    let manifest = match plugins.manifest_for(owner) {
        Ok(Some(manifest)) => manifest,
        Ok(None) => return false,
        Err(error) => {
            tracing::warn!(plugin = owner, %error, "plugin provider selection declaration unavailable");
            return false;
        }
    };
    super::declared_providers(&manifest).iter().any(|declared| {
        super::plugin_provider_row_id(owner, &declared.id) == provider.id
            && declared.models.is_empty()
            && declared.auth_kind == "api_key"
            && declared.base_url.is_some()
            && declared.base_url == provider.base_url
            && declared.api_style == provider.api_style.as_deref().unwrap_or("chat_completions")
            && provider.auth_kind == "api_key"
    })
}

pub(crate) fn annotate_provider(plugins: &PluginManager, provider: &mut ProviderPublic) {
    provider.plugin_models_editable = plugin_models_editable(plugins, provider);
}

/// Preserve the ordinary user-provider update path; plugin updates are a
/// separate, fail-closed operation with no caller-supplied authorization flag.
pub(crate) fn update_provider_selection(
    db: &Database,
    secrets: &SecretStore,
    plugins: &PluginManager,
    params: Value,
) -> Result<Option<ProviderPublic>> {
    let input: ProviderUpdateInput = serde_json::from_value(params.clone())?;
    let Some(mut current) = providers::get_provider(db, secrets, &input.id)? else {
        return Ok(None);
    };
    if current.owner_plugin_id.is_none() {
        return providers::update_provider(db, secrets, input);
    }
    let allowed_fields = params.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| matches!(key.as_str(), "id" | "models" | "defaultModelId"))
    });
    if !allowed_fields || !plugin_models_editable(plugins, &current) {
        bail!(
            "PROVIDER_OWNED_BY_PLUGIN: provider {} permits only discovery model selection",
            input.id
        );
    }
    if let Some(models) = input.models.as_deref() {
        providers::validate_model_aliases(models)?;
    }
    let mut models = input
        .models
        .as_deref()
        .map(providers::normalize_model_bindings)
        .unwrap_or_else(|| current.models.clone());
    if let Some(default) = input
        .default_model_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        let Some(index) = models.iter().position(|model| model.id == default) else {
            bail!("defaultModelId must reference a selected model");
        };
        let model = models.remove(index);
        models.insert(0, model);
    }
    let raw: String = db.conn().query_row(
        "SELECT config_json FROM providers WHERE id = ?1",
        params![input.id],
        |row| row.get(0),
    )?;
    let config = selection_config(&raw, &models, true)?;
    db.conn().execute(
        "UPDATE providers SET config_json = ?1, default_model_id = ?2, updated_at = ?3
         WHERE id = ?4 AND owner_plugin_id = ?5",
        params![
            config,
            models.first().map(|m| m.id.as_str()),
            now_ms(),
            input.id,
            current.owner_plugin_id
        ],
    )?;
    current = providers::get_provider(db, secrets, &input.id)?
        .ok_or_else(|| anyhow!("provider missing after selection"))?;
    annotate_provider(plugins, &mut current);
    Ok(Some(current))
}
