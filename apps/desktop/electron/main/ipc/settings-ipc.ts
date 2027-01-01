import { IPC, validateNotificationSound } from "@asterdesk/shared";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { writeConfiguredDataDir } from "../data-paths";
import { testNetworkProxy } from "../network-proxy";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";
import type { LiveCallService } from "../live-voice/call-service";

export type SettingsIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  userDataDir: string;
  normalizeSettings: (settings: unknown) => unknown;
  validateSettingsWrite: (settings: unknown) => any;
  testNetworkProxy: (settings: unknown) => Promise<unknown>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  currentNetworkProxy: () => unknown;
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  resolveEffectiveCommandShell: () => Promise<unknown>;
  applyNotificationSound?: (input: unknown) => void;
  liveVoice?: Pick<LiveCallService, "beginSettingsWrite" | "settingsWritten">;
  withThemePreferenceChange?: <T>(write: () => Promise<T>) => Promise<T>;
};

/** Register app settings and command-shell channels. */
export function registerSettingsIpc({
  registrar,
  getHost,
  getSidecar,
  dataDir,
  userDataDir,
  normalizeSettings,
  validateSettingsWrite,
  testNetworkProxy,
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  resolveEffectiveCommandShell,
  applyNotificationSound,
  liveVoice,
  withThemePreferenceChange,
}: SettingsIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      return fn(...args);
    });
  };

  handle(IPC.invoke.settingsGet, async () => {
    if (!host) throw new Error("host unavailable");
    const settings = await host.call("settings.get");
    return normalizeSettings(settings);
  });

  handle(IPC.invoke.sidebarPreferencesLoad, async (legacy: unknown) => {
    if (!host) throw new Error("host unavailable");
    return host.call("sidebarPreferences.load", { legacy });
  });
  handle(IPC.invoke.sidebarPreferencesSave, async (patch: unknown) => {
    if (!host) throw new Error("host unavailable");
    return host.call("sidebarPreferences.save", { patch });
  });

  handle(IPC.invoke.dataDirGet, async () => ({
    path: dataDir,
    restartRequired: false,
    configurable: !process.env.ASTERDESK_DATA_DIR?.trim(),
  }));

  handle(IPC.invoke.dataDirSet, async (input: unknown) => {
    if (process.env.ASTERDESK_DATA_DIR?.trim()) {
      throw new Error("data directory is controlled by ASTERDESK_DATA_DIR");
    }
    const requested =
      typeof input === "string"
        ? input.trim()
        : input && typeof input === "object" && typeof (input as { path?: unknown }).path === "string"
          ? (input as { path: string }).path.trim()
          : "";
    if (!requested) throw new Error("data directory path required");
    const path = resolve(requested);
    if (!existsSync(path) || !statSync(path).isDirectory()) {
      throw new Error("data directory must be an existing folder");
    }
    writeConfiguredDataDir(userDataDir, path);
    return { path, restartRequired: true };
  });

  handle(IPC.invoke.networkProxyTest, async (settings: unknown) => {
    return testNetworkProxy(settings);
  });

  handle(IPC.invoke.settingsSet, async (settings: unknown) => {
    if (!host) throw new Error("host unavailable");
    const validatedSettings = validateSettingsWrite(settings);
    if (validatedSettings && typeof validatedSettings === "object" && "notificationSound" in validatedSettings) {
      validatedSettings.notificationSound = validateNotificationSound(validatedSettings.notificationSound);
    }
    // A manual selection supersedes an outstanding trial, including its rollback.
    const settingsHost = host;
    const hasTheme = !!validatedSettings && typeof validatedSettings === "object" && "theme" in validatedSettings;
    const write = async () => {
      if (hasTheme && getHost() !== settingsHost) throw new Error("host changed during theme selection");
      const releaseLiveSettingsWrite = liveVoice?.beginSettingsWrite(validatedSettings) ?? (() => undefined);
      let result: unknown;
      try {
        result = await settingsHost.call("settings.set", validatedSettings);
        await liveVoice?.settingsWritten(await settingsHost.call("settings.get"));
      } finally {
        releaseLiveSettingsWrite();
      }
      if (validatedSettings && typeof validatedSettings === "object" && "notificationSound" in validatedSettings) {
        applyNotificationSound?.(validatedSettings.notificationSound);
      }
      await applyNetworkProxyFromAppSettings(validatedSettings);
      if (sidecar) {
        try {
          await sidecar.call("sidecar.configure", {
            hostBinary: settingsHost.binaryPath,
            dataDir,
            networkProxy: currentNetworkProxy(),
            systemProxyResolver: true,
          });
        } catch {
          // Sidecar will pick up ASTERDESK_PROXY_JSON on the next spawn.
        }
      }
      applyApplicationMenuSettings(
        validatedSettings as {
          language?: unknown;
          theme?: unknown;
          keybindings?: unknown;
          developerMode?: unknown;
        } | null,
      );
      applyDeveloperMode(validatedSettings as { developerMode?: unknown } | null);
      return result;
    };
    return hasTheme && withThemePreferenceChange ? withThemePreferenceChange(write) : write();
  });

  handle(IPC.invoke.commandShellList, async () => resolveEffectiveCommandShell());
}
