import { workPanelSurfaces } from "./work-panel-surface";
import {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  powerMonitor,
  session,
  nativeTheme,
  Tray,
} from "electron";
import { createVoiceFileHandler } from "./services/voice-file";
import { createDesktopNotifications } from "./desktop-notifications";
import { createNotificationSoundRuntime } from "./notification-sound-runtime";
import { taskNotificationNotice } from "./task-notification-copy";
import { normalizeAssistantWakeFailure, type AppNotification } from "@asterdesk/shared";
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// The main bundle is emitted as an ES module. Keep the directory-based asset
// lookups used by the window/plugin bootstrap code working in packaged builds.
// Rollup scope-hoists those modules into this entry, so one ESM-safe value is
// shared by all of the bundled main-process code.
Object.assign(globalThis, {
  __dirname: dirname(fileURLToPath(import.meta.url)),
});
import {
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  testNetworkProxy,
} from "./network-proxy";
import {
  APP_ID,
  APP_NAME,
  APP_VERSION,
  IPC,
  IPC_WHITELIST,
  type AgentEventEnvelope,
  type AppMenuCommand,
  type CloseBehavior,
  type KeybindingOverrides,
  type PlanExecutionFinishStatus,
} from "@asterdesk/shared";
import { genericModelConfig } from "@asterdesk/agent-runtime";
import { AgentExtensionBridge } from "./agent-extensions";
import {
  applicationLifecycleState,
  state,
  startupState,
  shutdownState,
  windowLifecycleState,
} from "./main-state";

import { HostProcess } from "./host-process";
import {
  knownProjectGroups,
  pluginWorkspaceInfo,
  refreshProjectGroups,
  withGitBranch,
} from "./workspace-roots";
import { shouldShowNativeNotification } from "./notification-policy";
import { PersistenceOutbox } from "./persistence-outbox";
import { AgentSidecar } from "./agent-sidecar";
import { Logger, ignoreBrokenStdio } from "./logger";
import { installMainProcessErrorHandlers } from "./main-process-errors";
import {
  ModelsDevCatalog,
  modelConfigFromModelsDev,
} from "./models-dev-catalog";
import { VendorOAuth } from "./oauth";
import { AppUpdaterController } from "./updater";
import {
  emptyWorkPanelReservationState,
  type WindowBounds,
  type WorkPanelReservationState,
} from "./work-panel-window";
import { InflightCheckpointer } from "@asterdesk/host-runtime";
import {
  applyDevelopmentUserData,
  desktopDataDir,
  migrateLegacyData,
  readConfiguredDataDir,
} from "./data-paths";
import { createPlanUiProbe } from "./plan-ui-probe";
import type { McpControlController, McpControlServer } from "./mcp-control";
import type { AgentHostBridge } from "./agent-host-bridge";
import { reconfigureLanRemoteServer, type LanRemoteServer } from "./lan-remote-server";
import type { RelayRemoteService } from "./relay-remote-service";
import { registerIpcHandlers } from "./ipc/register";
import { createLiveCallService } from "./live-voice/runtime";
import { MicrophoneLeaseRegistry } from "./live-voice/microphone-lease";
import { installLiveMicrophonePermissionHandlers } from "./live-voice/microphone-permissions";
import {
  type WindowLifecycleState,
} from "./bootstrap/window";
import { registerApplicationActivation } from "./bootstrap/app-activation";
import type { RuntimeState } from "./runtime/context";
import { createHostRuntime } from "./runtime/host";
import { createSidecarRuntime } from "./runtime/sidecar";
import { createEventPersistence } from "./runtime/event-persistence";
import { createPlanRuntime, type PlanRuntimeState } from "./runtime/plans";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import {
  createProviderCatalogRuntime,
} from "./runtime/provider-catalog";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { createSessionCoordination } from "./runtime/session-coordination";
import { createScheduledRuntime } from "./runtime/scheduled";
import { createDesktopServices } from "./services/desktop-services";
import { createPluginServices } from "./services/plugin-services";
import { createSessionCollaborationWatchdog } from "./services/session-collaboration-watchdog";
import { wirePluginThemeRuntimeServices } from "./plugin-theme-services";
import { WallpaperEngineService } from "./wallpaper-engine";
import { createSessionCollaborationService } from "./services/session-collaboration";
import { extractDailyProfile, type RuntimeProviderConfig } from "@asterdesk/agent-runtime";
import { createAssistantWakeRuntime } from "./services/assistant-wake-runtime";
import { OAUTH_AUTH_KIND } from "./oauth";
import { createAssistantController } from "./services/assistant-controller";
import { assistantReminderTurn } from "./runtime/assistant-reminder-turn";
import { readSessionCollaboration } from "./services/session-collaboration";
import {
  createApplicationLifecycle,
  type ApplicationAppearanceState,
  type ApplicationLifecycleState,
} from "./bootstrap/app-lifecycle";
import {
  registerApplicationStartup,
  type StartupState,
} from "./bootstrap/startup";
import {
  createLauncher,
  type LauncherState,
} from "./bootstrap/launcher";
import { createWorkPanelRuntime } from "./bootstrap/work-panel";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { registerShutdownHandlers, type ShutdownState } from "./bootstrap/shutdown";
import { stripWinLongPrefix } from "./path-utils";
import { describeError, isHostUnavailable } from "./main-error-utils";
import { PluginScopeCache } from "./plugin-scope-cache";

