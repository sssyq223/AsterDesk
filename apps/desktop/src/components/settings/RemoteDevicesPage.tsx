import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { useTranslation } from "react-i18next";
import type { LanRemoteDeviceSummary, LanRemoteStatus, RacpRole } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Badge, Button, cx } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";

type Duration = "10m" | "30m" | "1h" | "1d" | "7d" | "30d" | "never";
type Access = "owner" | "controller" | "viewer";

const DURATION_MS: Record<Exclude<Duration, "never">, number> = {
  "10m": 10 * 60 * 1000,
  "30m": 30 * 60 * 1000,
  "1h": 60 * 60 * 1000,
  "1d": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

function durationMs(value: Duration): number | null {
  return value === "never" ? null : DURATION_MS[value];
}

function clientPairingUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set("pair", url.searchParams.get("pair") ?? "");
  return url.toString();
}
function expiryText(value: string | undefined, t: (key: string) => string): string {
  return value ? new Date(value).toLocaleString() : t("settings.devices.never");
}

export function RemoteDevicesPage() {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [status, setStatus] = useState<LanRemoteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("owner");
  const [pairingLifetime, setPairingLifetime] = useState<Duration>("never");
  const [deviceLifetime, setDeviceLifetime] = useState<Duration>("never");
  const [pairing, setPairing] = useState<{ token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[]; qr?: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async () => {
    try {
      const nextStatus = await api.lanRemoteStatus();
      setStatus(nextStatus);
      if (nextStatus.pairing) {
        const qr = await QRCode.toDataURL(clientPairingUrl(nextStatus.pairing.url), { width: 260, margin: 2, errorCorrectionLevel: "M" });
        setPairing({ ...nextStatus.pairing, qr });
        const currentRoles = (nextStatus.pairing as typeof nextStatus.pairing & { roles?: RacpRole[] }).roles ?? [];
        setAccess(currentRoles.includes("owner") ? "owner" : currentRoles.includes("controller") ? "controller" : "viewer");
      }
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const roles = useMemo<RacpRole[]>(
    () => (access === "owner" ? ["owner"] : access === "controller" ? ["controller"] : ["viewer"]),
    [access],
  );

  const issue = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.lanRemoteIssuePairing({
        pairingLifetimeMs: durationMs(pairingLifetime),
        deviceLifetimeMs: durationMs(deviceLifetime),
        roles,
      });
      const qr = await QRCode.toDataURL(clientPairingUrl(next.url), { width: 260, margin: 2, errorCorrectionLevel: "M" });
      setPairing({ ...next, qr });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, [deviceLifetime, pairingLifetime, roles]);

  const revoke = useCallback(async (device: LanRemoteDeviceSummary) => {
    setRemoving(device.deviceId);
    try {
      await api.lanRemoteRevokeDevice(device.deviceId);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoving(null);
    }
  }, [refresh]);

  const copy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1_500);
      showToast(t("chat.copied"), { variant: "success" });
    } catch {
      setCopied(false);
      showToast(t("chat.copyFailed"), { variant: "error" });
    }
  }, [showToast, t]);

  return (
    <div className="settings-stack settings-devices">
      <SettingsCard title={t("settings.devices.allowConnections")}>
        <div className="settings-devices-intro">
          <p>{t("settings.devices.allowConnectionsDesc")}</p>
          {status?.running ? (
            <Badge className="settings-devices-status" tone="success">{t("settings.devices.running")}</Badge>
          ) : (
            <Badge className="settings-devices-status" tone="warning">{t("settings.devices.notRunning")}</Badge>
          )}
        </div>
        {!status?.running ? <p className="settings-devices-hint">{t("settings.devices.enableHint")}</p> : null}
        {error ? <p className="settings-devices-error" role="alert">{error}</p> : null}
      </SettingsCard>

      <SettingsCard title={t("settings.devices.generateQr")}>
        <SettingsRow title={t("settings.devices.access")} description={t("settings.devices.accessDesc")}>
          <div className="settings-segment" role="group" aria-label={t("settings.devices.access")}>
            {(["owner", "controller", "viewer"] as const).map((value) => (
              <button key={value} type="button" className={cx("settings-segment-item", access === value && "active")} aria-pressed={access === value} onClick={() => setAccess(value)}>
                {t(`settings.devices.access${value[0].toUpperCase()}${value.slice(1)}`)}
              </button>
            ))}
          </div>
        </SettingsRow>
        <SettingsRow title={t("settings.devices.pairingLifetime")} description={t("settings.devices.pairingLifetimeDesc")}>
          <select className="field-select" value={pairingLifetime} onChange={(event) => setPairingLifetime(event.target.value as Duration)}>
            {(["10m", "30m", "1h", "1d", "7d", "30d", "never"] as const).map((value) => <option key={value} value={value}>{t(`settings.devices.duration${value}`)}</option>)}
          </select>
        </SettingsRow>
        <SettingsRow title={t("settings.devices.deviceLifetime")} description={t("settings.devices.deviceLifetimeDesc")}>
          <select className="field-select" value={deviceLifetime} onChange={(event) => setDeviceLifetime(event.target.value as Duration)}>
            {(["10m", "30m", "1h", "1d", "7d", "30d", "never"] as const).map((value) => <option key={value} value={value}>{t(`settings.devices.duration${value}`)}</option>)}
          </select>
        </SettingsRow>
        <div className="settings-panel-actions">
          <Button type="button" disabled={!status?.running || busy} onClick={() => void issue()}>{busy ? t("settings.devices.generating") : t("settings.devices.generateQr")}</Button>
        </div>
        {pairing ? (
          <div className="settings-devices-qr-card">
            {pairing.qr ? <img className="settings-devices-qr" src={pairing.qr} alt={t("settings.devices.qrAlt")} /> : null}
            <p className="settings-devices-qr-meta">{t("settings.devices.qrExpiry", { expiry: expiryText(pairing.expiresAt, t) })}</p>
            <p className="settings-devices-qr-meta">{t("settings.devices.deviceExpiry", { expiry: expiryText(pairing.deviceExpiresAt, t) })}</p>
            <div className="settings-devices-url"><code>{pairing.url}</code><Button variant="secondary" type="button" onClick={() => void copy(pairing.url)}>{copied ? t("chat.copied") : t("chat.copy")}</Button></div>
          </div>
        ) : null}
      </SettingsCard>

      <SettingsCard title={t("settings.devices.pairedDevices")}>
        {(status?.devices ?? []).length === 0 ? <p className="settings-devices-hint">{t("settings.devices.noDevices")}</p> : (status?.devices ?? []).map((device) => (
          <div className="settings-device-row" key={device.deviceId}>
            <div><strong>{device.label}</strong><span>{device.roles.join(", ")} · {t("settings.devices.expires", { expiry: expiryText(device.expiresAt, t) })}</span></div>
            <Button variant="ghost" type="button" disabled={removing === device.deviceId} onClick={() => void revoke(device)}>{removing === device.deviceId ? t("settings.devices.revoking") : t("settings.devices.revoke")}</Button>
          </div>
        ))}
      </SettingsCard>
    </div>
  );
}
