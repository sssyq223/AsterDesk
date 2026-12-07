import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { LanRemoteDeviceSummary } from "@asterdesk/shared";

export function PairedDeviceDetails({ device, children }: { device: LanRemoteDeviceSummary; children: ReactNode }) {
  const { t, i18n } = useTranslation();
  const formatter = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
    dateStyle: "medium", timeStyle: "short",
  }), [i18n.resolvedLanguage, i18n.language]);
  const timestamp = (value: string | undefined, empty: string) => {
    if (!value || !Number.isFinite(Date.parse(value))) return empty;
    return <time dateTime={value}>{formatter.format(new Date(value))}</time>;
  };
  const expiry = device.expiresAt && Number.isFinite(Date.parse(device.expiresAt))
    ? formatter.format(new Date(device.expiresAt)) : t(device.expiresAt ? "settings.devices.unknownTime" : "settings.devices.never");
  return (
    <>
      <div className="settings-device-details">
        <strong>{device.label}</strong>
        <span>{device.roles.join(", ")} · {t("settings.devices.expires", { expiry })}</span>
      </div>
      <div className="settings-device-actions">
        {children}
        <span className="settings-device-paired-at">
          {t("settings.devices.pairedAt")}
          <span>{timestamp(device.createdAt, t("settings.devices.unknownTime"))}</span>
        </span>
      </div>
    </>
  );
}