// A closed stdout/stderr (Linux AppImage, GUI launch without a TTY) must not
// surface as Electron's "Uncaught Exception: write EPIPE" dialog. The same
// default dialog must not appear for a stray uncaughtException (non-ASCII
// HTTP headers from a system proxy, destroyed webContents, etc.).
ignoreBrokenStdio();
installMainProcessErrorHandlers();

const isDevelopmentBuild =
  process.env.ASTERDESK_DEV === "1" || !app.isPackaged;

app.setName(APP_NAME);
applyDevelopmentUserData(app, isDevelopmentBuild);
migrateLegacyData(app, isDevelopmentBuild);
if (process.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

// One installation, one process. The lock lives in `userData` (set just
// above), so it is taken after `setName` and before anything else here
// touches the data directory. A development build is its own installation;
// `ASTERDESK_DATA_DIR` still opts a run out of the lock (E2E, capture rig).
const singleInstanceRequired = !process.env.ASTERDESK_DATA_DIR;
const hasSingleInstanceLock = singleInstanceRequired
  ? app.requestSingleInstanceLock()
  : true;
if (!hasSingleInstanceLock) {
  // Nothing has booted yet: no window, no state.tray, no child process, no log line.
  // Quit here and let the instance that holds the lock surface itself from
  // `second-instance`.
  app.quit();
}

const WINDOW_MIN_WIDTH = 1040;
const WINDOW_MIN_HEIGHT = 700;
// Native resize streams can pause briefly while the pointer crosses a display
// scale boundary. Keep recovery out of that gesture and only run it after the
// bounds have been stable for one short interaction window.
const WINDOW_BOUNDS_SETTLE_MS = 300;
const WORK_PANEL_NATIVE_RESIZE_SETTLE_MS = 180;
const WORK_PANEL_CHAT_RESIZE_SETTLE_MS = WINDOW_BOUNDS_SETTLE_MS + 120;

const launcherState: LauncherState = {
  get creationPromise() {
    return state.pluginLauncherCreationPromise;
  },
  set creationPromise(value) {
    state.pluginLauncherCreationPromise = value;
  },
  get pluginLauncherAccelerator() {
    return state.pluginLauncherAccelerator;
  },
  set pluginLauncherAccelerator(value) {
    state.pluginLauncherAccelerator = value;
  },
  get toggleWindowAccelerator() {
    return state.toggleWindowAccelerator;
  },
  set toggleWindowAccelerator(value) {
    state.toggleWindowAccelerator = value;
  },
};
// Windows whose close handler has already decided to let the close through.
// Per-window rather than a module-level latch, so a real close never leaks
// permission to close into the next window `ensureWindow()` creates.
const windowsAllowedToClose = new WeakSet<BrowserWindow>();

// The window bootstrap owns this mutable boundary. Accessors keep the
// existing lifecycle state available to the remaining main-process services
// while preventing the bootstrap module from reaching into their globals.

const runtimeState: RuntimeState = {
  get host() {
    return state.host;
  },
  set host(value) {
    state.host = value;
  },
  get sidecar() {
    return state.sidecar;
  },
  set sidecar(value) {
    state.sidecar = value;
  },
  get agentHostBridge() {
    return state.agentHostBridge;
  },
  set agentHostBridge(value) {
    state.agentHostBridge = value;
  },
};

const showPluginLauncherForLifecycle = (): Promise<void> => {
  if (!state.launcherRuntime) {
    return Promise.reject(new Error("launcher is not initialized"));
  }
  return state.launcherRuntime.showPluginLauncher();
};
const applyPluginLauncherShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  state.launcherRuntime?.applyPluginLauncherShortcut(keybindings);
};
const applyToggleWindowShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  state.launcherRuntime?.applyToggleWindowShortcut(keybindings);
};
const applyCloseBehaviorForLifecycle = (next: CloseBehavior) => {
  if (!state.closeBehaviorRuntime) {
    throw new Error("close behavior runtime is not initialized");
  }
  state.closeBehaviorRuntime.applyCloseBehavior(next);
};
const askCloseBehaviorForLifecycle = (
  window: BrowserWindow,
): Promise<CloseBehavior | null> => {
  if (!state.closeBehaviorRuntime) {
    return Promise.reject(new Error("close behavior runtime is not initialized"));
  }
  return state.closeBehaviorRuntime.askCloseBehavior(window);
};

const workPanelRuntime = createWorkPanelRuntime({
  state: windowLifecycleState,
  windowMinWidth: WINDOW_MIN_WIDTH,
  chatResizeSettleMs: WORK_PANEL_CHAT_RESIZE_SETTLE_MS,
});
const {
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  markWorkPanelChatResizeActive,
  classifyDisplayTransition,
  applyWorkPanelReservation,
} = workPanelRuntime;

const desktopServices = createDesktopServices({
  prepareNotificationSound: () => notificationSound.prepare(),
  getLogger: () => logger,
  getMainWindow: () => state.mainWindow,
});
const {
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  recordPastedClipboardFiles,
  safeOpenExternal,
} = desktopServices;

const dataDir = desktopDataDir(
  isDevelopmentBuild,
  readConfiguredDataDir(app.getPath("userData")),
);
// The plugin runtime resolves this root from the environment rather than taking
// it as a parameter, and a profile split across two directories is the
// divergence D236 closes.
process.env.ASTERDESK_DATA_DIR = dataDir;

