use super::*;

impl PluginSummary {
    pub(crate) fn eligible_context_strategies(&self) -> Vec<Value> {
        if !self.enabled
            || !self.permissions.iter().any(|p| p == "agent.extension")
            || !self.capabilities.iter().any(|c| c == "agentExtension")
        {
            return Vec::new();
        }
        let Some(path) = self.path.as_deref() else {
            return Vec::new();
        };
        let Ok(manifest) = PluginManager::checked_manifest(Path::new(path)) else {
            return Vec::new();
        };
        if manifest.id != self.id {
            return Vec::new();
        }
        manifest
            .contributes
            .as_ref()
            .and_then(|c| c["contextStrategies"].as_array())
            .cloned()
            .unwrap_or_default()
    }
}
