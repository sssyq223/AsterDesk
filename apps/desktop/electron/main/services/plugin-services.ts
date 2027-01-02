import { sessionObservationScope } from "../plugin-session-observation";
import { createPluginModelContext } from "../runtime/plugin-model-context";
import type { PluginSessionUserMessagePersisted } from "@asterdesk/plugin-sdk";
import { createVisibleSession } from "./visible-session";
import { createPluginProjectLister } from "./plugin-projects";
import { createPluginAutoTitle } from "./plugin-auto-title";
import { createComposerSuggestionRelay } from "./composer-suggestion";
import { createPluginSessionWrites, type SessionWriteCoordination } from "./plugin-session-writes";
import { createPluginRunService } from "./plugin-run-service";
import { dialog, globalShortcut, shell, type BrowserWindow } from "electron";
import { join } from "node:path";
import { isSameBrowserPath } from "../browser-file-target";
import {
  IPC,
  isActiveInProject,
  type ActivationScope,
  type AppSettings,
  type BrowserState,
  type McpServerStatus,
  type ModelBinding,
  type ShortcutPlatform,
  type ThinkingLevel,
} from "@asterdesk/shared";
import type {
  PluginCompleteResult,
  PluginNativeNotificationInput,
  PluginNativeNotificationResult,
  PluginNotificationPermission,
} from "@asterdesk/plugin-sdk";
import { createPluginSessionDirectory } from "./plugin-session-directory";
import {
  asPluginThinkingLevel,
  listReadyPluginModels,
  parsePluginModelKey,
  pluginCompleteContext,
  pluginSessionContextFromSession,
  readPluginModelSession,
} from "../plugin-agent-complete";
import {
  completeOneShot,
  type RuntimeProviderConfig,
} from "@asterdesk/agent-runtime";
import { createFsConsentService } from "../plugin-fs-consent";
import { pluginWorkspaceInfo, projectFolderPaths } from "../workspace-roots";
import { createRemoteWorkspaceFilesReader } from "./plugin-remote-workspace-files";
import { createDesktopConsentService } from "../plugin-desktop-consent";
import { PluginRuntime } from "../plugin-runtime";
import { createPluginSessionProjectResolver, createPluginSessionProjectPathsResolver } from "../plugin-desktop-session-scope";
import { createSpeechService } from "./speech-service";
import { PluginShortcutRegistry } from "../plugin-shortcut-registry";
import { PluginWebSocketRegistry } from "../plugin-websocket";
import { hostGlobalShortcutBindings } from "../bootstrap/launcher";
import { UserMcpRuntime } from "../user-mcp";
import {
  MCP_CALL_TIMEOUT_MS,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_TOOL_DISCOVERY_TIMEOUT_MS,
  McpServerClient,
} from "../plugin-mcp";
import { McpOAuthManager } from "../mcp-oauth";
import { PluginPanelHost } from "../plugin-panel-host";
import { PluginViewHost } from "../plugin-view-host";
import { createPluginViewBridge } from "../plugin-view-bridge";
import { BrowserPane } from "../browser-view";
import { BrowserHost, BROWSER_PLUGIN_ID, BROWSER_VIEW_ID } from "../browser-host";
import { createBrowserElementPickChannels } from "../browser-element-pick-channels";
import { deliverBrowserElement } from "../browser-element-delivery";
import { createBrowserMuteControl } from "../browser-mute-control";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { ClipboardHistory } from "../clipboard-history";
import type { TurnEndedPayload } from "../runtime/session-coordination";
import { resolveBuiltinPluginsDirs, type HostProcess } from "../host-process";
import type { AgentSidecar } from "../agent-sidecar";
import type { Logger } from "../logger";
import type { PluginAppearance } from "../../shared/plugin-panel-chrome";
import type { WallpaperEngineService } from "../wallpaper-engine";

export type PluginServicesDependencies = {
  sessionWrites: SessionWriteCoordination;
  isTurnDispatchable: (sessionId: string, turnId: string) => boolean;
  dataDir: string;
  logger: Logger;
  getMainWindow: () => BrowserWindow | null;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  sendToRenderer: (channel: string, payload: unknown) => void;
  safeOpenExternal: (rawUrl: unknown) => Promise<void>;
  stripWinLongPrefix: (path: string) => string;
  clipboardHistory: ClipboardHistory;
  getPluginNotificationPermission: () => PluginNotificationPermission;
  requestPluginNotificationPermission: () => Promise<PluginNotificationPermission>;
  showPluginNativeNotification: (input: PluginNativeNotificationInput) => Promise<PluginNativeNotificationResult>;
  getUpdaterLocale: () => string;
  getPluginPanelTheme: () => "light" | "dark";
  getAppearance: () => PluginAppearance;
  getWorkspacePath: () => string | null;
  isHostUnavailable: (error: unknown) => boolean;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  vendorOAuth: VendorOAuth;
  agentExtensions: AgentExtensionBridge;
  wallpaperEngine: WallpaperEngineService;
};

