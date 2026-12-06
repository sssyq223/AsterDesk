import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, NotificationSound } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { Button } from "../ui";
import { SettingsMenuSelect } from "./SettingsMenuSelect";

export function NotificationSoundSection({ settings, saveSettings }: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const sound = settings.notificationSound ?? { mode: "system" };
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(false);
  const mounted = useRef(true);
  const pending = useRef(false);
  const previewing = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (previewing.current) void api.stopNotificationSound().catch(() => { /* The host may already be shutting down. */ });
    };
  }, []);

  async function choose(mode: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const next: NotificationSound | null = mode === "custom"
        ? await api.chooseNotificationSound()
        : mode === "system" || mode === "off" ? { mode } : null;
      if (next && mounted.current) await saveSettings({ notificationSound: next });
    } catch {
      if (mounted.current) setError(true);
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function preview() {
    if (pending.current || sound.mode !== "custom") return;
    pending.current = true;
    previewing.current = true;
    setPlaying(true);
    setError(false);
    try { await api.previewNotificationSound(sound); }
    catch { if (mounted.current) setError(true); }
    finally {
      pending.current = false;
      previewing.current = false;
      if (mounted.current) setPlaying(false);
    }
  }

  return <section className="settings-card-block" data-settings-anchor="notificationSound">
    <h3 className="settings-card-heading">{t("settings.notificationSound")}</h3>
    <div className="settings-panel">
      <div className="settings-row">
        <div className="settings-row-copy">
          <div className="settings-row-title">{t("settings.notificationSound")}</div>
          <div className="settings-row-desc">{t("settings.notificationSoundDesc")}</div>
        </div>
        <div className="settings-row-control">
          <SettingsMenuSelect value={sound.mode} label={t("settings.notificationSound")} disabled={busy || playing}
            options={["system", "custom", "off"].map(mode => ({ id: mode, label: t(`settings.notificationSound_${mode}`) }))}
            onChange={mode => { void choose(mode); }} />
        </div>
      </div>
      {sound.mode === "custom" && <div className="settings-row">
        <div className="settings-row-copy">
          <div className="settings-row-title truncate" title={sound.name}>{sound.name}</div>
          <div className="settings-row-desc">{t("settings.notificationSoundFormats")}</div>
        </div>
        <div className="settings-row-control">
          <Button variant="secondary" size="sm" disabled={busy || playing} onClick={() => { void choose("custom"); }}>{t("settings.notificationSoundChoose")}</Button>
          <Button variant="secondary" size="sm" disabled={busy || playing} onClick={() => { void preview(); }}>{t(playing ? "settings.notificationSoundPlaying" : "settings.notificationSoundPreview")}</Button>
        </div>
      </div>}
      {error && <div className="settings-row" role="alert">{t("settings.notificationSoundError")}</div>}
    </div>
  </section>;
}