// Agent extensions (D387/D388, ADR 0214): plugins contribute the modules,
// the state.sidecar loads them; this bridge carries commands, diagnostics, and
// prompts between the two.
const agentExtensions = new AgentExtensionBridge({
  hasRenderer: () =>
    !!state.mainWindow && !state.mainWindow.isDestroyed() && !state.mainWindow.webContents.isDestroyed(),
  onChanged: () => sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
  onPrompt: (prompt) => {
    logger.app("plugin", "info", "extension prompt", {
      sessionId: prompt.sessionId,
      data: { promptId: prompt.promptId, kind: prompt.request.kind, extensionId: prompt.extensionId },
    });
    sendToRenderer(IPC.event.extensionsUiPrompt, prompt);
  },
  onToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  onStatus: (event) => sendToRenderer(IPC.event.extensionsStatus, event),
});

const logger = new Logger(
  dataDir,
  isDevelopmentBuild ? "debug" : "info",
  { mirrorConsole: isDevelopmentBuild },
);
installMainProcessErrorHandlers({
  emit: (record) => {
    logger.app("runtime", "error", record.message, {
      code: record.code,
      data: { recoverable: record.recoverable, detail: record.detail },
    });
  },
});

const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
});
const steeringReplies = new Set<string>();
const scheduledRuntime = createScheduledRuntime({
  dataDir,
  getHost: () => state.host,
  logger,
});
const { importLegacyScheduled } = scheduledRuntime;
// The reply currently streaming in each session, checkpointed to state.host-core so
// a quit or crash mid-reply keeps the text the user already saw (D299). A
// checkpoint is a best-effort write against a live state.host; the outbox is not
// involved because a stale checkpoint must never be replayed after the final
// row.
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  if (!state.host || !state.host.isAvailable()) return;
  await state.host.call(
    "session.saveInflightMessage",
    {
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      message: checkpoint.message,
    },
    5_000,
  );
});


const updater = new AppUpdaterController({
  logger,
  send: sendToRenderer,
  currentVersion: APP_VERSION,
  isPackaged: !isDevelopmentBuild,
  getLocale: () => state.updaterLocale,
});

/**
 * Vendor-account logins. Holds the pi-ai credential plumbing so tokens stay in
 * this process; the renderer sees progress events and the state.sidecar sees only
 * resolved request auth.
 */
const modelsDevCatalog = new ModelsDevCatalog({
  catalogPath: app.isPackaged
    ? join(process.resourcesPath, "models.dev", "api.json")
    : join(app.getAppPath(), "resources", "models.dev", "api.json"),
});

const vendorOAuth = new VendorOAuth({
  call: <T,>(method: string, params?: unknown): Promise<T> => {
    if (!state.host) throw new Error("host unavailable");
    return state.host.call<T>(method, params);
  },
  emit: (event) => sendToRenderer(IPC.event.providersOauth, event),
  openExternal: async (url) => {
    await safeOpenExternal(url);
  },
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  modelConfigFor: async ({ vendorKey, option }) => {
    await modelsDevCatalog.ensureLoaded();
    const model = modelsDevCatalog.findModel({
      vendorKey,
      baseUrl: option.baseUrl,
      modelId: option.modelId,
    });
    return model
      ? modelConfigFromModelsDev(model, option.baseUrl)
      : genericModelConfig(option.modelId, option.baseUrl);
  },
});

const microphoneLeases = new MicrophoneLeaseRegistry(() => false);
const liveVoice = createLiveCallService({
  getHost: () => state.host,
  getMainWindow: () => state.mainWindow,
  vendorOAuth,
  microphoneLeases,
  getWorkspacePath: currentWorkspacePath,
});

const wallpaperEngine = new WallpaperEngineService(() => {
  sendToRenderer(IPC.event.pluginChanged, { reason: "wallpaper" });
});
const pluginServices = createPluginServices({
  isTurnDispatchable: (id, turn) => activeTurns.get(id) === turn && !state.quitting,
  sessionWrites: { outbox: persistenceOutbox, acquire: id => acquireSessionOperation(id), busy: id => isSessionBusy(id) },
  dataDir, getSidecar: () => state.sidecar,
  logger,
  getMainWindow: () => state.mainWindow,
  getHost: () => state.host,
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale: () => state.updaterLocale,
  getPluginPanelTheme: () => state.pluginPanelTheme,
  getAppearance: () => {
    if (!state.applicationLifecycle) {
      throw new Error("application lifecycle is not initialized");
    }
    return state.applicationLifecycle.resolveAppearance();
  },
  getWorkspacePath: currentWorkspacePath,
  isHostUnavailable,
  resolveAgentRuntimeLaunch: (...args) => {
    if (!state.sessionLaunchRuntime) {
      throw new Error("session launch runtime is not initialized");
    }
    return (
      state.sessionLaunchRuntime.resolveAgentRuntimeLaunch as (
        ...args: any[]
      ) => Promise<any>
    )(...args);
  },
  vendorOAuth,
  agentExtensions,
  wallpaperEngine,
});
const {
  plugins,
  userMcp,
  mcpOAuth,
  pluginScopes,
  sessionProjects,
  emitBrowserState,
  pluginPanels,
  pluginViews,
  browserHost,
  browserPane,
  announceTurnEnded,
  speech,
} = pluginServices;
const pluginScopeCache = new PluginScopeCache(pluginScopes);
const rememberPluginScopes = pluginScopeCache.remember.bind(pluginScopeCache);
const pluginActiveInProject = pluginScopeCache.activeInProject.bind(pluginScopeCache);

