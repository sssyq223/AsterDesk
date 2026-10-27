import { useState } from "react";
import { useAppStore } from "../../stores/app-store";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@asterdesk/shared";
import { resolveThinkingDisplayMode } from "../../lib/turn-process";
import { SettingsRow } from "../../features/settings/primitives";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

export function ThinkingDisplayModeRow({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const showToast = useAppStore(state => state.showToast);
  const toggleThinking = async () => {
    if (busy) return;
    setBusy(true);
    try { await saveSettings({ showThinking: settings.showThinking !== true }); }
    catch (error) { showToast(String(error), { variant: "error" }); }
    finally { setBusy(false); }
  };
  return (
    <SettingsRow
      title={t("settings.thinkingDisplayMode")}
      description={t("settings.thinkingDisplayModeDesc")}
    >
      <label className="settings-thinking-visibility">
        <span>{t("settings.showThinking")}</span>
        <button type="button" role="switch" className={`settings-toggle${settings.showThinking === true ? " on" : ""}`}
          aria-label={t("settings.showThinking")} aria-checked={settings.showThinking === true}
          disabled={busy} aria-busy={busy || undefined} onClick={() => void toggleThinking()}>
          <span className="settings-toggle-thumb" />
        </button>
      </label>
      <SettingsMenuSelect
        label={t("settings.thinkingDisplayMode")}
        value={resolveThinkingDisplayMode(settings.thinkingDisplayMode)}
        options={[
          { id: "detailed", label: t("settings.thinkingDisplayDetailed") },
          { id: "compact", label: t("settings.thinkingDisplayCompact") },
        ]}
        onChange={(value) =>
          void saveSettings({ thinkingDisplayMode: resolveThinkingDisplayMode(value) })
        }
      />
    </SettingsRow>
  );
}
