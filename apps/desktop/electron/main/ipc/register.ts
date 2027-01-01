import { registerSessionModelIpc, type SessionModelIpcDependencies } from "./session-model-ipc";
import { join } from "node:path";
import { markLocalUserPrompt } from "../runtime/subagent-continuations";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { dialog } from "electron";
import { createLocalPluginInstaller } from "../services/plugin-local-install";
import { hasTitlePlugin } from "../services/plugin-auto-title";
import { err, ErrorCodes, IPC, ok, type Result } from "@asterdesk/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import { ROUTE_LOCAL, type BackendRouter } from "../remote/backend-router";
import { registerAgentExtensionIpc } from "../agent-extensions-ipc";
import { registerAgentIpc, type AgentIpcDependencies } from "./agent-ipc";
import { registerAppIpc } from "./app-ipc";
import { registerLauncherAppsIpc } from "./launcher-apps-ipc";
import { registerDiagnosticsIpc } from "./diagnostics-ipc";
import { registerMarketIpc } from "./market-ipc";
import { registerMcpIpc } from "./mcp-ipc";
import type { McpOAuthManager } from "../mcp-oauth";
import { searchMcpMarket } from "../mcp-registry-catalog";
import { registerNotificationIpc } from "./notification-ipc";
import { registerNotificationSoundIpc } from "./notification-sound-ipc";
import { registerPluginIpc } from "./plugin-ipc";
import { registerPluginContextCardsIpc } from "./plugin-context-cards-ipc";
import { registerComposerSuggestionIpc } from "./composer-suggestion-ipc";
import { registerAssistantNaturalFollowUpIpc } from "./assistant-natural-follow-up-ipc";
import { registerAssistantWakeIpc } from "./assistant-wake-ipc";
import { registerPluginUiIpc } from "./plugin-ui-ipc";
import { registerWallpaperEngineIpc } from "./wallpaper-engine-ipc";
import { registerProviderIpc } from "./provider-ipc";
import { registerPullsIpc } from "./pulls-ipc";
import { registerScheduledIpc } from "./scheduled-ipc";
import { registerSessionIpc } from "./session-ipc";
import { registerManualContinuationIpc } from "./manual-continuation-ipc";
import { registerSettingsIpc } from "./settings-ipc";
import { registerSkillsIpc } from "./skills-ipc";
import { registerAgentImportIpc } from "./agent-import-ipc";
import { registerRemoteHostIpc } from "./remote-host-ipc";
import { registerLanRemoteIpc } from "./lan-remote-ipc";
import { registerRelayRemoteIpc } from "./relay-remote-ipc";
import { fetchSkillMarketDocument, searchSkillMarket } from "../skill-market-catalog";
import { registerWindowIpc } from "./window-ipc";
import { createComposerTemplateLoader, registerWorkspaceIpc } from "./workspace-ipc";
import { registerComposerIpc } from "./composer-ipc";
import { registerSpeechIpc } from "./speech-ipc";
import { registerLiveVoiceIpc } from "./live-voice-ipc";
import type { LiveCallService } from "../live-voice/call-service";
import type { IpcRegistrar } from "./types";
import type { createAssistantController } from "../services/assistant-controller";
import type { createTraySessions } from "../tray-sessions";
import { readTaskProgressActivation } from "../task-progress-plugin";
import { observeNativeNotificationResolution } from "../native-notification-resolution";

export type RegisterIpcDependencies = Pick<SessionModelIpcDependencies, "resolveSessionModel" | "getTurnFinalization"> & {
  bindSessionViewRelease: (release: (sessionId: string) => void) => void;
  ipcMain: IpcMain;
  onTurnStarted: NonNullable<AgentIpcDependencies["onTurnStarted"]>;
  observePersistedUserMessage: NonNullable<AgentIpcDependencies["observePersistedUserMessage"]>;
  assistantController?: ReturnType<typeof createAssistantController>;
  composerSuggestion: import("../services/composer-suggestion").ComposerSuggestionRelay;
  visibleSession: import("../services/visible-session").VisibleSession;
  liveVoice: LiveCallService;
  getMainWindow: () => BrowserWindow | null;
  getHost: () => HostProcess | null;
  traySessions: ReturnType<typeof createTraySessions>;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  /**
   * Resolves the remote backend router once it exists. Renderer IPC calls whose
   * session is owned by a paired remote host are forwarded through it; every
   * other call — including all internal invokes — runs the local handler
   * unchanged. Null until the router is wired (and in tests).
   */
  getBackendRouter?: () => BackendRouter | null;
  drainSessionCollaboration: () => Promise<void>;
  cancelQueuedCollaboration?: (sessionId: string, messageId: string) => Promise<{ sessionId: string; messageId: string; cancelled: boolean }>;
  getNotificationViewingSessionId: () => string | null;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  dismissNativeInteractiveNotification?: (requestId: string) => void;
  activeUserSubagentDocuments: (...args: any[]) => Promise<any>;
  disabledBuiltinSubagents: () => Promise<string[]>;
  mcpOAuth?: McpOAuthManager;
  [name: string]: any;
};

