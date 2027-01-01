import { DEFAULT_CONTEXT_STRATEGY, pluginStrategyKey, type AppSettings, type PluginSummary } from "@asterdesk/shared";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect, type MenuSelectOption } from "./SettingsMenuSelect";

/** Plugin labels are plain text; remove control/bidi characters and bound their display size. */
function displayLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

export function ContextStrategySelect({ settings, plugins, saveSettings }: {
  settings: AppSettings;
  plugins: PluginSummary[];
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [failed, setFailed] = useState(false);
  const value = settings.contextStrategy ?? DEFAULT_CONTEXT_STRATEGY;
  const options: MenuSelectOption[] = [{ id: DEFAULT_CONTEXT_STRATEGY, label: t("settings.contextStrategyDefault") }];
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.status !== "ready" || !plugin.permissions.includes("agent.extension")) continue;
    for (const strategy of plugin.contextStrategies ?? []) {
      const id = pluginStrategyKey(plugin.id, strategy.id);
      if (options.some(option => option.id === id)) continue;
      options.push({ id, label: `${displayLabel(strategy.name) || strategy.id} · ${displayLabel(plugin.name) || plugin.id}` });
    }
  }
  const unavailable = !options.some(option => option.id === value);
  if (unavailable) options.push({ id: value, label: t("settings.contextStrategyUnavailable"), disabled: true });

  const choose = async (contextStrategy: string) => {
    if (writing.current || contextStrategy === value || !options.some(option => option.id === contextStrategy && !option.disabled)) return;
    writing.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await saveSettings({ contextStrategy });
    } catch {
      // Do not expose plugin/provider error text, or optimistically replace the saved value.
      setFailed(true);
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="settings-context-strategy">
      <SettingsMenuSelect label={t("settings.contextStrategy")} value={value} options={options}
        busy={busy} onChange={id => void choose(id)} />
      {unavailable && <p className="settings-row-desc" role="status">{t("settings.contextStrategyUnavailableDesc")}</p>}
      {failed && <p className="settings-inline-error" role="alert">{t("settings.contextStrategySaveError")}</p>}
    </div>
  );
}
