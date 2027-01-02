import { IPC } from "@asterdesk/shared";
import { previewTheme, releaseThemePreview } from "./plugin-theme-preview";
import { createThemeTrial } from "./plugin-theme-trial";
import type { HostProcess } from "./host-process";
import type { PluginRuntime } from "./plugin-runtime";

export type PluginThemeServiceWiring = {
  plugins: PluginRuntime;
  getHost: () => HostProcess | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  applyAppThemePreference: (theme: string) => void;
  broadcastAppearance: () => void;
  getLocale?: () => string;
};

/** Main-only coordination for manual Settings writes, including accepted Keeps. */
export type PluginThemeCoordinator = {
  beforeThemeWrite(): Promise<void>;
  withPreferenceChange<T>(write: () => Promise<T>): Promise<T>;
};

/** Theme reactions share the existing host-authoritative settings path. */
export function wirePluginThemeRuntimeServices({ plugins, getHost, sendToRenderer, applyAppThemePreference, broadcastAppearance, getLocale }: PluginThemeServiceWiring): PluginThemeCoordinator {
  let active: { theme: string; dispose: () => void; done: Promise<{ confirmed: boolean }> } | undefined;
  let preferenceChanges = 0;
  const coordinator: PluginThemeCoordinator = {
    async beforeThemeWrite() {
      if (active) {
        const pending = active;
        pending.dispose();
        // Restoration or an already admitted Keep settles before a manual write.
        await Promise.allSettled([pending.done]);
      }
    },
    async withPreferenceChange(write) {
      preferenceChanges++;
      try {
        await coordinator.beforeThemeWrite();
        return await write();
      } finally { preferenceChanges--; }
    },
  };
  function show(theme: string) {
    applyAppThemePreference(theme);
    sendToRenderer(IPC.event.settingsChanged, { theme });
  }
  async function commit(theme: string, verify: () => void) {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    // No await between revocation checks and Host write admission. Once admitted,
    // a Keep/write is allowed to finish even if its caller subsequently disappears.
    verify();
    await host.call("settings.set", { theme });
    show(theme);
  }
  plugins.setServices({
    previewTheme,
    releaseThemePreview,
    releaseThemeOwner(owner) {
      releaseThemePreview(owner);
      if (active?.theme.startsWith(`plugin:${owner}:`)) active.dispose();
    },
    async trialTheme(theme, verify, operation) {
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      operation.signal.throwIfAborted();
      verify();
      const owned = () => plugins.getThemes().some(entry => entry.id === theme);
      if (active || preferenceChanges || !owned()) return { confirmed: false };
      const trial = createThemeTrial({
        preview: show,
        async currentTheme() {
          const current = getHost();
          if (!current) throw new Error("host unavailable");
          const settings = await current.call<{ theme?: string }>("settings.get");
          if (current !== getHost()) throw new Error("host changed");
          return settings.theme ?? "system";
        },
        getLocale,
        commit: id => commit(id, () => {
          operation.signal.throwIfAborted();
          verify();
          if (!owned() || host !== getHost()) throw new Error("Theme no longer available");
        }),
      });
      // Reserve before opening the window or awaiting any Host read.
      const slot = { theme, dispose: trial.dispose, done: Promise.resolve({ confirmed: false }) };
      active = slot;
      let resume: (() => void) | undefined;
      const abort = () => trial.dispose();
      operation.signal.addEventListener("abort", abort, { once: true });
      try {
        resume = operation.suspendDeadline?.();
        slot.done = trial.start(theme);
        return await slot.done;
      } finally {
        operation.signal.removeEventListener("abort", abort);
        trial.dispose();
        if (active === slot) active = undefined;
        resume?.();
      }
    },
    async setThemePreference(theme, verify, signal) {
      await coordinator.withPreferenceChange(() => commit(theme, () => {
        signal.throwIfAborted();
        verify();
      }));
    },
    onPluginThemesChanged: (pluginId: string) => {
      if (active && !plugins.getThemes().some(entry => entry.id === active?.theme)) active.dispose();
      sendToRenderer(IPC.event.pluginChanged, { reason: "themes", pluginId });
      broadcastAppearance();
    },
  });
  return coordinator;
}