function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  return fn()
    .then((data) => ok(data))
    .catch((e: any) =>
      err(
        e?.data?.errorCode || e?.errorCode || ErrorCodes.INTERNAL,
        e instanceof Error ? e.message : String(e),
        { retriable: e?.data?.retriable === true, details: e?.data },
      ),
    );
}

export function registerIpcHandlers(dependencies: RegisterIpcDependencies) {
  const {
    ipcMain,
    getMainWindow,
    getHost,
    getSidecar,
    getAgentHostBridge,
    getLanRemote,
    getLanRemoteError,
    reconfigureLanRemote,
    getRelayRemote,
    getBackendRouter,
    getNotificationViewingSessionId,
    setNotificationViewingSessionId,
    getPluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
    dataDir,
    userDataDir,
    activeTurns,
    isTurnDispatchable,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    speech,
    liveVoice,
    wallpaperEngine,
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
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    pluginActiveInProject,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    markMenuRendererReady,
    traySessions,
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
    resolveContextProvider,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale,
    getPluginPanelTheme,
    isDeveloperMode,
    sendToRenderer,
    refreshTaskbarBadge,
  } = dependencies;


  const ipcHandlers = new Map<string, (...args: any[]) => Promise<any>>();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    const handler = async (...args: any[]) => {
      const invokingHost = getHost();
      const result = await fn(...args);
      if (invokingHost === getHost()) {
        observeNativeNotificationResolution(channel, args, result, dependencies.dismissNativeInteractiveNotification);
      }
      traySessions.observeInvoke(channel);
      return result;
    };
    ipcHandlers.set(channel, handler);
    // The interception seam for remote-host routing: a renderer call whose
    // session is owned by a paired remote host is served over RACP-WS; every
    // other call (and every internal invoke, which never reaches this wrapper)
    // runs the existing local handler byte-for-byte unchanged.
    ipcMain.handle(channel, async (_event, ...args) =>
      wrap(async () => {
        const router = getBackendRouter?.();
        if (router) {
          const outcome = await router.route(channel, args);
          if (outcome !== ROUTE_LOCAL) {
            if (router === getBackendRouter?.()) {
              observeNativeNotificationResolution(channel, args, outcome.value, dependencies.dismissNativeInteractiveNotification);
            }
            return outcome.value;
          }
        }
        if (channel === IPC.invoke.agentPrompt) markLocalUserPrompt(args[0]);
        const result = await handler(...args);
        // A continue/retry is an ordinary renderer prompt. Only a positive ACK
        // authorizes this session's restored queue; internal invokes and remote
        // routes deliberately never pass this local-user boundary.
        if (channel === IPC.invoke.agentPrompt) {
          getAgentHostBridge()?.acceptLocalPrompt(args[0], result);
        }
        return result;
      }),
    );
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) =>
      wrap(() => fn(event, ...args)),
    );
  };
  const assertMainWindowSender = (event: IpcMainInvokeEvent): void => {
    if (event.sender.id !== getMainWindow()?.webContents.id) {
      throw Object.assign(new Error("renderer is not the main window"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
  };

  const optionalWorkspaceRoot = async (): Promise<string | null> => {
    const currentHost = getHost();
    if (!currentHost) return null;
    try {
      const result = (await currentHost.call("workspace.get")) as {
        workspace: { path?: string } | null;
      };
      return result.workspace?.path ?? null;
    } catch {
      return null;
    }
  };

  const registrar: IpcRegistrar = {
    ipcMain,
    handle,
    handleWithEvent,
    assertMainWindowSender,
  };

  registerComposerSuggestionIpc(registrar, dependencies.visibleSession, dependencies.composerSuggestion);

  // Deliberately event-only: not installed in the internal/plugin invoke map or RACP.
  const assistant = dependencies.assistantController;
  if (assistant) {
    registerAssistantNaturalFollowUpIpc(registrar, assistant);
    registerAssistantWakeIpc(registrar, assistant);
    for (const [channel, action] of [
      [IPC.invoke.assistantReminder, (input: unknown) => assistant.reminderFromUi(input)],
      [IPC.invoke.assistantSnapshot, () => assistant.snapshot()],
      [IPC.invoke.assistantOpen, (value: any) => assistant.open(value)],
      [IPC.invoke.assistantRestart, (value: any) => assistant.restart(value)],
      [IPC.invoke.assistantCreate, (value: any) => assistant.create(value)],
      [IPC.invoke.assistantControl, (value: any) => assistant.control(value)],
    ] as const) handleWithEvent(channel, async (event, value) => { assertMainWindowSender(event); return action(value); });
  }

  registerAppIpc({
    registrar,
    getHost,
    getPluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
  });
  registerLauncherAppsIpc({ registrar, getPluginLauncherWindow,
    onScanDiagnostics: (count) => logger.app("warn", "launcher application discovery skipped unreadable entries", { count }),
  });
  registerNotificationIpc({
    registrar,
    getHost,
    setViewingSessionId: setNotificationViewingSessionId,
    refreshTaskbarBadge,
    showNativeNotification: dependencies.showNativeNotification,
  });
  registerNotificationSoundIpc({
    registrar,
    choose: dependencies.chooseNotificationSound,
    preview: dependencies.previewNotificationSound,
    stop: dependencies.stopNotificationSoundPreview,
  });
  registerManualContinuationIpc({
    registrar, getHost, getViewingSessionId: getNotificationViewingSessionId,
    drain: dependencies.drainSessionCollaboration,
    onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  });
  registerSessionModelIpc({ registrar, getHost, getSidecar, activeTurns, acquireSessionOperation,
    enrichSession, plugins, isTurnDispatchable, approvedExecutionIdsBySession,
    getTurnFinalization: dependencies.getTurnFinalization, resolveSessionModel: dependencies.resolveSessionModel });
  registerSessionIpc({
    registrar,
    getHost,
    getSidecar,
    dataDir,
    activeTurns,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    stripWinLongPrefix,
    releaseBrowserSession: (sessionId, reason) => browserHost.disposeSession(sessionId, reason),
    releasePluginSession: sessionId => releasePluginViews({ sessionId }),
    cancelQueuedCollaboration: dependencies.cancelQueuedCollaboration,
    getAgentHostBridge: dependencies.getAgentHostBridge,
  });
  registerSettingsIpc({
    registrar,
    applyNotificationSound: dependencies.applyNotificationSound,
    liveVoice,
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
  });
  registerProviderIpc({
    registrar,
    getHost,
    modelsDevCatalog,
    vendorOAuth,
    logger,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    onProviderInvalidated: (providerId) => liveVoice.invalidateProvider(providerId),
  });
  const loadComposerTemplatesCached = createComposerTemplateLoader(logger);
  const composerCommandService = registerComposerIpc({
    registrar,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    activeUserSkills,
    pluginActiveInProject,
    loadComposerTemplatesCached,
  });
  registerWindowIpc({
    setTraySessionPreferences: traySessions.setPreferences,
    registrar,
    getMainWindow,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    markMenuRendererReady,
    executeNativeMenuAction,
  });
  registerPullsIpc({ registrar, getHost });
  registerScheduledIpc({
    registrar,
    getHost,
    scheduledRunsBySession,
  });
  registerWorkspaceIpc({
    registrar,
    getHost,
    getSidecar,
    dataDir,
    isDevelopmentBuild,
    plugins,
    browserHost,
    clipboardHistory,
    persistenceOutbox,
    logger,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    releasePluginProject: projectPath => releasePluginViews({ projectPath }),
    withGitBranch,
    stripWinLongPrefix,
    sendToRenderer,
  });

  registerAgentExtensionIpc({
    handle,
    bridge: agentExtensions,
    window: getMainWindow,
    importRoot: join(dataDir, "plugins", "imported"),
    loadDevPlugin: async (path) => {
      const currentHost = getHost();
      if (!currentHost) throw new Error("host unavailable");
      const loaded = await currentHost.call<{ plugin: any }>("plugins.loadDev", { path });
      await plugins.loadFromPath(path, loaded.plugin?.permissions ?? [], { development: true });
      if (loaded.plugin?.id) plugins.watchDevPlugin(loaded.plugin.id);
      sendToRenderer(IPC.event.pluginChanged, { reason: "importExtension", pluginId: loaded.plugin?.id });
      return loaded;
    },
    runCommand: async (input) => {
      const currentSidecar = getSidecar();
      if (!currentSidecar) throw new Error("agent sidecar unavailable");
      return currentSidecar.call<{ handled: boolean }>("extensions.command.run", input);
    },
  });
  registerAgentIpc({
    registrar,
    getHost,
    getSidecar,
    getAgentHostBridge,
    cancelSessionTools: (sessionId: string, reason?: string) => plugins.cancelSessionTools(sessionId, reason),
    logger,
    vendorOAuth,
    agentExtensions,
    persistenceOutbox,
    dataDir,
    onTurnStarted: dependencies.onTurnStarted,
    observePersistedUserMessage: dependencies.observePersistedUserMessage,
    onOwnerInputAdmitted: sessionId => dependencies.assistantController?.ownerInputAdmitted(sessionId),
    pluginHandlesTitle: path => hasTitlePlugin(plugins, pluginScopes, path),
    scheduledRunsBySession,
    activeTurns,
    isTurnDispatchable,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    resolveContextProvider,
    acquireSessionOperation,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    setNotificationViewingSessionId,
    optionalWorkspaceRoot,
    composerCommandService,
    loadComposerTemplatesCached,
  });

  const { invalidateCardScope, shellSelection } = registerPluginContextCardsIpc({
    clearViewSelections: () => pluginViews.clearSelections(),
    registrar, plugins, currentWorkspacePath, pluginActiveInProject, getUpdaterLocale,
  });
  registerPluginIpc({
    installLocal: createLocalPluginInstaller(getHost, getUpdaterLocale, options => {
      const parent = getMainWindow();
      return parent && !parent.isDestroyed() ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
    }),
    getUpdaterLocale,
    invalidateCardScope,
    registrar,
    getHost,
    plugins,
    agentExtensions,
    browserHost,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    sendToRenderer,
    logger,
    liveVoice,
    refreshTaskProgress: async () => {
      const host = getHost();
      const sidecar = getSidecar();
      if (!host || !sidecar) return;
      await sidecar.call("agent.setTaskProgressEnabled", await readTaskProgressActivation(host));
    },
  });


  registerMcpIpc({
    registrar,
    getHost,
    userMcp,
    oauth: mcpOAuth,
    currentWorkspacePath,
    refreshUserMcp,
    describeError,
    sendToRenderer,
    searchMcpMarket,
  });


  registerSkillsIpc({
    registrar,
    getHost,
    searchSkillMarket,
    fetchSkillMarketDocument,
    optionalWorkspaceRoot,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    stripWinLongPrefix,
    sendToRenderer,
    logger,
  });


  registerAgentImportIpc({
    registrar,
    getHost,
    sendToRenderer,
    refreshUserMcp,
    currentWorkspacePath,
  });


  const releasePluginViews = registerPluginUiIpc({
    shellSelection,
    registrar,
    getHost,
    getPluginLauncherWindow,
    sessionProjects,
    plugins,
    browserHost,
    pluginViews,
    pluginPanels,
    pluginActiveInProject,
    currentWorkspacePath,
    getUpdaterLocale,
    getPluginPanelTheme,
  });
  dependencies.bindSessionViewRelease(sessionId => releasePluginViews({ sessionId }));
  registerWallpaperEngineIpc({ registrar, service: wallpaperEngine });

  registerSpeechIpc({ registrar, speech });
  registerLiveVoiceIpc({ registrar, service: liveVoice, getMainWindow });

  registerRemoteHostIpc({ registrar });
  registerLanRemoteIpc({ registrar, getLanRemote, getLanRemoteError, reconfigureLanRemote, dataDir });
  registerRelayRemoteIpc({ registrar, getRelayRemote });

  registerMarketIpc({
    registrar,
    getHost,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    pluginActiveInProject,
    sendToRenderer,
  });


  registerDiagnosticsIpc({
    registrar,
    dataDir,
    stripWinLongPrefix,
    isDeveloperMode,
    getMainWindow,
  });


  return async (channel: string, args: readonly unknown[] = []) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`IPC channel is not available to external agents: ${channel}`), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return handler(...args);
  };
}