export function createPluginServices({
  sessionWrites,
  isTurnDispatchable,
  dataDir,
  logger,
  getMainWindow,
  getHost,
  getSidecar,
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale,
  getPluginPanelTheme,
  getAppearance,
  getWorkspacePath,
  isHostUnavailable,
  resolveAgentRuntimeLaunch,
  vendorOAuth,
  agentExtensions,
  wallpaperEngine,
}: PluginServicesDependencies) {
  const pluginPanels = new PluginPanelHost(
    async (pluginId, channel, payload, context) =>
      browserElementPicks.invoke(pluginId, channel, payload, context?.senderIsMainFrame ? context.senderId : undefined) ??
      plugins.invokePanelBridge(pluginId, channel, payload, context),
    // A panel reaching for an undeclared host is the shape an exfiltration
    // attempt takes, so it is logged like a denied API call rather than dropped
    // silently in the network layer.
    ({ pluginId, url }) => {
      logger.app("plugin", "warn", "plugin.api", {
        pluginId,
        code: "PERMISSION_DENIED",
        data: { api: "panel.egress", ok: false, url, ts: Date.now() },
      });
    },
    (pluginId, channel, error) => {
      logger.app("plugin", "warn", "plugin.panel.bridge", {
        pluginId,
        code: (error as { code?: string })?.code ?? "PANEL_BRIDGE_FAILED",
        data: { channel, error: String(error) },
      });
    },
    wallpaperEngine,
  );
  const callPluginSessionHost = async (
    method: string,
    pluginId: string,
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!getHost()) {
      throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    }
    const result = await getHost()!.call(method, { ...input, pluginId });
    const changed =
      (method === "plugin.session.import" &&
        (result as { imported?: unknown })?.imported === true) ||
      (method === "plugin.session.importBatch" &&
        Number((result as { imported?: unknown })?.imported ?? 0) > 0);
    if (changed) {
      sendToRenderer(IPC.event.sessionsChanged, { reason: method, pluginId });
    }
    return result;
  };
  const callPluginProjectHost = async (
    pluginId: string,
    input: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!getHost()) {
      throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
    }
    const result = await getHost()!.call<{
      project?: { id?: number; path?: string; name?: string };
    }>("projects.create", { ...input, pluginId });
    const project = result.project;
    if (!project || typeof project.id !== "number" || !project.path || !project.name) {
      throw Object.assign(new Error("invalid project response"), { code: "INTERNAL" });
    }
    return { projectId: project.id, path: project.path, name: project.name };
  };
  /**
   * System-wide accelerators for plugins. Electron's `globalShortcut` is the
   * same registration API the app's own shortcuts use, so a plugin binding
   * conflicts with the host instead of fighting it, and the registry owns
   * every release path.
   */
  const shortcutPlatform: ShortcutPlatform =
    process.platform === "darwin"
      ? "darwin"
      : process.platform === "win32"
        ? "win32"
        : "linux";
  const pluginShortcuts = new PluginShortcutRegistry({
    platform: shortcutPlatform,
    // The launcher owns the app's own global accelerators; asking it what it
    // currently holds keeps a rebound accelerator available to plugins instead
    // of blocking the shipped default forever.
    hostBindings: hostGlobalShortcutBindings,
    register: (accelerator, handler) => globalShortcut.register(accelerator, handler),
    unregister: (accelerator) => {
      globalShortcut.unregister(accelerator);
    },
    // Late-bound: the runtime is constructed just below, and a trigger can
    // only arrive once the app is running and a plugin holds a shortcut.
    onTrigger: (entry) => {
      void plugins.triggerPluginShortcut(entry);
    },
    onRefused: (info) =>
      logger.app("plugin", "warn", "plugin global shortcut refused", { data: info }),
  });
  /**
   * Real-time sockets for plugins. The transport is `ws`, wrapped by a registry
   * that owns the budget, the bounds, and the release path; events are routed
   * to the owning plugin's process only.
   */
  const pluginSockets = new PluginWebSocketRegistry({
    onEvent: (pluginId, event) => plugins.deliverSocketEvent(pluginId, event),
  });
  let releaseViews = (sessionId: string) => pluginViews.closeContext({ sessionId });
  const plugins: PluginRuntime = new PluginRuntime({
    pluginShortcuts,
    pluginSockets,
    getWorkspacePath: () => {
      // Filled after host boots; temporary stub until services rebinding.
      return null;
    },
    showToast: (message) => sendToRenderer(IPC.event.toast, { message }),
    notify: (input) =>
      sendToRenderer(IPC.event.toast, {
        message: `${input.title}${input.body ? `: ${input.body}` : ""}`,
      }),
    getNotificationPermission: getPluginNotificationPermission,
    requestNotificationPermission: requestPluginNotificationPermission,
    showNativeNotification: showPluginNativeNotification,
    openExternal: async (url) => {
      await safeOpenExternal(url);
    },
    openPath: async (fullPath) => {
      const error = await shell.openPath(stripWinLongPrefix(fullPath));
      if (error) throw new Error(error);
    },
    revealPath: async (fullPath) => {
      shell.showItemInFolder(stripWinLongPrefix(fullPath));
    },
    readClipboard: async () => {
      const { clipboard } = await import("electron");
      return clipboard.readText();
    },
    writeClipboard: async (value) => {
      const { clipboard } = await import("electron");
      clipboard.writeText(value);
      clipboardHistory.recordText(value);
    },
    readClipboardHistory: async () => clipboardHistory.getHistory(),
    getLocale: () => getUpdaterLocale(),
    getAppearance: () => getAppearance(),
    wallpapers: {
      register: (pluginId, catalog) => wallpaperEngine.register(pluginId, catalog),
      list: () => wallpaperEngine.list(),
      select: (pluginId, id) => wallpaperEngine.select(id ? `${pluginId}:${id}` : null),
      clear: (pluginId) => wallpaperEngine.unregister(pluginId),
    },
    openPanel: async (request) => {
      await pluginPanels.open({
        ...request,
        locale: getUpdaterLocale(),
        theme: getPluginPanelTheme(),
      });
    },
    closePanel: async (pluginId, surface) => {
      await pluginPanels.close(pluginId, surface);
    },
    // `net.fetch` is deliberately not overridden here: the runtime's own
    // implementation follows redirects by hand and re-checks the manifest
    // egress allowlist before every hop. A plain `fetch` service would let an
    // allowlisted host 30x the request straight out to an undeclared one.
    audit: (entry) => {
      logger.app("plugin", "info", "plugin.api", entry);
    },
    // A file access the manifest did not cover is decided by the user, natively
    // and synchronously: the plugin's call is still waiting on the answer, so
    // there is no window in which the access happens before consent.
    confirmFsAccess: createFsConsentService({
      getWindow: () => getMainWindow(),
      getLocale: () => getUpdaterLocale(),
    }),
    // A dangerous desktop operation (session delete, permission-mode change,
    // tool approval) requested by a plugin is decided by the user in a native
    // dialog that names the catalog operation, never plugin-authored text.
    confirmDesktopControl: createDesktopConsentService({
      getWindow: () => getMainWindow(),
      getLocale: () => getUpdaterLocale(),
    }),
    // The OS trash is what makes a plugin delete recoverable, and it is the
    // reason none of the user's data is copied anywhere by us.
    trashItem: async (fullPath) => {
      await shell.trashItem(fullPath);
    },
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog({
        properties: ["openDirectory"],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return result.filePaths[0];
    },
    // Refused under every root and grant: the data directory holds provider keys
    // and the session store, and a plugin reaching it would undo every other
    // limit on this list.
    protectedPaths: () => [dataDir],
    listModels: async () => {
      // Same D080 degrade as skills/MCP/subagent catalog reads: a dead
      // transport is expected during shutdown and supervised restarts.
      const host = getHost();
      if (!host?.isAvailable()) return [];
      try {
        const [listed, settings] = await Promise.all([
          host.call<{ providers: Array<{
            id: string;
            name: string;
            enabled?: boolean;
            hasSecret?: boolean;
            hasOauth?: boolean;
            authKind?: string;
            supportsReasoning?: boolean;
            supportedThinkingLevels?: ThinkingLevel[];
            defaultModelId?: string;
            models?: ModelBinding[];
          }> }>("providers.list", { includeDisabled: false }),
          host.call<AppSettings>("settings.get"),
        ]);
        return listReadyPluginModels(listed.providers ?? [], settings);
      } catch (error) {
        if (!isHostUnavailable(error)) throw error;
        return [];
      }
    },
    getSessionContext: async (sessionId, stripToolName) => {
      if (!getHost()) {
        throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
      }
      const session = await readPluginModelSession(getHost()!, sessionId, true);
      return pluginSessionContextFromSession(sessionId, session, stripToolName);
    },
    session: {
      list: (pluginId, input) => callPluginSessionHost("plugin.session.list", pluginId, input),
      get: (pluginId, input) => callPluginSessionHost("plugin.session.get", pluginId, input),
      listMessages: (pluginId, input) =>
        callPluginSessionHost("plugin.session.listMessages", pluginId, input),
      import: (pluginId, input) => callPluginSessionHost("plugin.session.import", pluginId, input),
      importBatch: (pluginId, input) =>
        callPluginSessionHost("plugin.session.importBatch", pluginId, input),
      ...createPluginSessionWrites({
        ...sessionWrites, getHost, getSidecar,
        notify: event => sendToRenderer(IPC.event.sessionsChanged, event),
        cleanupFailed: sessionId => logger.app("session", "warn", "Plugin session context cleanup failed", { sessionId }),
        invalidate(sessionId, deleted) {
          composerSuggestion.invalidateSession(sessionId);
          if (!deleted) return;
          modelContext.release(sessionId);
          sessionProjects.delete(sessionId);
          if (visibleSession.snapshot()?.sessionId === sessionId) visibleSession.set(null);
          releaseViews(sessionId);
          browserHost.disposeSession(sessionId);
        },
      }),
    },
    project: {
      create: (pluginId, input) => callPluginProjectHost(pluginId, input),
    },
    // Read-only usage facts: the same host-owned session transport, no
    // mutation, so no `sessionsChanged` fan-out (callPluginSessionHost only
    // announces the mutating methods).
    usage: {
      listTurns: (pluginId, input) =>
        callPluginSessionHost("plugin.usage.listTurns", pluginId, input),
    },
    run: createPluginRunService({ getHost, resolveAgentRuntimeLaunch, vendorOAuth }).run,
    complete: async (input): Promise<PluginCompleteResult> => {
      if (!getHost()) {
        throw Object.assign(new Error("host unavailable"), { code: "UNSUPPORTED" });
      }
      const parsed = parsePluginModelKey(input.modelKey);
      if (!parsed) {
        throw Object.assign(new Error("modelKey must be providerId/modelId"), {
          code: "INVALID_ARGUMENT",
        });
      }
      const thinkingLevel = asPluginThinkingLevel(input.thinkingLevel);
      const settings = await getHost()!.call<any>("settings.get");
      const launchSessionId = input.sessionId || `plugin-complete:${crypto.randomUUID()}`;
      const session = input.sessionId
        ? await readPluginModelSession(getHost()!, input.sessionId, input.includeSessionContext === true)
        : {};
      const launch = await resolveAgentRuntimeLaunch(launchSessionId, session ?? {}, settings, {
        mode: "agent",
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        thinkingLevel,
      });
      const runtimeProvider = {
        ...launch.sidecarParams.provider,
        ...(launch.sidecarParams.provider.authKind === OAUTH_AUTH_KIND
          ? { resolveAuth: () => vendorOAuth.resolveAuth(launch.providerId) }
          : {}),
      } as RuntimeProviderConfig;
      const sessionContext = input.includeSessionContext
        ? pluginSessionContextFromSession(
            String(input.sessionId ?? ""),
            session,
            input.stripToolName,
          )
        : undefined;
      const context = pluginCompleteContext({
        modelKey: input.modelKey,
        thinkingLevel: input.thinkingLevel,
        system: input.system,
        messages: input.messages,
        includeSessionContext: input.includeSessionContext,
        sessionContext,
      });
      const result = await completeOneShot(
        runtimeProvider,
        context,
        launch.sidecarParams.thinkingLevel,
        {
          signal: input.signal,
          sessionId: launchSessionId,
          // Spec 07-plugins/03-plugin-api.md: empty model output answers the
          // plugin with INVALID_ARGUMENT, not the runtime's internal code.
          emptyErrorCode: "INVALID_ARGUMENT",
          emptyErrorMessage: "The model returned no text.",
        },
      );
      return {
        text: result.text,
        modelKey: `${launch.providerId}/${launch.modelId}`,
        thinkingLevel: launch.sidecarParams.thinkingLevel,
        usage: result.usage,
      };
    },
    // A plugin host process dying is contained: contributions are already
    // deregistered by the runtime, we only have to tell the user and the UI.
    onPluginCrash: ({ pluginId, exitCode }) => {
      logger.app("plugin", "error", "plugin host process crashed", {
        pluginId,
        code: "PLUGIN_CRASHED",
        data: { exitCode },
      });
      // No toast here: the runtime already raised one through `showToast` on the
      // same code path, and a second identical message reads as two failures.
      // The view's page outlived the process behind its bridge, so it is a dead
      // surface. Drop it; the renderer re-opens it on the pluginChanged event if
      // the tab is still active and the plugin came back.
      composerSuggestion.clearPlugin(pluginId);
      pluginViews.closePlugin(pluginId);
      if (pluginId === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "crash", pluginId });
    },
    // Supervision state is UI-only: the runtime owns restarts, the renderer just
    // reflects what happened.
    onServiceChange: (status) => {
      logger.app("plugin", "info", "plugin.service", {
        pluginId: status.pluginId,
        data: { serviceId: status.serviceId, state: status.state, restarts: status.restarts },
      });
      sendToRenderer(IPC.event.pluginChanged,{
        reason: "service",
        pluginId: status.pluginId,
      });
    },
    // Automatic reload success is diagnostic-only; failures need user attention.
    onPluginReloaded: ({ pluginId, name, ok, message }) => {
      logger.app("plugin", ok ? "info" : "error", "development plugin reloaded", {
        pluginId,
        data: { ok, message },
      });
      if (!ok) {
        sendToRenderer(IPC.event.toast, {
          message: `Reload failed: ${name} — ${message ?? ""}`,
        });
      }
      // Views were loaded from the previous revision of the plugin's files.
      pluginViews.closePlugin(pluginId);
      if (pluginId === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "reload", pluginId });
    },
  });
  let userMcp: UserMcpRuntime;
  const mcpOAuth: McpOAuthManager = new McpOAuthManager({
    call: async (method, params) => {
      const h = getHost();
      if (!h) throw new Error("host unavailable");
      return h.call(method, params);
    },
    emit: (event) => sendToRenderer(IPC.event.mcpOauth, event),
    openExternal: (url) => safeOpenExternal(url),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
    onAuthorized: async (serverId, record): Promise<McpServerStatus> => {
      const existed = userMcp.listRecords().some((item) => item.id === serverId);
      if (record && !existed) {
        userMcp.setRecords([...userMcp.listRecords(), record]);
      }
      userMcp.invalidate(serverId);
      const status: McpServerStatus = await userMcp.test(serverId);
      if (!existed) {
        userMcp.invalidate(serverId);
        userMcp.setRecords(userMcp.listRecords().filter((item) => item.id !== serverId));
      }
      sendToRenderer(IPC.event.pluginChanged, { reason: "mcp", pluginId: serverId });
      return status;
    },
  });
  userMcp = new UserMcpRuntime({
    createClient: (config) => new McpServerClient(config),
    oauth: mcpOAuth,
    connectTimeoutMs: MCP_CONNECT_TIMEOUT_MS,
    callTimeoutMs: MCP_CALL_TIMEOUT_MS,
    discoveryTimeoutMs: MCP_TOOL_DISCOVERY_TIMEOUT_MS,
    audit: (entry) => logger.app("plugin", "info", "mcp.api", entry),
    log: (level, message, data) => logger.app("plugin", level, message, { data }),
  });
  /**
   * Activation scopes for the loaded plugins, keyed by plugin id.
   *
   * host-core is the source of truth; this cache exists because scope has to be
   * consulted on every session assembly and every tool dispatch, which are hot
   * paths that must not wait on an RPC round trip. It is refreshed whenever the
   * plugin list is read.
   */
  const pluginScopes = new Map<string, ActivationScope>();
  /**
   * Project path per live session, so a tool dispatch can be scope-checked
   * without asking host-core which project the session belongs to. Two windows
   * can hold sessions on different projects, so this cannot be a single value.
   */
  const sessionProjects = new Map<string, string | null>();
  const modelContext = createPluginModelContext({
    isDispatchable: isTurnDispatchable,
    projectFor: id => sessionProjects.get(id),
    inProject: (id, project) => !!pluginScopes.get(id) && isActiveInProject({ enabled: true, scope: pluginScopes.get(id) }, project),
    providers: inScope => plugins.modelContextProviders(inScope),
    onFailure: pluginId => logger.app("plugin", "warn", "Plugin model context unavailable", { pluginId }),
  });
  const emitBrowserState = (state: BrowserState) => {
    sendToRenderer(IPC.event.browserState, state);
    // Renderer stores all named tab states, but the singleton plugin chrome
    // must only paint the visible tab, not a background agent's late event.
    if (!state.tabId || browserHost.isChromeTab(state.tabId)) {
      pluginPanels.broadcast("browser:state", state);
      pluginViews.broadcast("browser:state", state);
    }
  };
  /**
   * Tell the plugin surfaces that a host turn reached a terminal state. The
   * three surfaces are independent: a failure to reach one of them must not
   * suppress the other two, and inside each one an unreachable recipient is
   * skipped by the host that owns the fan-out.
   *
   * Delivery is best-effort by contract — no acknowledgement, no replay, and no
   * guarantee for a plugin that is loading, crashed or unloaded right now.
   */
  const announceTurnEnded = (payload: TurnEndedPayload): void => {
    visibleSession.turnEnded(payload.sessionId, payload.turnId);
    modelContext.end(payload.sessionId, payload.turnId);
    try {
      plugins.broadcastEvent("session:turnEnded", [payload]);
    } catch (error) {
      logger.app("plugin", "warn", "turnEnded plugin broadcast failed", {
        sessionId: payload.sessionId,
        data: String(error),
      });
    }
    try {
      pluginPanels.broadcast("session:turnEnded", payload);
    } catch (error) {
      logger.app("plugin", "warn", "turnEnded panel broadcast failed", {
        sessionId: payload.sessionId,
        data: String(error),
      });
    }
    try {
      pluginViews.broadcast("session:turnEnded", payload);
    } catch (error) {
      logger.app("plugin", "warn", "turnEnded view broadcast failed", {
        sessionId: payload.sessionId,
        data: String(error),
      });
    }
  };
  const browserPane = new BrowserPane(emitBrowserState);
  const pluginViews = new PluginViewHost(({ pluginId, url }) => {
    logger.app("plugin", "warn", "plugin.api", {
      pluginId,
      code: "PERMISSION_DENIED",
      data: { api: "view.egress", ok: false, url, ts: Date.now() },
    });
  });
  pluginPanels.addSenderResolver((senderId) => pluginViews.pluginIdForSender(senderId));
  const browserHost = new BrowserHost({
    pane: browserPane,
    onRevealView: (sessionId, tabId) => sendToRenderer(IPC.event.browserPreview, { sessionId, tabId, reveal: true }),
    isPluginLoaded: (pluginId) => Boolean(plugins.getLoaded(pluginId)),
    getFileRoots: async (sessionId) => {
      const scratch = join(dataDir, "scratch");
      const workspaceRoots = (path: string | null) => {
        if (!path) return [];
        const group = projectFolderPaths(path);
        // Project grouping also compares UI spellings case-insensitively. Only
        // expand the group if it actually contains this bound platform path.
        const bound = group.some((root) => isSameBrowserPath(path, root)) ? group : [path];
        return bound.map((path) => ({ path, exclude: scratch }));
      };
      if (sessionId === undefined) return workspaceRoots(getWorkspacePath());
      // Remote/native-Pi session identifiers are valid browser owners but
      // cannot be local scratch directory names.
      if (!/^[a-z0-9_-]+$/i.test(sessionId)) return [];
      const host = getHost();
      if (!host) throw new Error("Browser session host is unavailable");
      const res = await host.call<{ session: { id: string; projectPath?: string | null } | null }>("session.get", { id: sessionId, summaryOnly: true });
      if (!res?.session) return [];
      if (res.session.id !== sessionId) throw new Error("Browser session lookup returned a different owner");
      // A path-less session only gets its own scratch directory. Project
      // sessions search their bound folders first, never the visible project.
      return [
        ...workspaceRoots(res.session.projectPath?.trim() || null),
        { path: join(scratch, res.session.id), anchor: dataDir },
      ];
    },
    onNavigationError: (error, phase) => logger.app("plugin", "warn", "Browser navigation issue", {
      data: { phase, errorType: error instanceof Error ? error.name : typeof error },
    }),
    onState: emitBrowserState,
    onNavigate: (sessionId, location) => {
      if (!sessionId) return;
      // Reuse the existing browser-preview channel so an agent navigation
      // opens a location-keyed work-panel tab. Renderer-originated address-bar
      // navigation opts out below, preventing an event loop.
      sendToRenderer(IPC.event.browserPreview, { sessionId, url: location });
    },
  });
  pluginViews.onSurface = (surface) => {
    browserHost.setChromeSurface(surface);
  };
  const visibleSession = createVisibleSession(getHost, (pluginId, projectPath) =>
    isActiveInProject({ enabled: true, scope: pluginScopes.get(pluginId) }, projectPath), isTurnDispatchable);
  visibleSession.onChange(() => {
    void plugins.announceSessionActivated().catch(() => {
      logger.app("plugin", "warn", "Session activation delivery failed");
    });
  });
  const getActiveDirectory = createPluginSessionDirectory({
    dataDir, getHost, pluginSession: visibleSession,
    pluginActiveInProject: (pluginId, projectPath) => pluginScopes.has(pluginId) &&
      isActiveInProject({ enabled: true, scope: pluginScopes.get(pluginId) }, projectPath),
  });
  const composerSuggestion = createComposerSuggestionRelay({
    sendToRenderer,
    getActiveSession: visibleSession.snapshot,
    canSuggest: async (id) => pluginScopes.has(id) && !!await visibleSession.getActive(id) && pluginScopes.has(id),
    bindRetained: async (id, target) => {
      if (!pluginScopes.has(id)) return null;
      const check = await visibleSession.bindSuggestion(id, target);
      if (!check || !pluginScopes.has(id)) return null;
      return async () => pluginScopes.has(id) && await check() && pluginScopes.has(id);
    },
    canRestorePrediction: () => plugins.canRestorePrediction(),
    log: (message, data) => logger.app("plugin", "warn", message, { data }),
  });
  const [builtinRoot] = resolveBuiltinPluginsDirs();
  const browserHtml = builtinRoot && join(builtinRoot, BROWSER_PLUGIN_ID, "views", "browser.html");
  const canPickElement = (senderId: number) => {
    const loaded = plugins.getLoaded(BROWSER_PLUGIN_ID);
    const selected = visibleSession.snapshot();
    return Boolean(browserHtml && selected && selected.sessionId === browserHost.getContext().sessionId &&
      loaded && !loaded.disposing && !loaded.development && loaded.permissions.has("browser.cdp") &&
      loaded.permissions.has("ui.view") && pluginScopes.has(BROWSER_PLUGIN_ID) &&
      isActiveInProject({ enabled: true, scope: pluginScopes.get(BROWSER_PLUGIN_ID) }, getWorkspacePath()) &&
      pluginViews.isVisibleViewSender(senderId, BROWSER_PLUGIN_ID, BROWSER_VIEW_ID, undefined, browserHtml));
  };
  const browserElementPicks = createBrowserElementPickChannels({
    host: () => browserHost,
    canUseBrowser: canPickElement,
    report: (request, ready) => pluginViews.broadcast("browser:pickReady", { request, ready }, canPickElement),
    publish: async (attachment, signal, current) => {
      const selected = await visibleSession.getActive(BROWSER_PLUGIN_ID);
      const window = getMainWindow();
      const canCommit = () => current() && window === getMainWindow() && selected === visibleSession.snapshot();
      if (!window || selected?.sessionId !== attachment.sessionId || signal.aborted || !canCommit()) return false;
      if (!await deliverBrowserElement(window, attachment, signal, dataDir, canCommit)) return false;
      if (!window.isDestroyed() && !window.webContents.isDestroyed() && canCommit()) window.webContents.focus();
      return true;
    },
  });
  pluginPanels.setViewBridge(createPluginViewBridge({
    plugins, pluginViews, pluginPanels, visibleSession, getHost,
    currentWorkspacePath: getWorkspacePath,
    pluginActiveInProject: (pluginId, projectPath) => pluginScopes.has(pluginId) &&
      isActiveInProject({ enabled: true, scope: pluginScopes.get(pluginId) }, projectPath),
    layout: request => sendToRenderer(IPC.event.pluginViewLayout, request),
  }));
  const onTurnStarted = (sessionId: string, turnId: string) => {
    modelContext.end(sessionId);
    visibleSession.turnStarted(sessionId, turnId);
    composerSuggestion.noteTurnStarted(sessionId, turnId);
    plugins.broadcastEvent("session:turnStarted", [{ sessionId, turnId }]);
  };
  const observePersistedUserMessage = (payload: PluginSessionUserMessagePersisted) => {
    plugins.broadcastEvent("session:userMessagePersisted", [payload]);
  };
  plugins.setServices({
    artifacts: {
      getHost, getWorkspacePath, scopes: pluginScopes, views: pluginViews, panels: pluginPanels,
      reveal: path => shell.showItemInFolder(stripWinLongPrefix(path)),
      chooseCopy: async defaultPath => {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) return undefined;
        const result = await dialog.showSaveDialog(window, { defaultPath });
        return result.canceled ? undefined : result.filePath;
      },
    },
    autoTitle: createPluginAutoTitle({
      ...sessionWrites, getHost, scopes: pluginScopes,
      notify: event => sendToRenderer(IPC.event.sessionsChanged, event),
    }),
    listProjects: createPluginProjectLister(getHost, pluginScopes, method =>
      logger.app("plugin", "warn", "Plugin project metadata unavailable", { data: { method } })),
    isPluginGloballyActive: pluginId => pluginScopes.get(pluginId)?.mode === "global",
    canObserveSession: sessionObservationScope(sessionProjects, pluginScopes),
    visibleSession,
    canRevealView: (pluginId, runtimeId, sessionId, senderId) => pluginScopes.has(pluginId) &&
      (senderId === undefined || pluginPanels.ownsPanelSender(senderId, pluginId) ||
        pluginViews.matchesSessionSender(senderId, pluginId, runtimeId, sessionId, getWorkspacePath())),
    revealView: ({ pluginId, viewId, sessionId, location }) =>
      sendToRenderer(IPC.event.pluginViewReveal, { pluginId, viewId, sessionId, ...(location ? { location } : {}) }),
    predictionTarget: composerSuggestion.predictionTarget,
    tabPredictionPath: builtinRoot ? join(builtinRoot, "pi.tab-prediction") : undefined,
    predictNextMessage: async (input) => {
      const sidecar = getSidecar();
      if (!sidecar) return { text: "" };
      const reply = await sidecar.call<{ text: string }>("agent.predictNextMessage", input);
      return sidecar === getSidecar() ? reply : { text: "" };
    },
    isPluginActiveInProject: (pluginId) =>
      isActiveInProject({ enabled: true, scope: pluginScopes.get(pluginId) }, getWorkspacePath()),
    composerTargets: composerSuggestion.targets,
    suggestComposer: async (offer) => {
      // Only the bundled path can emit a persistent offer. Its session and
      // project have just been authorized by the runtime, not by the visible tab.
      if (offer.ttlMs === null) return composerSuggestion.offer(offer);
      const owner = plugins.getLoaded(offer.pluginId);
      const target = visibleSession.snapshot();
      if (!owner || !target || target.sessionId !== offer.sessionId ||
          !await visibleSession.getActive(offer.pluginId) || visibleSession.snapshot() !== target ||
          plugins.getLoaded(offer.pluginId) !== owner || owner.disposing) {
        return { shown: false, reason: "session-not-visible" };
      }
      return composerSuggestion.offer(offer);
    },
    clearComposerSuggestion: composerSuggestion.clearSuggestion,
    /**
     * The richer workspace payload, so `pi.workspace.get` and the
     * `workspace:changed` event both expose the open project's folder roots
     * (ADR 0263) instead of the bare primary path.
     */
    getWorkspaceInfo: (workspacePath) => pluginWorkspaceInfo(
      workspacePath === undefined ? getWorkspacePath() : workspacePath,
    ),
    readRemoteWorkspaceFiles: createRemoteWorkspaceFilesReader(),
    /**
     * The project each live session belongs to, so an fs call made by one
     * session's tool follows that session instead of whichever project the
     * window happens to be showing (ADR 0016, D093). Cold for a session whose
     * runtime has not launched yet, which falls back to the visible workspace.
     */
    getWorkspacePathForSession: (sessionId) => sessionProjects.get(sessionId) ?? null,
    resolveSessionProjectPath: createPluginSessionProjectResolver(getHost),
    resolveSessionProjectPaths: createPluginSessionProjectPathsResolver(getHost),
    pluginActiveInProject: (pluginId, projectPath) =>
      isActiveInProject({ enabled: true, scope: pluginScopes.get(pluginId) }, projectPath),
    agentExtensionsChanged: () =>
      sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
    getActiveDirectory,
    openInBrowser: async (fullPath, sessionId, assertCurrent) => {
      assertCurrent?.();
      const host = getHost();
      if (!host) throw Object.assign(new Error("Host is unavailable"), { code: "UNAVAILABLE" });
      if (!/^[a-z0-9_-]+$/i.test(sessionId)) throw Object.assign(new Error("Browser preview requires a local session"), { code: "UNAVAILABLE" });
      const summary = await host.call<{ session: { id: string; remote?: boolean } | null }>("session.get", { id: sessionId, summaryOnly: true });
      assertCurrent?.();
      if (getHost() !== host || !summary.session || summary.session.id !== sessionId || summary.session.remote) {
        throw Object.assign(new Error("Browser preview requires a local session"), { code: "UNAVAILABLE" });
      }
      const preview = await browserHost.previewWorkspaceFile(fullPath, sessionId);
      assertCurrent?.();
      if (getHost() !== host) throw Object.assign(new Error("Host changed during browser preview"), { code: "UNAVAILABLE" });
      if (!preview.ok) throw Object.assign(new Error(preview.content), { code: "UNAVAILABLE" });
      assertCurrent?.();
      sendToRenderer(IPC.event.browserPreview, { sessionId, path: fullPath, url: preview.location });
      await browserHost.reveal(sessionId);
    },
    browser: {
      setAudioMutedFromChrome: createBrowserMuteControl(pluginViews, browserHost),
      listTabs: (sessionId) => browserHost.listTabs(sessionId),
      selectTab: (tabId, sessionId) => browserHost.selectTab(tabId, sessionId),
      navigate: (input, sessionId, announce) => browserHost.navigate(input, sessionId, announce),
      action: (action, sessionId) => browserHost.action(action, sessionId),
      setBounds: (pluginId, hole) => browserHost.setGuestHole(pluginId, hole),
      setVisible: (pluginId, visible) => browserHost.setGuestVisible(pluginId, visible),
      getState: (sessionId) => browserHost.getState(sessionId),
      getHistory: () => browserHost.getHistory(),
      reveal: (sessionId) => browserHost.reveal(sessionId),
      removeHistory: (url) => browserHost.removeHistory(url),
      clearHistory: () => browserHost.clearHistory(),
      openExternal: (sessionId) => browserHost.openExternal(sessionId),
      snapshot: (sessionId) => browserHost.snapshot(sessionId),
      screenshot: (input, sessionId) => browserHost.screenshot(input, sessionId),
      click: (uid, sessionId) => browserHost.click(uid, sessionId),
      fill: (uid, text, sessionId) => browserHost.fill(uid, text, sessionId),
      evaluate: (expression, sessionId) => browserHost.evaluate(expression, sessionId),
      console: (limit, sessionId) => browserHost.console(limit, sessionId),
      cdp: (method, params, sessionId) => browserHost.cdpCommand(method, params, sessionId),
      withActivity: (context, operation) => browserHost.withActivity(context, operation),
      endActivity: (sessionId, turnId) => browserHost.endActivity(sessionId, turnId),
      automation: (input, sessionId) => browserHost.automation(input, sessionId),
    },
    onPluginUnload: (pluginId, wasLoaded) => {
      // loadFromPath also runs unload on cold start, before a plugin exists.
      if (wasLoaded || pluginId !== "pi.tab-prediction") composerSuggestion.clearPlugin(pluginId);
      if (pluginId === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
      wallpaperEngine.unregister(pluginId);
    },
  });
  const speech = createSpeechService({
    dataDir,
    getHost,
    plugins,
    logger,
  });
  return {
    readPluginModelContext: modelContext.read,
    pluginModelContext: { dispose: modelContext.dispose },
    bindSessionViewRelease(release: (sessionId: string) => void) { releaseViews = release; },
    visibleSession,
    composerSuggestion,
    plugins,
    userMcp,
    mcpOAuth,
    pluginScopes,
    sessionProjects,
    emitBrowserState,
    onTurnStarted,
    observePersistedUserMessage,
    announceTurnEnded,
    pluginPanels,
    pluginViews,
    browserHost,
    browserPane,
    speech,
  };
}
