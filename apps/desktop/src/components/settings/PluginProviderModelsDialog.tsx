import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { normalizeApiStyle, type ModelBinding, type ProviderPublic } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { Button, portalOverlay } from "../ui";
import { ModelSelectionPanes, useModelSelection } from "./ModelSelectionPanes";
import { useProviderModels } from "./useProviderModels";

type PluginProviderModelsDialogProps = {
  provider: ProviderPublic;
  onClose: () => void;
  onSaved: () => Promise<void>;
};

/** Edit only the Host-authorized model selection, never plugin-owned configuration. */
export function PluginProviderModelsDialog({ provider, onClose, onSaved }: PluginProviderModelsDialogProps) {
  const { t } = useTranslation();
  const editable = provider.enabled && Boolean(provider.ownerPluginId) && provider.pluginModelsEditable === true;
  const apiStyle = normalizeApiStyle(provider.apiStyle);
  const [models, setModels] = useState<ModelBinding[]>(provider.models ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const discovery = useProviderModels(editable, {
    baseUrl: provider.baseUrl ?? "",
    apiKey: "",
    apiStyle,
    headers: provider.headers,
  }, provider);
  const selection = useModelSelection(discovery, models, setModels);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !inFlight.current) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const save = async () => {
    if (!editable || inFlight.current || selection.bindingsToPersist.length === 0) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const persisted = selection.bindingsToPersist;
      await api.updateProvider({ id: provider.id, models: persisted, defaultModelId: persisted[0].id });
      if (mounted.current) await onSaved();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  if (!editable) return null;
  return portalOverlay(
    <div className="overlay provider-setup-overlay" role="presentation" onClick={() => {
      if (!inFlight.current) onClose();
    }}>
      <div
        className="dialog provider-setup-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-provider-models-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="provider-setup-head">
          <h3 id="plugin-provider-models-title" className="provider-setup-title">
            {t("settings.pluginProviderModelsTitle", { name: provider.name })}
          </h3>
          <div className="provider-setup-head-actions">
            <Button variant="ghost" size="sm" disabled={saving} onClick={onClose}>
              {t("settings.cancel")}
            </Button>
            <Button variant="primary" size="sm" disabled={saving || models.length === 0} onClick={() => void save()}>
              {t(saving ? "settings.saving" : "settings.save")}
            </Button>
          </div>
        </div>
        <div className="provider-setup-body">
          <p className="settings-hint">{t("settings.pluginProviderModelsHint")}</p>
          {error ? <div className="provider-setup-error" role="alert">{error}</div> : null}
          <ModelSelectionPanes
            discovery={discovery}
            selection={selection}
            listTitle={t("settings.serviceModels")}
            busy={saving}
            onReload={discovery.reload}
            apiStyle={apiStyle}
          />
        </div>
      </div>
    </div>,
  );
}