const providerCatalogRuntime = createProviderCatalogRuntime({
  getHost: () => state.host,
  modelsDevCatalog,
});
const {
  bindingForModel,
  modelsDevModelFor,
  effectiveSubagentModelConfig,
  enrichProvider,
  enrichProviderList,
  sessionCapabilityContext,
  enrichSession,
  normalizeSettings,
  validateSettingsWrite,
  normalizeThinkingLevel,
  listRuntimeProviders,
} = providerCatalogRuntime;

const createdSessionLaunchRuntime = createSessionLaunchRuntime({
  isAssistantSession: sessionId => assistantController.isAssistantSession(sessionId),
  readAssistantWakeContext: sessionId => assistantController.wakeDecisionContext(sessionId),
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath: currentWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  modelsDevModelFor,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
});
state.sessionLaunchRuntime = createdSessionLaunchRuntime;
const {
  refreshUserMcp,
  activeUserSkills,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  loadUserSkillBody,
  resolveEffectiveCommandShell,
  resolveAgentRuntimeLaunch,
  resolveContextProvider,
} = createdSessionLaunchRuntime;

/**
 * The workspace the window is showing, from the cache Main keeps in sync with
 * every `workspace.get` / open-folder result. Synchronous on purpose: scope
 * filtering runs inside IPC handlers that must not await the state.host.
 */
