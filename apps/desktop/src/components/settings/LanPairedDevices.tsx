import { useTranslation } from "react-i18next";
import { Button } from "../ui";
import { SettingsCard } from "../../features/settings/primitives";
import { PairedDeviceDetails } from "./PairedDeviceDetails";
import { useLanPairedDevices } from "./useLanPairedDevices";

export function LanPairedDevices() {
  const { t } = useTranslation();
  const { devices, loading, error, removing, revoke } = useLanPairedDevices();
  return (
    <SettingsCard title={t("settings.devices.pairedDevices")}>
      <p className="settings-devices-hint">{t("settings.devices.deviceIdentityHelp")}</p>
      {error ? <p className="settings-devices-error" role="status">{t("settings.devices.deviceRefreshFailed", { error })}</p> : null}
      {devices.length === 0 ? (
        <p className="settings-devices-hint">{t(loading ? "settings.devices.loadingDevices" : "settings.devices.noDevices")}</p>
      ) : devices.map(device => (
        <div className="settings-device-row" key={device.deviceId}>
          <PairedDeviceDetails device={device} />
          <Button variant="ghost" type="button" disabled={removing !== null} onClick={() => void revoke(device.deviceId)}>
            {t(removing === device.deviceId ? "settings.devices.revoking" : "settings.devices.revoke")}
          </Button>
        </div>
      ))}
    </SettingsCard>
  );
}
