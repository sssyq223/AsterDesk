import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import { useTranslation } from "react-i18next";
import type { LanRemoteDeviceSummary, LanRemoteStatus, RacpRole, RelayRemoteStatus } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { Badge, Button, cx } from "../ui";
import { SettingsCard, SettingsRow } from "../../features/settings/primitives";
import { SettingsMenuSelect } from "./SettingsMenuSelect";
import { useFitInputWidth } from "./useFitInputWidth";

type Duration = "10m" | "30m" | "1h" | "1d" | "7d" | "30d" | "never";
type RelayPairingDuration = "10m" | "30m" | "1h";
type RelayDeviceDuration = "1d" | "7d" | "30d" | "never";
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
  const [relayStatus, setRelayStatus] = useState<RelayRemoteStatus | null>(null);
  const [relayUrl, setRelayUrl] = useState("");
  /* The address field hugs its own value instead of a fixed column. */
  const relayUrlRef = useFitInputWidth(relayUrl);
  const [relayQr, setRelayQr] = useState<string | null>(null);
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayDiagnosing, setRelayDiagnosing] = useState(false);
  const [connectionType, setConnectionType] = useState<"lan" | "relay">("lan");
  const [error, setError] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("owner");
  const [pairingLifetime, setPairingLifetime] = useState<Duration>("never");
  const [deviceLifetime, setDeviceLifetime] = useState<Duration>("never");
  const [relayAccess, setRelayAccess] = useState<Access>("owner");
  const [relayPairingLifetime, setRelayPairingLifetime] = useState<RelayPairingDuration>("10m");
  const [relayDeviceLifetime, setRelayDeviceLifetime] = useState<RelayDeviceDuration>("30d");
  const [pairing, setPairing] = useState<{ token: string; expiresAt?: string; deviceExpiresAt?: string; url: string; roles?: RacpRole[]; code?: string; codeExpiresAt?: string; qr?: string } | null>(null);
  const [lanPortInput, setLanPortInput] = useState("");
  const [lanPortBusy, setLanPortBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const relayQrUrl = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextStatus, nextRelayStatus] = await Promise.all([api.lanRemoteStatus(), api.relayRemoteStatus()]);
      setStatus(nextStatus);
      const nextPort = nextStatus.port ?? nextStatus.configuredPort;
      if (nextPort !== undefined) setLanPortInput(String(nextPort));
      setRelayStatus(nextRelayStatus);
      setRelayUrl(nextRelayStatus.relayUrl ?? "");
      if (nextRelayStatus.pairing) {
        setRelayQr(await QRCode.toDataURL(nextRelayStatus.pairing.url, { width: 260, margin: 2, errorCorrectionLevel: "M" }));
        relayQrUrl.current = nextRelayStatus.pairing.url;
        const currentRoles = nextRelayStatus.pairing.roles;
        setRelayAccess(currentRoles.includes("owner") ? "owner" : currentRoles.includes("controller") ? "controller" : "viewer");
      }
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

  useEffect(() => {
    if (connectionType !== "relay") return;
    let cancelled = false;
    const update = async () => {
      try {
        const next = await api.relayRemoteStatus();
        if (cancelled) return;
        setRelayStatus(next);
        if (next.pairing && relayQrUrl.current !== next.pairing.url) {
          const qr = await QRCode.toDataURL(next.pairing.url, { width: 260, margin: 2, errorCorrectionLevel: "M" });
          if (cancelled) return;
          relayQrUrl.current = next.pairing.url;
          setRelayQr(qr);
        } else {
          if (!next.pairing) {
            relayQrUrl.current = null;
            setRelayQr(null);
          }
        }
      } catch {
        // Manual actions report errors; background diagnostics remain quiet.
      }
    };
    void update();
    const timer = window.setInterval(() => void update(), 3_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectionType]);

  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const roles = useMemo<RacpRole[]>(
    () => (access === "owner" ? ["owner"] : access === "controller" ? ["controller"] : ["viewer"]),
    [access],
  );
  const relayRoles = useMemo<RacpRole[]>(
    () => (relayAccess === "owner" ? ["owner"] : relayAccess === "controller" ? ["controller"] : ["viewer"]),
    [relayAccess],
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

  const configureLanPort = useCallback(async () => {
    const parsed = Number(lanPortInput.trim());
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      const message = t("settings.devices.lanPortInvalid");
      setError(message);
      showToast(message, { variant: "error" });
      return;
    }
    setLanPortBusy(true);
    setError(null);
    try {
      const next = await api.lanRemoteConfigure({ port: parsed });
      setStatus(next);
      setLanPortInput(String(next.port ?? next.configuredPort ?? parsed));
      if (!next.pairing) setPairing(null);
      showToast(t("settings.devices.lanPortApplied", { port: next.port ?? parsed }), { variant: "success" });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      showToast(t("settings.devices.lanPortApplyFailed", { error: message }), { variant: "error" });
      await refresh();
    } finally {
      setLanPortBusy(false);
    }
  }, [lanPortInput, refresh, showToast, t]);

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

  const configureRelay = useCallback(async () => {
    setRelayBusy(true);
    setError(null);
    try {
      const next = await api.relayRemoteConfigure(relayUrl);
      setRelayStatus(next);
      setRelayUrl(next.relayUrl ?? "");
      showToast(t("settings.devices.relayUrlApplied"), { variant: "success" });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      showToast(t("settings.devices.relayUrlApplyFailed", { error: message }), { variant: "error" });
    } finally {
      setRelayBusy(false);
    }
  }, [relayUrl, showToast, t]);

  const diagnoseRelay = useCallback(async () => {
    setRelayDiagnosing(true);
    setError(null);
    try {
      const next = await api.relayRemoteDiagnose();
      setRelayStatus(next);
      if (next.diagnostics.workerReachable) {
        showToast(t("settings.devices.relayDiagnosticComplete"), { variant: "success" });
      } else {
        const message = next.diagnostics.lastError || t("settings.devices.relayUnavailable");
        setError(message);
        showToast(t("settings.devices.relayDiagnosticFailed", { error: message }), { variant: "error" });
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      showToast(t("settings.devices.relayDiagnosticFailed", { error: message }), { variant: "error" });
    } finally {
      setRelayDiagnosing(false);
    }
  }, [showToast, t]);

  const copyRelayDiagnostics = useCallback(async () => {
    if (!relayStatus) return;
    await copy(JSON.stringify({
      generatedAt: new Date().toISOString(),
      relayUrl: relayStatus.relayUrl,
      configured: relayStatus.configured,
      pairedDevices: relayStatus.devices.length,
      ...relayStatus.diagnostics,
    }, null, 2));
  }, [copy, relayStatus]);

  const issueRelay = useCallback(async () => {
    setRelayBusy(true);
    try {
      const next = await api.relayRemoteIssuePairing({
        pairingLifetimeMs: DURATION_MS[relayPairingLifetime],
        deviceLifetimeMs: durationMs(relayDeviceLifetime),
        roles: relayRoles,
      });
      setRelayQr(await QRCode.toDataURL(next.url, { width: 260, margin: 2, errorCorrectionLevel: "M" }));
      relayQrUrl.current = next.url;
      setRelayStatus((current) => current ? { ...current, pairing: next } : current);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRelayBusy(false);
    }
  }, [relayDeviceLifetime, relayPairingLifetime, relayRoles]);

  const revokeRelay = useCallback(async (deviceId: string) => {
    setRemoving(deviceId);
    try {
      await api.relayRemoteRevokeDevice(deviceId);
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoving(null);
    }
  }, [refresh]);

  return (
    <div className="settings-stack settings-devices">
      <div className="settings-devices-toolbar">
        <div className="settings-devices-tabs" role="tablist" aria-label={t("settings.devices.connectionType")}>
          {(["lan", "relay"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={connectionType === value}
              className={cx("settings-devices-tab", connectionType === value && "active")}
              onClick={() => setConnectionType(value)}
            >
              {t(value === "lan" ? "settings.devices.lanTab" : "settings.devices.relayTab")}
            </button>
          ))}
        </div>
        <div className="settings-devices-toolbar-actions">
          {/* Testing the connection is a page-level action, not a property of
              the lifetime select it used to sit beside, so it joins the button
              that issues the code on the same line. */}
          {connectionType === "relay" ? (
            <Button
              variant="secondary"
              type="button"
              disabled={relayBusy || relayDiagnosing || !relayStatus?.configured}
              onClick={() => void diagnoseRelay()}
            >
              {relayDiagnosing ? t("settings.devices.relayDiagnosing") : t("settings.devices.relayDiagnose")}
            </Button>
          ) : null}
          <Button
            type="button"
            disabled={connectionType === "lan" ? !status?.running || busy : relayBusy || relayDiagnosing || !relayStatus?.configured}
            onClick={() => void (connectionType === "lan" ? issue() : issueRelay())}
          >
            {connectionType === "lan"
              ? (busy ? t("settings.devices.generating") : t("settings.devices.generateQr"))
              : (relayBusy ? t("settings.devices.generating") : t("settings.devices.generateInternetQr"))}
          </Button>
        </div>
      </div>
      {error ? <p className="settings-devices-error" role="alert">{error}</p> : null}

      {connectionType === "lan" ? (
        <>
          <SettingsCard title={t("settings.devices.allowConnections")}>
            <div className="settings-devices-intro">
              <p>{t("settings.devices.allowConnectionsDesc")}</p>
              {status?.running ? (
                <Badge className="settings-devices-status" tone="success">{t("settings.devices.running")}</Badge>
              ) : (
                <Badge className="settings-devices-status" tone="warning">{t("settings.devices.notRunning")}</Badge>
              )}
            </div>
            {!status?.running ? (
              <p className={status?.error ? "settings-devices-error" : "settings-devices-hint"}>
                {status?.error ? t("settings.devices.lanStartError", { error: status.error }) : t("settings.devices.enableHint")}
              </p>
            ) : null}
            {status?.running && status.url ? (
              <SettingsRow
                title={t("settings.devices.lanAddress")}
                description={
                  status.addresses.length > 1
                    ? `${t("settings.devices.lanAddressDesc")} ${t("settings.devices.lanOtherAddresses", { addresses: status.addresses.slice(1).join(", ") })}`
                    : t("settings.devices.lanAddressDesc")
                }
              >
                <div className="settings-devices-lan-address">
                  <code>{status.url}</code>
                  <Button variant="secondary" type="button" onClick={() => void copy(status.url!)}>
                    {t("chat.copy")}
                  </Button>
                </div>
              </SettingsRow>
            ) : null}
            <SettingsRow title={t("settings.devices.lanPort")} description={t("settings.devices.lanPortDesc")}>
              <div className="settings-devices-port-control">
                <input
                  className="field-input settings-devices-port-input"
                  type="number"
                  inputMode="numeric"
                  min={1024}
                  max={65535}
                  value={lanPortInput}
                  placeholder="18765"
                  aria-label={t("settings.devices.lanPort")}
                  onChange={(event) => setLanPortInput(event.target.value)}
                />
                <Button
                  variant="secondary"
                  type="button"
                  disabled={lanPortBusy || !lanPortInput.trim()}
                  onClick={() => void configureLanPort()}
                >
                  {lanPortBusy ? t("settings.devices.applyingLanPort") : t("settings.devices.applyLanPort")}
                </Button>
              </div>
            </SettingsRow>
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
<SettingsMenuSelect
                value={pairingLifetime}
                onChange={(id) => setPairingLifetime(id as Duration)}
                label={t("settings.devices.pairingLifetime")}
                options={(["10m", "30m", "1h", "1d", "7d", "30d", "never"] as const).map((value) => ({ id: value, label: t(`settings.devices.duration${value}`) }))}
              />
            </SettingsRow>
            <SettingsRow title={t("settings.devices.deviceLifetime")} description={t("settings.devices.deviceLifetimeDesc")}>
<SettingsMenuSelect
                value={deviceLifetime}
                onChange={(id) => setDeviceLifetime(id as Duration)}
                label={t("settings.devices.deviceLifetime")}
                options={(["10m", "30m", "1h", "1d", "7d", "30d", "never"] as const).map((value) => ({ id: value, label: t(`settings.devices.duration${value}`) }))}
              />
            </SettingsRow>
            {pairing ? (
              <div className="settings-devices-qr-card">
                {pairing.code ? <p className="settings-devices-qr-meta"><strong>{t("settings.devices.shortCode", { code: pairing.code })}</strong><br />{t("settings.devices.shortCodeExpiry", { expiry: expiryText(pairing.codeExpiresAt, t) })}</p> : null}
                <p className="settings-devices-hint">{t("settings.devices.pairingReuseHint")}</p>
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
        </>
      ) : (
        <>
          <SettingsCard className="settings-devices-relay-card" title={(
            <span className="settings-devices-relay-heading">
              <span>{t("settings.devices.publicRelay")}</span>
              <small>{t("settings.devices.publicRelayDesc")}</small>
            </span>
          )}>
            <div className="settings-devices-relay-diagnostics" aria-label={t("settings.devices.relayDiagnostics")}>
              <div className="settings-devices-relay-diagnostic">
                <span className="settings-devices-relay-dot" data-tone={relayStatus?.diagnostics.workerReachable === true ? "success" : relayStatus?.diagnostics.workerReachable === false ? "error" : "warning"} aria-hidden />
                <span className="settings-devices-relay-name">{t("settings.devices.relayWorker")}</span>
                <span className="settings-devices-relay-value">{relayStatus?.diagnostics.workerReachable === true
                  ? t("settings.devices.relayReachable", { latency: relayStatus.diagnostics.latencyMs ?? "—" })
                  : relayStatus?.diagnostics.workerReachable === false
                  ? t("settings.devices.relayUnavailable")
                  : t("settings.devices.relayUnchecked")}</span>
              </div>
              <div className="settings-devices-relay-diagnostic">
                <span className="settings-devices-relay-dot" data-tone={relayStatus?.diagnostics.desktopConnected ? "success" : relayStatus?.diagnostics.reconnecting ? "warning" : "neutral"} aria-hidden />
                <span className="settings-devices-relay-name">{t("settings.devices.relayDesktop")}</span>
                <span className="settings-devices-relay-value">{relayStatus?.diagnostics.desktopConnected
                  ? t("settings.devices.connected")
                  : relayStatus?.diagnostics.reconnecting
                  ? t("settings.devices.relayReconnecting", { attempt: relayStatus.diagnostics.reconnectAttempt })
                  : (relayStatus?.devices.length ?? 0) === 0
                  ? t("settings.devices.relayWaitingForPairing")
                  : t("settings.devices.offline")}</span>
              </div>
              <div className="settings-devices-relay-diagnostic">
                <span className="settings-devices-relay-dot" data-tone={relayStatus?.diagnostics.mobileConnected ? "success" : "neutral"} aria-hidden />
                <span className="settings-devices-relay-name">{t("settings.devices.relayPhone")}</span>
                <span className="settings-devices-relay-value">{relayStatus?.diagnostics.mobileConnected ? t("settings.devices.connected") : t("settings.devices.relayWaitingForPhone")}</span>
              </div>
            </div>
            {relayStatus?.diagnostics.lastError && (relayStatus.diagnostics.workerReachable === false || relayStatus.diagnostics.reconnecting) ? (
              <p className="settings-devices-relay-last-error">
                {t("settings.devices.relayLastError", { error: relayStatus.diagnostics.lastError })}
              </p>
            ) : null}
            <SettingsRow title={t("settings.devices.relayUrl")} description={t("settings.devices.relayUrlDesc")}>
              <input
                ref={relayUrlRef}
                className="field-input settings-devices-relay-url"
                type="url"
                value={relayUrl}
                placeholder="https://asterdesk-relay.example.workers.dev"
                onChange={(event) => setRelayUrl(event.target.value)}
              />
            </SettingsRow>
            <SettingsRow title={t("settings.devices.access")} description={t("settings.devices.accessDesc")}>
              <div className="settings-segment" role="group" aria-label={t("settings.devices.access")}>
                {(["owner", "controller", "viewer"] as const).map((value) => (
                  <button key={value} type="button" className={cx("settings-segment-item", relayAccess === value && "active")} aria-pressed={relayAccess === value} onClick={() => setRelayAccess(value)}>
                    {t(`settings.devices.access${value[0].toUpperCase()}${value.slice(1)}`)}
                  </button>
                ))}
              </div>
            </SettingsRow>
            <SettingsRow title={t("settings.devices.pairingLifetime")} description={t("settings.devices.pairingLifetimeDesc")}>
<SettingsMenuSelect
                value={relayPairingLifetime}
                onChange={(id) => setRelayPairingLifetime(id as RelayPairingDuration)}
                label={t("settings.devices.pairingLifetime")}
                options={(["10m", "30m", "1h"] as const).map((value) => ({ id: value, label: t(`settings.devices.duration${value}`) }))}
              />
            </SettingsRow>
            <SettingsRow title={t("settings.devices.deviceLifetime")} description={t("settings.devices.deviceLifetimeDesc")}>
              {/* The actions belong to the lifetime select they sit beside, not
                  to the card as a whole: a bare strip underneath read as a
                  separate control group. */}
            <div className="settings-devices-relay-actions">
              {/* Reading order runs from the quiet diagnostic to the action that
                  changes the relay. */}
              <Button variant="ghost" type="button" disabled={!relayStatus} onClick={() => void copyRelayDiagnostics()}>
                {t("settings.devices.copyRelayDiagnostics")}
              </Button>
              <Button variant="secondary" type="button" disabled={relayBusy || relayDiagnosing || !relayUrl.trim()} onClick={() => void configureRelay()}>
                {relayBusy ? t("settings.devices.applyingRelayUrl") : t("settings.devices.applyRelayUrl")}
              </Button>
            </div>
<SettingsMenuSelect
                value={relayDeviceLifetime}
                onChange={(id) => setRelayDeviceLifetime(id as RelayDeviceDuration)}
                label={t("settings.devices.deviceLifetime")}
                options={(["1d", "7d", "30d", "never"] as const).map((value) => ({ id: value, label: t(`settings.devices.duration${value}`) }))}
              />
            </SettingsRow>
            {relayStatus?.pairing && relayQr ? (
              <div className="settings-devices-qr-card">
                <img className="settings-devices-qr" src={relayQr} alt={t("settings.devices.qrAlt")} />
                <p className="settings-devices-qr-meta">{t("settings.devices.qrExpiry", { expiry: expiryText(relayStatus.pairing.expiresAt, t) })}</p>
                <p className="settings-devices-qr-meta">{t("settings.devices.deviceExpiry", { expiry: expiryText(relayStatus.pairing.deviceExpiresAt, t) })}</p>
                <div className="settings-devices-url"><code>{relayStatus.pairing.url}</code><Button variant="secondary" type="button" onClick={() => void copy(relayStatus.pairing!.url)}>{copied ? t("chat.copied") : t("chat.copy")}</Button></div>
              </div>
            ) : null}
          </SettingsCard>

          <SettingsCard title={t("settings.devices.pairedDevices")}>
            {(relayStatus?.devices ?? []).length === 0 ? <p className="settings-devices-hint">{t("settings.devices.noDevices")}</p> : (relayStatus?.devices ?? []).map((device) => (
              <div className="settings-device-row" key={device.deviceId}>
                <div><strong>{device.label}</strong><span>{device.roles.join(", ")} · {t("settings.devices.expires", { expiry: expiryText(device.expiresAt, t) })}</span></div>
                <Button variant="ghost" type="button" disabled={removing === device.deviceId} onClick={() => void revokeRelay(device.deviceId)}>{removing === device.deviceId ? t("settings.devices.revoking") : t("settings.devices.revoke")}</Button>
              </div>
            ))}
          </SettingsCard>
        </>
      )}
    </div>
  );
}