function currentWorkspacePath(): string | null {
  return (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath ?? null;
}

/** Push a panel event to detached windows and docked views. */
function broadcastPluginPanelEvent(event: string, payload: unknown): void {
  pluginPanels.broadcast(event, payload);
  pluginViews.broadcast(event, payload);
}

function setCurrentWorkspacePath(path: string | null): void {
  if (currentWorkspacePath() === path) return;
  (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = path;
  void liveVoice.workspaceChanged();
  const payload = pluginWorkspaceInfo(path);
  broadcastPluginPanelEvent("workspace:changed", payload);
  plugins.broadcastEvent("workspace:changed", [payload]);
  // The group snapshot starts cold, so this first push can only carry the bare
  // workspace. Fetch the project's folders once and repeat it, so a plugin that
  // was already open sees them without waiting for the next switch; every later
  // switch finds the snapshot warm and broadcasts exactly once (ADR 0263).
  if (knownProjectGroups() === null) {
    void refreshProjectGroups(state.host).then((changed) => {
      if (!changed) return;
      const enriched = pluginWorkspaceInfo(currentWorkspacePath());
      broadcastPluginPanelEvent("workspace:changed", enriched);
      plugins.broadcastEvent("workspace:changed", [enriched]);
    });
  }
}

const notificationSound = createNotificationSoundRuntime({
  dataDir, getHost: () => state.host, getWindow: () => state.mainWindow, getLocale: () => state.updaterLocale,
});
const { nativeNotifications, refreshTaskbarBadge } = createDesktopNotifications({
  getWindow: () => state.mainWindow,
  getHost: () => state.host,
  prepareSound: notificationSound.prepare,
  getViewingSessionId: () => state.notificationViewingSessionId,
  onBadgeError: reason => logger.app("diagnostics", "warn", "taskbar.badge.failed", { data: { reason } }),
  activate: async ({ id, sessionId }) => {
    await ensureWindow();
    const window = state.mainWindow;
    if (!window || window.isDestroyed() || !(await waitForMenuRenderer(window))) return;
    if (window !== state.mainWindow || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    sendToRenderer(IPC.event.notificationActivated, { id, sessionId });
  },
  log: (event, data) => logger.app("diagnostics", event === "notification.unconfirmed" || event.endsWith("failed") ? "warn" : "info", event, { data }),
});

/** Deliver native outcomes independently before forwarding UI events. */
function sendToRenderer(channel: string, payload: unknown) {
  if (channel === IPC.event.notificationChanged) {
    const notification = (payload as { notification?: AppNotification })?.notification;
    if (notification) {
      void refreshTaskbarBadge.observe(notification);
      const notice = taskNotificationNotice(notification, state.updaterLocale);
      if (notice) void nativeNotifications.show(notice);
    }
  }
  state.applicationLifecycle?.traySessions.observeEvent(channel, payload);
  if (channel === IPC.event.pluginChanged) {
    state.applicationLifecycle?.applyNativeThemeSource({
      theme: applicationAppearanceState.appThemePreference,
    });
  }
  if (!IPC_WHITELIST.has(channel)) return;
  const window = state.mainWindow;
  if (
    !window ||
    window.isDestroyed() ||
    window.webContents.isDestroyed()
  ) {
    return;
  }
  try {
    window.webContents.send(channel, payload);
  } catch {
    // The renderer's main frame can be disposed — the window closed while the
    // app keeps running (macOS dock, resident state.tray) or a teardown race where
    // webContents.isDestroyed() has not flipped yet — before the send reaches
    // it. Notifying a gone frame is routine teardown, never an error:
    // supervision must keep running with no window attached.
  }
}




const applicationAppearanceState: ApplicationAppearanceState = {
  get updaterLocale() {
    return state.updaterLocale;
  },
  set updaterLocale(value) {
    state.updaterLocale = value;
  },
  get pluginPanelTheme() {
    return state.pluginPanelTheme;
  },
  set pluginPanelTheme(value) {
    state.pluginPanelTheme = value;
  },
  get appThemePreference() {
    return state.appThemePreference;
  },
  set appThemePreference(value) {
    state.appThemePreference = value;
  },
  get broadcastAppearanceSignature() {
    return state.broadcastAppearanceSignature;
  },
  set broadcastAppearanceSignature(value) {
    state.broadcastAppearanceSignature = value;
  },
  get userMessageColor() {
    return state.userMessageColor;
  },
  set userMessageColor(value) {
    state.userMessageColor = value;
  },
};

state.applicationLifecycle = createApplicationLifecycle({
  getRunningSessionIds: () => activeTurns.keys(),
  state: windowLifecycleState,
  appState: applicationLifecycleState,
  appearanceState: applicationAppearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth: WINDOW_MIN_WIDTH,
  windowMinHeight: WINDOW_MIN_HEIGHT,
  windowBoundsSettleMs: WINDOW_BOUNDS_SETTLE_MS,
  workPanelNativeResizeSettleMs: WORK_PANEL_NATIVE_RESIZE_SETTLE_MS,
  applyWorkPanelReservation,
  markWorkPanelChatResizeActive,
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  classifyDisplayTransition,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher: showPluginLauncherForLifecycle,
  askCloseBehavior: askCloseBehaviorForLifecycle,
  applyCloseBehavior: applyCloseBehaviorForLifecycle,
  browserPane,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes: () => updater.refreshReleaseNotes(),
  applyPluginLauncherShortcut: applyPluginLauncherShortcutForLifecycle,
  applyToggleWindowShortcut: applyToggleWindowShortcutForLifecycle,
  broadcastPluginPanelEvent,
  getHost: () => state.host,
  liveVoice,
});
const {
  applyDevelopmentBranding,
  hasVisibleWindow,
  restoreMainWindow,
  revealMainWindow,
  toggleMainWindow,
  updateTrayMenu,
  createTray,
  resetMenuRendererReady,
  markMenuRendererReady,
  waitForMenuRenderer,
  ensureWindow,
  deliverApplicationMenuCommand,
  dispatchApplicationMenuCommand,
  executeNativeMenuAction,
  dispatchNativeMenuAction,
  applyDeveloperMode,
  applyNativeThemeSource,
  applyApplicationMenuSettings,
  applyAppThemePreference,
  resolveAppearance,
  broadcastAppearance,
  flushPendingApplicationMenuCommands,
} = state.applicationLifecycle;

wirePluginThemeRuntimeServices({
  plugins,
  getHost: () => state.host,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
});

state.closeBehaviorRuntime = createCloseBehaviorRuntime({
  state: windowLifecycleState,
  dataDir,
  getLocale: () => state.updaterLocale,
  createTray,
});
const {
  applyCloseBehavior,
  askCloseBehavior,
  confirmQuitDialog,
} = state.closeBehaviorRuntime;

const createdLauncher = createLauncher({
  state: windowLifecycleState,
  launcherState,
  appState: applicationLifecycleState,
  getHost: () => state.host,
  logger,
  safeOpenExternal,
  toggleMainWindow,
});
state.launcherRuntime = createdLauncher;
const {
  prewarmPluginLauncher,
  showPluginLauncher,
  togglePluginLauncher,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
} = createdLauncher;

/** sessionId → open state.host turn id, for turn bookkeeping across agent events. */
const activeTurns = new Map<string, string>();
/** Plan submission turns end without a task-complete notification. */
const planSubmissionTurnIds = new Set<string>();
/** sessionId → state.host execution id for an approved plan currently dispatched. */
const approvedExecutionIdsBySession = new Map<string, string>();
/** executionId → durable execution turn identity. */
const approvedExecutionTurns = new Map<
  string,
  { sessionId: string; turnId: string }
>();
/** Claimed executions remain tracked even before their durable turn exists. */
const claimedExecutionSessions = new Map<string, string>();
/** Click/start deduplication for approved plan execution. */
const dispatchingApprovedExecutions = new Set<string>();
const startedApprovedExecutions = new Set<string>();
const finishedApprovedExecutions = new Set<string>();
const pendingExecutionFinishes = new Map<
  string,
  { status: PlanExecutionFinishStatus; errorCode?: string }
>();
/** execution ids whose runtime submitted an accepted Goal completion audit. */
const approvedGoalCompletions = new Set<string>();
/** execution ids whose accepted Goal audit is currently being persisted. */
const approvedGoalCompletionWrites = new Map<string, Promise<void>>();
const inFlightExecutionFinishes = new Set<string>();
const planRuntimeState: PlanRuntimeState = {
  get approvedExecutionDrain() {
    return state.approvedExecutionDrain;
  },
  set approvedExecutionDrain(value) {
    state.approvedExecutionDrain = value;
  },
};
/** sessionId → scheduled task_run id awaiting completion. */
const scheduledRunsBySession = new Map<string, string>();
/** Preserve tool metadata until the result is persisted at tool_end. Subagent
 * calls also carry their attribution, which is what lets a permission request
 * name the delegate that asked (ADR 0062). */
const activeToolCalls = new Map<
  string,
  {
    toolName: string;
    args: unknown;
    createdAt: string;
    turnId?: string;
    parentToolCallId?: string;
    agentName?: string;
  }
>();

const sessionCoordination = createSessionCoordination({
  activeTurns,
  getMainWindow: () => state.mainWindow,
  getViewingSessionId: () => state.notificationViewingSessionId,
});
const {
  turnSettlements,
  activeTurnUsages,
  acquireSessionOperation,
  addActiveTurnUsage,
  activeToolCallKey,
  planSubmissionTurnKey,
  waitForTurnSettlement,
  shouldCreateTaskNotification,
  lockAbortReason,
  isTurnDispatchable,
  isSessionBusy,
  isStaleTerminalEvent,
} = sessionCoordination;


const superviseRestart = (kind: "host" | "sidecar"): Promise<void> => {
  if (!state.runtimeLifecycle) {
    return Promise.reject(new Error("runtime lifecycle is not initialized"));
  }
  return state.runtimeLifecycle.superviseRestart(kind);
};

const planUiProbe = createPlanUiProbe({
  getHost: () => state.host,
  getSidecar: () => state.sidecar,
  logger,
});


const collaborationWatchdog = createSessionCollaborationWatchdog({
  onAlert: (alert) => sendToRenderer(IPC.event.sessionCollaborationWatchdog, alert),
});

const sessionCollaboration = createSessionCollaborationService({
  getHost: () => state.host,
  getSidecar: () => state.sidecar,
  getBridge: () => state.agentHostBridge,
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async () => {
    await persistenceOutbox.flush(() => state.host);
    return persistenceOutbox.size() === 0;
  },
  isPluginLoaded: (pluginId) => plugins.listLoaded().some((plugin) => plugin.manifest.id === pluginId),
  isQuitting: () => state.quitting,
  onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  onDispatched: collaborationWatchdog.track,
  onSettled: collaborationWatchdog.untrack,
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
});

const assistantController = createAssistantController({
  generateWake: createAssistantWakeRuntime({
    host: () => state.host,
    sidecar: () => state.sidecar,
    async resolveCurrent(sessionId) {
      const host = state.host, sidecar = state.sidecar;
      if (!host || !sidecar) throw Error("Assistant wake runtime unavailable");
      const { session } = await host.call<{ session?: { id: string; projectPath?: string | null; archivedAt?: string | null } }>("session.get", { id: sessionId, summaryOnly: true });
      if (session?.id !== sessionId || session.projectPath || session.archivedAt) throw Error("Current projectless assistant required");
      const settings = await host.call<{ assistantPersona?: string }>("settings.get");
      const { binding, provider, assistantCoordinator } = await createdSessionLaunchRuntime.resolveSessionModel(sessionId, session, settings);
      if (!assistantCoordinator || host !== state.host || sidecar !== state.sidecar || isSessionBusy(sessionId)) throw Error("Stale assistant wake runtime");
      // Wake has only the selected model's credentials, never subagent bindings.
      sidecar.setVendorAuthBindings(sessionId, provider.authKind === OAUTH_AUTH_KIND ? [{ providerId: provider.id }] : []);
      return { binding, persona: settings.assistantPersona };
    },
    readTasks: async (_host, sessionId): Promise<unknown> => (await assistantController.wakeReadData(sessionId)).tasks,
    readReminders: async (_host, sessionId): Promise<unknown> => (await assistantController.wakeReadData(sessionId)).reminders,
  }),
  wakeGenerated: (sessionId, result) => {
    logger.app("runtime", "info", "Assistant wake accounting", { sessionId,
      data: { accounting: result.accounting, usage: result.usage, error: result.error, failure: normalizeAssistantWakeFailure(result.failure) } });
  },
  wakeDelivered: (sessionId, message) => {
    sendToRenderer(IPC.event.assistantReminderDelivered, { sessionId, message, recovered: true });
    state.agentHostBridge?.publishHostChange("assistant");
  },
  async extractDaily(sessionId, job, signal) {
    const host = state.host;
    if (!host) throw Error("Host unavailable");
    const { session } = await host.call<{ session?: { id: string } }>("session.get", { id: sessionId, summaryOnly: true });
    if (session?.id !== sessionId) throw Error("Missing assistant");
    const settings = await host.call("settings.get");
    const { binding, provider, assistantCoordinator } = await createdSessionLaunchRuntime.resolveSessionModel(sessionId, session, settings);
    signal.throwIfAborted();
    if (!assistantCoordinator || host !== state.host) throw Error("Stale assistant");
    const runtimeProvider = binding as RuntimeProviderConfig;
    return extractDailyProfile(runtimeProvider.authKind === OAUTH_AUTH_KIND
      ? { ...runtimeProvider, resolveAuth: () => vendorOAuth.resolveAuth(provider.id) }
      : runtimeProvider, sessionId, job.day, job.context, signal);
  },
  getLocale: () => state.updaterLocale,
  readReportStatus: (sessionId, messageId) => {
    if (!state.host) throw new Error("Local Host unavailable");
    return readSessionCollaboration(state.host, state.sidecar, sessionId, messageId);
  },
  isSessionBusy,
  getReminderTurn: (sessionId, callId) => assistantReminderTurn(activeTurns.get(sessionId), activeToolCalls.get(activeToolCallKey(sessionId, callId))),
  naturalFollowUpDelivered: (sessionId, message) => {
    sendToRenderer(IPC.event.assistantReminderDelivered, { sessionId, message, recovered: true });
    state.agentHostBridge?.publishHostChange("assistant");
  },
  reminderDelivered: (sessionId, message, recovered) => {
    sendToRenderer(IPC.event.assistantReminderDelivered, { sessionId, message, ...(recovered && { recovered }) });
    state.agentHostBridge?.publishHostChange("assistant");
    if (!recovered && message.role === "assistant" && message.status === "complete") {
      const firstLine = message.content.split("\n")[0]?.trim() || "";
      if (firstLine) {
        const isZh = (state.updaterLocale ?? "").toLowerCase().startsWith("zh");
        const title = firstLine.startsWith("进展汇报")
          ? (isZh ? "个人助手进展汇报" : "Assistant Progress Report")
          : (isZh ? "个人助手提醒" : "Assistant Reminder");
        void nativeNotifications.show({
          id: message.id,
          sessionId,
          kind: "task",
          title,
          body: firstLine.slice(0, 200),
        });
      }
    }
  },
  dataDir, host: () => state.host, available: () => !!state.host && !!state.agentHostBridge && !state.quitting,
  collaboration: sessionCollaboration,
  changed: () => {
    sendToRenderer(IPC.event.assistantTasksChanged, {});
    state.agentHostBridge?.publishHostChange("assistant");
  },
  log: (error) => logger.app("runtime", "warn", "Assistant scheduler", { data: String(error) }),
});

const planRuntime = createPlanRuntime({
  runtimeState,
  planState: planRuntimeState,
  logger,
  sendToRenderer,
  coordination: sessionCoordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  approvedGoalCompletions,
  approvedGoalCompletionWrites,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  onTurnStarted: pluginServices.onTurnStarted,
  announceTurnEnded,
  emitAgentEvent: (envelope) => state.emitAgentEvent(envelope),
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting: () => state.quitting,
  onTurnSettled: assistantController.settle,
  flushPendingMessages: () => persistenceOutbox.flush(() => state.host),
});
const {
  finishTurn,
  finishApprovedExecution,
  dispatchApprovedPlan,
  drainApprovedPlanExecutions,
  dispatchExecutionForProposal,
} = planRuntime;

const eventPersistence = createEventPersistence({
  runtimeState,
  steeringReplies,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  approvedGoalCompletions,
  approvedGoalCompletionWrites,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  turnFinalizations: sessionCoordination.turnFinalizations,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  emitAgentEvent: (envelope) => state.emitAgentEvent(envelope),
});
const { persistAgentEvent } = eventPersistence;

const sidecarRuntime = createSidecarRuntime({
  readPluginModelContext: pluginServices.readPluginModelContext,
  speech,
  assistantReminder: (sessionId, toolCallId, args) => assistantController.reminder(sessionId, toolCallId, args),
  assistantManagementStatus: (sessionId, lookup) => assistantController.managementStatus(sessionId, lookup),
  assistantProposeTask: (sessionId, toolCallId, args) => assistantController.proposeTask(sessionId, toolCallId, args),
  isAssistantSession: sessionId => assistantController.isAssistantSession(sessionId),
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting: () => state.quitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  onAgentEvent: collaborationWatchdog.observeEvent,
});
state.emitAgentEvent = sidecarRuntime.emitAgentEvent;
const { wireSidecar, startSidecar } = sidecarRuntime;

const { wireHost, startHost } = createHostRuntime({
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  pluginActiveInProject,
  sendToRenderer,
  emitAgentEvent: state.emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  dispatchApprovedPlan,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting: () => state.quitting,
});

state.runtimeLifecycle = createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting: () => state.quitting,
  getDisplayLocale: () => applicationAppearanceState.updaterLocale,
});
const { bootHostStatus, runtimeArch, bootBackends } = state.runtimeLifecycle;

function registerIpc() {
  protocol.handle("app-file", createVoiceFileHandler(speech));
  installLiveMicrophonePermissionHandlers({
    targetSession: session.defaultSession,
    getMainWindow: () => state.mainWindow,
    hasReservation: (owner) => liveVoice.hasMicrophoneReservation(owner),
  });
  return registerIpcHandlers({
    bindSessionViewRelease: pluginServices.bindSessionViewRelease,
    onTurnStarted: pluginServices.onTurnStarted,
    observePersistedUserMessage: pluginServices.observePersistedUserMessage,
    composerSuggestion: pluginServices.composerSuggestion,
    visibleSession: pluginServices.visibleSession,
    assistantController,
    drainSessionCollaboration: sessionCollaboration.drain,
    cancelQueuedCollaboration: sessionCollaboration.cancelQueued,
    traySessions: state.applicationLifecycle!.traySessions,
    ipcMain,
    getMainWindow: () => state.mainWindow,
    getHost: () => state.host,
    getSidecar: () => state.sidecar,
    getAgentHostBridge: () => state.agentHostBridge,
    getLanRemote: () => state.lanRemote,
    getLanRemoteError: () => state.lanRemoteError,
    reconfigureLanRemote: async (port: number) => {
      if (state.lanRemoteReconfigure) return state.lanRemoteReconfigure;
      if (!state.agentHostBridge) throw new Error("Agent host is not ready");
      const bridge = state.agentHostBridge;
      const run = (async () => {
        const result = await reconfigureLanRemoteServer({
          dataDir,
          bridge,
          onDevicesChanged: () => sendToRenderer(IPC.event.lanRemoteDevicesChanged, {}),
          log: (level, message, data) => logger.app("runtime", level, message, { data }),
          port,
          current: state.lanRemote,
        });
        state.lanRemote = result.server;
        state.lanRemoteError = result.server ? null : result.error;
        sendToRenderer(IPC.event.lanRemoteDevicesChanged, {});
        if (result.error) throw new Error(result.error);
        return result.server!;
      })();
      state.lanRemoteReconfigure = run;
      try {
        return await run;
      } finally {
        if (state.lanRemoteReconfigure === run) state.lanRemoteReconfigure = null;
      }
    },
    getRelayRemote: () => state.relayRemote,
    getBackendRouter: () => startupState.backendRouter,
    showNativeNotification: nativeNotifications.show,
    chooseNotificationSound: notificationSound.choose,
    previewNotificationSound: notificationSound.preview,
    applyNotificationSound: notificationSound.applySettings,
    stopNotificationSoundPreview: notificationSound.stopPreview,
    dismissNativeInteractiveNotification: nativeNotifications.dismissInteractive,
    getNotificationViewingSessionId: () => state.notificationViewingSessionId,
    setNotificationViewingSessionId: (sessionId: string | null) => {
      state.notificationViewingSessionId = sessionId;
      nativeNotifications.dismissViewedInteractive();
    },
    getPluginLauncherWindow: () => state.pluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
    dataDir,
    userDataDir: app.getPath("userData"),
    activeTurns,
    getTurnFinalization: (id: string, turn: string) => sessionCoordination.turnFinalizations.get(sessionCoordination.planSubmissionTurnKey(id, turn)),
    isTurnDispatchable,
    sessionProjects,
    wallpaperEngine,
    persistenceOutbox,
    logger,
    plugins,
    speech,
    liveVoice,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    stripWinLongPrefix,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    resolveEffectiveCommandShell,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth: () => state.requestedWorkPanelReservation,
    setWorkPanelReservationWidth: (width: number) => {
      state.requestedWorkPanelReservation = width;
    },
    setWorkPanelReservation: (reservation: WorkPanelReservationState) => {
      state.workPanelReservation = reservation;
    },
    getWorkPanelChatWidthSetter: () => state.setWorkPanelChatWidthForWindow,
    applyCloseBehavior,
    getCloseBehavior: () => state.closeBehavior,
    markMenuRendererReady,
    executeNativeMenuAction,
    scheduledRunsBySession,
    isDevelopmentBuild,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    resolveSessionModel: createdSessionLaunchRuntime.resolveSessionModel,
    resolveContextProvider,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent: state.emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale: () => state.updaterLocale,
    getPluginPanelTheme: () => state.pluginPanelTheme,
    isDeveloperMode: () => state.developerMode,
    sendToRenderer,
    refreshTaskbarBadge,
  });
}

// Default hardening for every web contents Electron creates, applied before
// the owning surface can wire its own handlers (which replace these). A new
// window that forgets to set a window-open handler therefore denies popups
// and cannot attach a <webview> instead of inheriting Chromium's defaults.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event, preferences, params) => {
    if (!workPanelSurfaces.authorize(contents, preferences, params)) event.preventDefault();
  });
});


