import type { AppSettings } from "@asterdesk/shared";
import { useTranslation } from "react-i18next";
import { SettingsMenuSelect } from "../../components/settings/SettingsMenuSelect";
import {
  resolveSessionAutoArchiveDays,
  SESSION_AUTO_ARCHIVE_DAYS,
} from "../../lib/session-auto-archive";

export function SessionAutoArchiveSelect({
  settings,
  saveSettings,
}: {
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <SettingsMenuSelect
      label={t("settings.sessionAutoArchive")}
      value={String(resolveSessionAutoArchiveDays(settings.sessionAutoArchiveDays) ?? "off")}
      options={[
        { id: "off", label: t("settings.sessionAutoArchiveOff") },
        ...SESSION_AUTO_ARCHIVE_DAYS.map((days) => ({
          id: String(days),
          label: t("settings.sessionAutoArchiveDays", { days }),
        })),
      ]}
      onChange={(id) => {
        const days = resolveSessionAutoArchiveDays(Number(id));
        if (id === "off" || days) {
          void saveSettings({ sessionAutoArchiveDays: days ?? null });
        }
      }}
    />
  );
}
