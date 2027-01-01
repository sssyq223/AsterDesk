import { ensureWindowsNotificationAssets, ensureWindowsNotificationShortcut } from "../notification-branding";
import { app, BrowserWindow, Menu, safeStorage } from "electron";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  type AppMenuCommand,
  type CloseBehavior,
  type KeybindingOverrides,
  type NativeMenuAction,
} from "@asterdesk/shared";
import { installApplicationMenu } from "../application-menu";
import {
  installPluginAssetProtocol,
  registerPluginAssetScheme,
} from "../plugin-asset-protocol";
import { installWallpaperEngineProtocol, registerWallpaperEngineScheme } from "../wallpaper-engine";
import { applyNetworkProxyFromAppSettings } from "../network-proxy";
import { readCloseBehavior } from "../window-preferences";
import { createAgentHostBridge, type AgentHostBridge } from "../agent-host-bridge";
import { createBackendRouter, type BackendRouter } from "../remote/backend-router";
import { createRemoteHostsBoot, setActiveRemoteHostsBoot } from "./remote-hosts";
import {
  createMcpControlController,
  McpControlServer,
  mcpControlRendererEvent,
  type McpControlController,
  type McpControlInvokeInput,
} from "../mcp-control";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { AppUpdaterController } from "../updater";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import { runSessionListProbe } from "../session-list-probe";
import { startLanRemoteServer, type LanRemoteServer } from "../lan-remote-server";
import { startRelayRemoteService, type RelayRemoteService } from "../relay-remote-service";
import type { WallpaperEngineService } from "../wallpaper-engine";
import { state as mainState } from "../main-state";
import { deliverControlRendererEvent } from "../session-open-activation";

type IpcInvoker = (
  channel: string,
  args?: readonly unknown[],
) => Promise<unknown>;

/**
 * The remote-host modules pass their log `data` as a structured object (e.g.
 * `{hostKey, error}`); a bare `String(data)` prints `[object Object]` and
 * loses the context. Errors keep their `String(error)` shape ("Error: ..."),
 * plain strings pass through, everything else JSON-stringifies.
 */
function formatRemoteLogData(data: unknown): string | undefined {
  if (data === undefined) return undefined;
  if (typeof data === "string") return data;
  if (data instanceof Error) return String(data);
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export type StartupState = {
  applicationBooted: boolean;
  closeBehavior: CloseBehavior;
  agentHostBridge: AgentHostBridge | null;
  lanRemote: LanRemoteServer | null;
  lanRemoteError: string | null;
  relayRemote: RelayRemoteService | null;
  backendRouter: BackendRouter | null;
  desktopControl: McpControlController | null;
  mcpControl: McpControlServer | null;
};

export type StartupDependencies = {
  hasSingleInstanceLock: boolean;
  isolatedProfile: boolean;
  state: StartupState;
  mobilePrediction?: (sessionId: string, turnId?: string) => Promise<string | null | undefined>;
  dataDir: string;
  logger: Logger;
  updater: AppUpdaterController;
  modelsDevCatalog: ModelsDevCatalog;
  plugins: PluginRuntime;
  activeTurns: Map<string, string>;
  wallpaperEngine: WallpaperEngineService;
  /**
   * Shared busy check from `runtime/session-coordination.ts`. The queue must
   * stay held while a turn's announcement is still running, so this cannot be
   * derived here from `activeTurns` alone.
   */
  isSessionBusy: (sessionId: string) => boolean;
  getHost: () => HostProcess | null;
  getMainWindow: () => BrowserWindow | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  applyDevelopmentBranding: () => void;
  createTray: () => void;
  dispatchApplicationMenuCommand: (command: AppMenuCommand) => void;
  dispatchNativeMenuAction: (action: NativeMenuAction) => void;
  prewarmPluginLauncher: () => void;
  registerIpc: () => IpcInvoker;
  bootBackends: () => Promise<void>;
  planUiProbe: { install: () => void };
  applyApplicationMenuSettings: (settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
  } | null) => void;
  applyDeveloperMode: (settings?: { developerMode?: unknown } | null) => void;
  applyPluginLauncherShortcut: (keybindings?: KeybindingOverrides) => void;
  applyToggleWindowShortcut: (keybindings?: KeybindingOverrides) => void;
  ensureWindow: () => Promise<boolean>;
  revealMainWindow: (isUserGestureActive?: () => boolean) => Promise<void>;
  /** Reconcile the Windows taskbar badge with persisted unread task results. */
  refreshTaskbarBadge?: () => void | Promise<void>;
  bootHostStatus: (bootError: unknown) => unknown;
  flushPendingApplicationMenuCommands: () => void;
  getSidecar?: () => unknown;
  assistantController?: ReturnType<typeof import("../services/assistant-controller").createAssistantController>;
  invokeSessionCollaboration?: (input: McpControlInvokeInput) => Promise<unknown>;
  onSessionQueueChange?: () => void;
};