protocol.registerSchemesAsPrivileged([{ scheme: "app-file", privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } }]);

registerApplicationStartup({
  isolatedProfile: !singleInstanceRequired,
  hasSingleInstanceLock,
  state: startupState, mobilePrediction: pluginServices.composerSuggestion.mobilePrediction,
  dataDir,
  logger,
  updater,
  modelsDevCatalog,
  plugins,
  activeTurns,
  isSessionBusy,
  getHost: () => state.host,
  wallpaperEngine,
  getMainWindow: () => state.mainWindow,
  sendToRenderer,
  applyDevelopmentBranding,
  createTray,
  dispatchApplicationMenuCommand,
  dispatchNativeMenuAction,
  prewarmPluginLauncher,
  registerIpc,
  bootBackends: async () => {
    await bootBackends();
    powerMonitor.removeListener("suspend", assistantController.wakeInterrupted);
    powerMonitor.removeListener("resume", assistantController.wakeInterrupted);
    powerMonitor.on("suspend", assistantController.wakeInterrupted);
    powerMonitor.on("resume", assistantController.wakeInterrupted);
    assistantController.start();
  },
  planUiProbe,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  ensureWindow,
  revealMainWindow,
  refreshTaskbarBadge,
  bootHostStatus,
  flushPendingApplicationMenuCommands,
  assistantController,
  invokeSessionCollaboration: sessionCollaboration.invoke,
  onSessionQueueChange: () => {
    void sessionCollaboration.drain().catch((error: unknown) => {
      logger.app("runtime", "warn", "session callback drain failed", { data: String(error) });
    });
  },
});


registerShutdownHandlers({
  stopAssistant: () => {
    powerMonitor.removeListener("suspend", assistantController.wakeInterrupted);
    powerMonitor.removeListener("resume", assistantController.wakeInterrupted);
    collaborationWatchdog.dispose();
    return assistantController.stop();
  },
  hasSingleInstanceLock,
  state: shutdownState,
  drainPendingPersistence: eventPersistence.drainPendingPersistence,
  getHost: () => state.host,
  getSidecar: () => state.sidecar,
  getMcpControl: () => state.mcpControl,
  getLanRemote: () => state.lanRemote,
  getRelayRemote: () => state.relayRemote,
  activeTurns,
  persistenceOutbox,
  wallpaperEngine,
  inflightCheckpointer,
  pluginPanels,
  plugins,
  userMcp,
  mcpOAuth,
  browserPane,
  composerSuggestion: pluginServices.composerSuggestion,
  pluginModelContext: pluginServices.pluginModelContext,
  pluginViews,
  updater,
  logger,
  liveVoice,
  confirmQuitDialog,
});

registerApplicationActivation({
  restoreMainWindow,
  isQuitting: () => state.quitting,
  isApplicationBooted: () => applicationLifecycleState.applicationBooted,
  hasVisibleWindow,
});