/**
 * Register the Electron-ready boot sequence. The sequence remains deliberately
 * ordered here, while its mutable process resources are supplied by the main
 * composition root through `StartupState` and dependency callbacks.
 */
export function registerApplicationStartup(deps: StartupDependencies): void {
  // Electron only accepts scheme privileges before the app is ready, and this
  // runs from the composition root, before the `whenReady` promise can settle.
  registerPluginAssetScheme();
  registerWallpaperEngineScheme();
  void app.whenReady().then(async () => {
    const {
      hasSingleInstanceLock,
      state,
      dataDir,
      logger,
      updater,
      modelsDevCatalog,
      plugins,
      activeTurns,
      isSessionBusy,
      getHost,
      getMainWindow,
      sendToRenderer,
      applyDevelopmentBranding,
      createTray,
      dispatchApplicationMenuCommand,
      dispatchNativeMenuAction,
      prewarmPluginLauncher,
      registerIpc,
      bootBackends,
      planUiProbe,
      applyApplicationMenuSettings,
      applyDeveloperMode,
      applyPluginLauncherShortcut,
      applyToggleWindowShortcut,
      ensureWindow,
      refreshTaskbarBadge,
      bootHostStatus,
      flushPendingApplicationMenuCommands,
    } = deps;

    // A launch that lost the single-instance lock is already quitting. Never
    // create a window, a tray, or a child process on top of the running app.
    if (!hasSingleInstanceLock || mainState.quitting) return;
    applyDevelopmentBranding();
    const notificationIdentity = ensureWindowsNotificationShortcut(deps.isolatedProfile);
    const notificationAssets = await ensureWindowsNotificationAssets(deps.isolatedProfile);
    if (mainState.quitting) return;
    if (notificationIdentity !== "skipped") {
      logger.app("diagnostics", notificationIdentity === "failed" || notificationAssets === "failed" ? "warn" : "info", "notification.identity", {
        data: { status: notificationIdentity, assets: notificationAssets },
      });
    }
    // Serve declared theme assets before the renderer can ask for one; the
    // scheme itself was reserved in `registerApplicationStartup`.
    installPluginAssetProtocol((pluginId, assetPath) =>
      plugins.resolveThemeAsset(pluginId, assetPath),
    );
    installWallpaperEngineProtocol(deps.wallpaperEngine);
    // Load the close-behavior preference before the first window exists: the
    // close handler reads `closeBehavior` synchronously, and a window created
    // while it still held the "ask" default would prompt a user who already
    // chose.
    const storedBehavior = readCloseBehavior(dataDir);
    if (storedBehavior) state.closeBehavior = storedBehavior;
    createTray();
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: APP_VERSION,
      version: APP_VERSION,
    });
    installApplicationMenu({
      locale: app.getLocale(),
      dispatch: dispatchApplicationMenuCommand,
      dispatchNative: dispatchNativeMenuAction,
    });
    // Start the retained launcher as soon as Electron is ready. It can load in
    // parallel with host/plugin boot, so the first post-boot Option+Space does
    // not race the renderer allocation just because backend startup was slow.
    prewarmPluginLauncher();
    const invokeIpc = registerIpc();
    // The backend router is the single seam that forwards a renderer IPC call
    // to a paired remote host; with no remote session registered it returns
    // ROUTE_LOCAL and the local handler runs unchanged. Assigned before the
    // first window can issue IPC. Remote host connections register their
    // sessions here once paired (later stages).
    state.backendRouter = createBackendRouter({
      log: (level, message, data) =>
        logger.app("runtime", level, message, { data: formatRemoteLogData(data) }),
    });
    // Every paired remote `pi-host` opens against the router this boot just
    // created. An empty registry (default install with no user pairing) makes
    // this a full no-op — nothing connects, no backend registers, every
    // renderer call keeps hitting the local handler byte-for-byte.
    const remoteHostsBoot = createRemoteHostsBoot({
      dataDir,
      encryption: {
        // Electron's safeStorage exposes `isEncryptionAvailable`; the port
        // keeps the shorter `isAvailable` name so a Node-side test can drop
        // in a fake without pulling in the Electron type.
        isAvailable: () => safeStorage.isEncryptionAvailable(),
        encryptString: (plain) => safeStorage.encryptString(plain),
        decryptString: (buffer) => safeStorage.decryptString(buffer),
      },
      router: state.backendRouter,
      emit: sendToRenderer,
      clientInfo: { name: APP_NAME, version: APP_VERSION },
      log: (level, message, data) =>
        logger.app("runtime", level, message, { data: formatRemoteLogData(data) }),
    });
    setActiveRemoteHostsBoot(remoteHostsBoot);
    // Boot in the background: a slow or unreachable host must not delay the
    // first window. Failures for individual hosts are logged inside `open()`.
    void remoteHostsBoot.open().then((opened) => {
      if (opened > 0) {
        logger.app("runtime", "info", "remote hosts connected", { data: String(opened) });
      }
    });
    state.agentHostBridge = createAgentHostBridge({
      mobilePrediction: deps.mobilePrediction,
      invoke: invokeIpc,
      channels: IPC.invoke,
      assistantController: deps.assistantController,
      getHost,
      isSessionBusy,
      onQueueChange: (event) => {
        sendToRenderer(IPC.event.agentQueueChanged, event);
        deps.onSessionQueueChange?.();
      },
      onSessionsChange: (event) => {
        sendToRenderer(IPC.event.sessionsChanged, event);
      },
      log: (level, message, data) => logger.app("runtime", level, message, { data }),
    });
    const control = createMcpControlController({
      invoke: invokeIpc,
      channels: IPC.invoke,
      invokeSessionCollaboration: deps.invokeSessionCollaboration,
      onOperationComplete: async (operation, result, args, source, userGesture, isUserGestureActive) => {
        const event = mcpControlRendererEvent(operation, result, args, source);
        await deliverControlRendererEvent({
          operationId: operation.id, source, userGesture, isUserGestureActive, event,
          revealMainWindow: deps.revealMainWindow,
          send: value => sendToRenderer(IPC.event.sessionsChanged, value),
          onRevealError: error => logger.app("runtime", "warn", "session open window activation failed", { data: String(error) }),
        });
      },
    });
    state.desktopControl = control;
    plugins.setServices({ desktopControl: control });
    // Load the bundled model snapshot at startup without blocking the first
    // window. Startup neither fetches nor rewrites the catalog; the snapshot
    // is refreshed on demand from Settings (see models-dev-catalog / the
    // 13-model-catalog-and-selection spec).
    void modelsDevCatalog.ensureLoaded();
    let bootError: unknown = null;
    try {
      await bootBackends();
    } catch (error) {
      if (mainState.quitting) return;
      bootError = error;
      logger.app("runtime", "error", "backend boot failed", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
    }
    // Shutdown may finish while a pending boot settles, successfully or not.
    if (mainState.quitting) return;
    if (!bootError) planUiProbe.install();
    if (!bootError && state.agentHostBridge) {
      // Restore the persisted turn queue now that host-core answers. Restored
      // entries stay held until a controller attaches (D375).
      state.agentHostBridge.agentHost.start().catch((error) => {
        logger.app("runtime", "warn", "agent host queue restore failed", {
          data: String(error),
        });
      });
    }
    // The LAN companion is part of the packaged desktop experience. Start it
    // by default so launching the executable directly also enables mobile
    // access; deployments can still disable it explicitly.
    if (!bootError && state.agentHostBridge && process.env.ASTERDESK_LAN_REMOTE !== "0") {
      try {
        const lanRemote = await startLanRemoteServer({
          dataDir,
          bridge: state.agentHostBridge,
          onDevicesChanged: () => sendToRenderer(IPC.event.lanRemoteDevicesChanged, {}),
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
        });
        // Shutdown cannot own a service that only finished starting afterward.
        if (mainState.quitting) {
          await lanRemote.stop().catch((error) => {
            logger.app("runtime", "warn", "LAN remote control server failed to stop", { data: String(error) });
          });
          return;
        }
        state.lanRemote = lanRemote;
        state.lanRemoteError = null;
        sendToRenderer(IPC.event.lanRemoteDevicesChanged, {});
      } catch (error) {
        if (mainState.quitting) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.app("runtime", "warn", "LAN remote control server failed to start", { data: message });
        state.lanRemote = null;
        state.lanRemoteError = message;
      }
    }
    if (!bootError && state.agentHostBridge) {
      try {
        const relayRemote = await startRelayRemoteService({
          dataDir,
          bridge: state.agentHostBridge,
          encryption: {
            isAvailable: () => safeStorage.isEncryptionAvailable(),
            encryptString: (plain) => safeStorage.encryptString(plain),
            decryptString: (buffer) => safeStorage.decryptString(buffer),
          },
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
        });
        if (mainState.quitting) {
          await relayRemote.stop().catch((error) => {
            logger.app("runtime", "warn", "public relay service failed to stop", { data: String(error) });
          });
          return;
        }
        state.relayRemote = relayRemote;
      } catch (error) {
        if (mainState.quitting) return;
        logger.app("runtime", "warn", "public relay service failed to start", { data: String(error) });
        state.relayRemote = null;
      }
    }
    const host = getHost();
    if (host) {
      try {
        const stored = (await host.call("settings.get")) as {
          language?: unknown;
          theme?: unknown;
          keybindings?: unknown;
          developerMode?: unknown;
        } | null;
        if (mainState.quitting) return;
        applyApplicationMenuSettings(stored);
        applyDeveloperMode(stored);
        await applyNetworkProxyFromAppSettings(stored);
      } catch {
        if (mainState.quitting) return;
        // Keep the OS-locale menu until settings can be read again, while
        // retaining the historical default launcher fallback for this failure.
        applyPluginLauncherShortcut();
        applyPluginLauncherShortcut();
        applyToggleWindowShortcut();
      }
    } else {
      // If the backend never started, retain the default focused/global path.
      applyPluginLauncherShortcut();
      applyToggleWindowShortcut();
    }
    if (mainState.quitting) return;
    await ensureWindow();
    if (mainState.quitting) return;
    void refreshTaskbarBadge?.();
    if (process.env.ASTERDESK_MCP_CONTROL === "1") {
      try {
        state.mcpControl = new McpControlServer({
          dataDir,
          invoke: invokeIpc,
          channels: IPC.invoke,
          version: APP_VERSION,
          port: process.env.ASTERDESK_MCP_PORT
            ? Number(process.env.ASTERDESK_MCP_PORT)
            : undefined,
          controller: state.desktopControl ?? undefined,
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
        });
        await state.mcpControl.start();
      } catch (error) {
        if (mainState.quitting) return;
        logger.app("runtime", "warn", "MCP control server failed to start", {
          data: String(error),
        });
        state.mcpControl = null;
      }
    }
    if (mainState.quitting) return;
    // GitHub discovery is delayed and time-bounded. Never start it before the
    // first window exists: a hung feed used to sit in "checking" for ~60s and
    // compete with boot for the net stack.
    updater.startAutoCheck();
    // createWindow awaits the initial load (loadFile resolves on
    // did-finish-load), so the page is up; give React a beat to mount its
    // event subscriptions before pushing the boot outcome.
    setTimeout(() => {
      if (mainState.quitting) return;
      sendToRenderer(IPC.event.hostStatus, bootHostStatus(bootError));
      state.applicationBooted = true;
      flushPendingApplicationMenuCommands();
    }, 300);

    // Headless boot probe for automated e2e (scripts/e2e-electron-boot.mjs):
    // verifies sandboxed preload bridge + a full IPC round-trip, then quits.
    if (process.env.ASTERDESK_BOOT_PROBE === "1") {
      setTimeout(() => {
        void (async () => {
          try {
            const window = getMainWindow();
            const probe = await window!.webContents.executeJavaScript(
              `(async () => {
               const api = window.piDesktop;
               if (!api || typeof api.invoke !== "function") {
                 return { ok: false, reason: "preload api missing" };
               }
               const version = await api.invoke(api.channels.invoke.appGetVersion);
               const windowState =
                 api.platform === "darwin"
                   ? null
                   : await api.invoke(api.channels.invoke.windowControl, {
                       action: "getState",
                     });
               // Project removal channel: a path that cannot have a durable row
               // still has to survive preload -> main -> host-core and come back
               // as the documented idempotent no-op.
               const projectRemove = await api.invoke(
                 api.channels.invoke.projectRemove,
                 { path: "asterdesk-boot-probe-unknown-project" },
               );
               return {
                 ok: version?.ok === true,
                 version: version?.data?.version,
                 hostProtocol: version?.data?.hostProtocolVersion,
                 platform: api.platform,
                 maximized: windowState?.data?.maximized ?? null,
                 projectRemove: {
                   ok: projectRemove?.ok === true,
                   removed: projectRemove?.data?.removed ?? null,
                   sessionsRemoved: projectRemove?.data?.sessionsRemoved ?? null,
                 },
               };
             })()`,
            );
            probe.appName = app.getName();
            const applicationMenu = Menu.getApplicationMenu();
            probe.menuCount = applicationMenu?.items.length ?? 0;
            probe.visibleMenuCount =
              applicationMenu?.items.filter((item) => item.visible).length ?? 0;
            if (!host || !window) throw new Error("session-list probe requires a healthy desktop");
            probe.sessionList = await runSessionListProbe({
              dataDir,
              host,
              window,
              catalog: modelsDevCatalog,
            });
            console.log("BOOT_PROBE", JSON.stringify(probe));
          } catch (error) {
            console.log(
              "BOOT_PROBE",
              JSON.stringify({ ok: false, reason: String(error) }),
            );
          } finally {
            app.quit();
          }
        })();
      }, 800);
    }
    // Supervision probe (scripts/e2e-supervision.mjs): SIGKILL our own
    // host-core child, then assert the supervisor brings a fresh one back
    // that answers RPCs. Deterministic crash-recovery e2e without pid hunts.
    if (process.env.ASTERDESK_SUPERVISION_PROBE === "1") {
      const initialHost = getHost();
      setTimeout(() => {
        logger.app("runtime", "info", "supervision probe: killing host-core");
        (initialHost as any)?.child?.kill("SIGKILL");
      }, 1500);
      const startedAt = Date.now();
      const poll = setInterval(() => {
        void (async () => {
          if (Date.now() - startedAt > 30_000) {
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: false, reason: "timeout" }),
            );
            app.quit();
            return;
          }
          const currentHost = getHost();
          if (!currentHost || currentHost === initialHost) return;
          try {
            const health = await currentHost.call<{ ok: boolean }>("app.health");
            clearInterval(poll);
            console.log(
              "SUPERVISION_PROBE",
              JSON.stringify({ ok: health.ok === true, restarted: true }),
            );
            app.quit();
          } catch {
            // restart still settling; keep polling
          }
        })();
      }, 500);
    }
  });
}
