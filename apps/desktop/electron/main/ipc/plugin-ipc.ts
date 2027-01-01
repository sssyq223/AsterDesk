import { expertProcesses } from "../runtime/expert-supervisor";
import { resolvePluginLocalizedString, type PluginManifest } from "@asterdesk/plugin-sdk";
import { composerTransformMetadata } from "../plugin-composer-transforms";
import { dialog } from "electron";
import { LIVE_VOICE_PLUGIN_ID } from "../../shared/live-voice-plugin";
import type { LiveCallService } from "../live-voice/call-service";
import { IPC, TASK_PROGRESS_PLUGIN_ID, type ActivationScope, type PluginSummary } from "@asterdesk/shared";
import { isTemplateName, scaffold } from "@asterdesk/plugin-devkit";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { BrowserHost } from "../browser-host";
import type { HostProcess } from "../host-process";
import { BROWSER_PLUGIN_ID } from "../browser-host";
import type { Logger } from "../logger";
import {
  readDevPluginDeclaration,
  widenedFsScope,
  type PluginRuntime,
} from "../plugin-runtime";
import { PluginViewHost } from "../plugin-view-host";
import type { IpcRegistrar } from "./types";

function providerMetadata(manifest: PluginManifest, locale: string): PluginSummary["providerCatalog"] {
  const entries = manifest.contributes?.providers
    ?.filter(provider => (provider.authKind ?? "api_key") === "api_key" && provider.baseUrl &&
      (provider.category || provider.description))
    .map(provider => ({
      pluginId: manifest.id,
      pluginName: manifest.name,
      providerId: `plugin:${manifest.id}:${provider.id}`,
      category: resolvePluginLocalizedString(provider.category, locale, manifest.name),
      ...(provider.description ? { description: resolvePluginLocalizedString(provider.description, locale, "") } : {}),
    }));
  return entries?.length ? entries.sort((a, b) =>
    a.category.localeCompare(b.category) || a.providerId.localeCompare(b.providerId)) : undefined;
}

export type PluginIpcDependencies = {
  installLocal: ReturnType<typeof import("../services/plugin-local-install").createLocalPluginInstaller>;
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  plugins: PluginRuntime;
  agentExtensions: AgentExtensionBridge;
  browserHost: BrowserHost;
  pluginViews: PluginViewHost;
  pluginScopes: Map<string, ActivationScope>;
  rememberPluginScopes: (list: any[]) => void;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  logger: Pick<Logger, "app">;
  liveVoice: Pick<LiveCallService, "setVoicePlugin">;
  refreshTaskProgress?: () => Promise<void>;
  invalidateCardScope: (pluginId: string) => void;
  getUpdaterLocale: () => string;
};

/** Register plugin lifecycle, settings and installation channels. */
export function registerPluginIpc({
  installLocal,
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
  refreshTaskProgress,
  invalidateCardScope,
  getUpdaterLocale,
}: PluginIpcDependencies): void {
  let host: HostProcess | null = null;
  // A list requested before a mutation must never restore revoked microphone access.
  let voiceRevision = 0;
  let scopeRevision = 0;
  let latestScopeList = 0;
  const updateVoice = async (id: string, row?: PluginSummary) => {
    if (id !== LIVE_VOICE_PLUGIN_ID) return;
    voiceRevision++;
    await liveVoice.setVoicePlugin(row);
  };
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      return fn(...args);
    });
  };

  /**
   * Register a development plugin folder, load it with the permissions the user
   * just approved, and arm the watcher whose ceiling is that approval.
   *
   * Pass the same approval to the registry and runtime: a subsequent restart
   * must not infer high-risk session access from a manifest declaration.
   */
  const loadDevPlugin = async (
    path: string,
    grantedPermissions: string[] = [],
    reason: "loadDev" | "reload",
    legacyRegisteredId?: string,
  ) => {
    if (!host) throw new Error("host unavailable");
    if (legacyRegisteredId !== undefined) readDevPluginDeclaration(path, legacyRegisteredId);
    const loaded = await host.call<{ plugin: PluginSummary }>("plugins.loadDev", { path, grantedPermissions });
    await plugins.loadFromPath(path, grantedPermissions, { development: true, legacyRegisteredId });
    if (loaded.plugin?.id) plugins.watchDevPlugin(loaded.plugin.id);
    for (const toast of plugins.drainToasts()) {
      sendToRenderer(IPC.event.toast, { message: toast });
    }
    sendToRenderer(IPC.event.pluginChanged, {
      reason,
      pluginId: loaded.plugin?.id,
    });
    return loaded;
  };

  /** A development plugin folder as a review the renderer can render. */
  const reviewFor = (
    path: string,
    kind: "load" | "reload",
    addedPermissions: string[] = [],
    legacyRegisteredId?: string,
  ) => {
    const declared = readDevPluginDeclaration(path, legacyRegisteredId);
    return {
      kind,
      path,
      id: declared.manifest.id,
      name: declared.manifest.name,
      version: declared.manifest.version,
      permissions: declared.permissions,
      addedPermissions,
    };
  };

  /**
   * What a manifest edit asks for beyond the current approval. Both the manual
   * reload and the hot reload answer this the same way, so a save and a click
   * cannot disagree about whether the user has to decide.
   */
  const beyondApproval = (pluginId: string, path: string) => {
    const approval = plugins.devApproval(pluginId);
    const declared = readDevPluginDeclaration(path, pluginId);
    if (!approval) {
      // Never reviewed in this session: the load itself is the review.
      return { declared, added: declared.permissions, widened: [] as string[] };
    }
    const ceiling = new Set(approval.permissions);
    return {
      declared,
      added: declared.permissions.filter((permission) => !ceiling.has(permission)),
      widened: widenedFsScope(approval.fs, declared.fs),
    };
  };
  handle(IPC.invoke.pluginList, async () => {
    if (!host) throw new Error("host unavailable");
    const listingHost = host;
    const revision = ++voiceRevision;
    const scopeAtStart = scopeRevision;
    const result = await listingHost.call<{ plugins: PluginSummary[] }>("plugins.list");
    if (revision === voiceRevision && listingHost === getHost()) {
      await liveVoice.setVoicePlugin(result.plugins.find((row) => row.id === LIVE_VOICE_PLUGIN_ID));
    }
    // A pending catalog read must not undo a newer project restriction.
    if (scopeAtStart === scopeRevision && revision > latestScopeList && listingHost === getHost()) {
      rememberPluginScopes(result.plugins ?? []);
      latestScopeList = revision;
    }
    const pluginsWithSettings = await Promise.all(
      (result.plugins ?? []).map(async (plugin) => {
        const extensionIds = plugins
          .getAgentExtensions()
          .filter((extension) => extension.pluginId === plugin?.id)
          .map((extension) => extension.id);
        const withExtension = extensionIds.length
          ? { ...plugin, agentExtension: agentExtensions.statusForPlugin(extensionIds) }
          : plugin;
        if (!plugin?.settings?.length || !plugins.getLoaded(plugin.id)) return withExtension;
        try {
          const settings = await plugins.getPluginSettings(plugin.id);
          return { ...withExtension, settings };
        } catch {
          return withExtension;
        }
      }),
    );
    // Settings reads may outlive a reload. Only publish validated slots from
    // the current live manifest, never from the persisted registry row.
    const entries = pluginsWithSettings.map(({ sessionCollaborationSidebar: _stale, ...plugin }) => {
      const loaded = plugin.enabled && plugin.status === "ready" ? plugins.getLoaded(plugin.id) : undefined;
      const uiSlots = loaded?.ready && !loaded.disposing ? loaded.manifest.contributes?.uiSlots : undefined;
      const hasContextCards = loaded?.ready && !loaded.disposing && loaded.child &&
        loaded.permissions.has("ui.contextCards") && loaded.manifest.contributes?.contextCards?.length;
      // Grouping grants no session access. Respect a revoked collaboration grant
      // for an orchestrator without requiring desktop control for display-only plugins.
      const sidebar = loaded?.ready && !loaded.disposing &&
        loaded.manifest.contributes?.sessionCollaborationSidebar === true &&
        (!loaded.manifest.permissions?.includes("desktop.control") || loaded.permissions.has("desktop.control"));
      const staleScope = scopeAtStart !== scopeRevision || revision < latestScopeList;
      const scope = staleScope ? pluginScopes.get(plugin.id) ?? plugin.scope : plugin.scope;
      const composerTransforms = loaded?.manifest.contributes?.composerTransforms?.length
        ? composerTransformMetadata(loaded, getUpdaterLocale()) : undefined;
      const launcherTriggers = loaded?.ready && !loaded.disposing && loaded.manifest.ui?.panel &&
        loaded.permissions.has("ui.panel")
        ? loaded.manifest.contributes?.launcherTriggers?.map(({ id, pattern, flags, title }) => ({
            id, pattern, flags,
            ...(title ? { title: resolvePluginLocalizedString(title, getUpdaterLocale(), id) } : {}),
          }))
        : undefined;
      return {
        ...plugin,
        scope,
        uiSlots,
        providerCatalog: loaded?.ready && !loaded.disposing && loaded.manifest.contributes?.providers?.length &&
          loaded.permissions.has("provider.register") ? providerMetadata(loaded.manifest, getUpdaterLocale()) : undefined,
        composerTransforms,
        // Only the current, granted runtime may advertise strategy declarations.
        contextStrategies: loaded?.ready && !loaded.disposing && loaded.permissions.has("agent.extension")
          ? (plugin.contextStrategies ?? []).filter(strategy => plugins.getAgentExtensions().some(extension =>
              extension.pluginId === plugin.id && extension.pluginRuntimeId === loaded.runtimeId
              && extension.contextStrategies?.some(declared => declared.id === strategy.id)))
          : undefined,
        hasContextCards: hasContextCards ? true : undefined,
        ...(sidebar ? { sessionCollaborationSidebar: true as const } : {}),
        launcherTriggers,
      };
    });
    return { ...result, plugins: entries };
  });

  handle(IPC.invoke.pluginSettingsGet, async (id: string) => {
    const settings = await plugins.getPluginSettings(String(id ?? ""));
    return { settings };
  });

  handle(
    IPC.invoke.pluginSettingsSet,
    async (payload: { id?: string; settings?: Record<string, unknown> }) => {
      const settings = await plugins.setPluginSettings(
        String(payload?.id ?? ""),
        payload?.settings ?? {},
      );
      sendToRenderer(IPC.event.pluginChanged,{
        reason: "settings",
        pluginId: String(payload?.id ?? ""),
      });
      return { settings };
    },
  );

  handle(IPC.invoke.pluginLoadDev, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true };
    }
    // Picking the folder is not the grant. The folder declares what it wants,
    // the user answers, and only then is anything registered or loaded.
    return { canceled: false, review: reviewFor(result.filePaths[0], "load") };
  });

  handle(
    IPC.invoke.pluginLoadDevConfirm,
    async (input: { path?: unknown; grantedPermissions?: unknown }) => {
      if (!host) throw new Error("host unavailable");
      const path = typeof input?.path === "string" ? input.path : "";
      if (!path) throw new Error("INVALID_PARAMS: path required");
      const granted = Array.isArray(input?.grantedPermissions)
        ? input.grantedPermissions.filter(
            (permission): permission is string => typeof permission === "string",
          )
        : [];
      const loaded = await loadDevPlugin(path, granted, "loadDev");
      return { ...loaded, grantedPermissions: granted };
    },
  );

  handle(IPC.invoke.pluginReload, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    const listed = await host.call<{ plugins: any[] }>("plugins.list");
    const plugin = (listed.plugins ?? []).find((candidate) => candidate?.id === id);
    if (!plugin?.path) throw new Error(`PLUGIN_NOT_FOUND: ${id}`);
    if (plugin.source === "dev") {
      // A manifest edit is a request for more, and the approval is the answer:
      // it is never widened by loading. Ask the user first instead.
      const { added, widened } = beyondApproval(id, plugin.path);
      if (added.length || widened.length) {
        return {
          plugin,
          review: reviewFor(plugin.path, "reload", [...added, ...widened], plugin.id),
        };
      }
    }
    await plugins.loadFromPath(plugin.path, plugin.permissions ?? [], {
      development: plugin.source === "dev",
      legacyRegisteredId: plugin.id,
    });
    if (plugin.source === "dev") plugins.watchDevPlugin(id);
    for (const toast of plugins.drainToasts()) {
      sendToRenderer(IPC.event.toast, { message: toast });
    }
    sendToRenderer(IPC.event.pluginChanged,{ reason: "reload", pluginId: id });
    return { plugin };
  });

  handle(
    IPC.invoke.pluginReloadConfirm,
    async (input: { id?: unknown; grantedPermissions?: unknown }) => {
      if (!host) throw new Error("host unavailable");
      const id = typeof input?.id === "string" ? input.id : "";
      if (!id) throw new Error("INVALID_PARAMS: id required");
      const listed = await host.call<{ plugins: any[] }>("plugins.list");
      const plugin = (listed.plugins ?? []).find((candidate) => candidate?.id === id);
      if (!plugin?.path) throw new Error(`PLUGIN_NOT_FOUND: ${id}`);
      const granted = Array.isArray(input?.grantedPermissions)
        ? input.grantedPermissions.filter(
            (permission): permission is string => typeof permission === "string",
          )
        : [];
      const loaded = await loadDevPlugin(plugin.path, granted, "reload", plugin.id);
      return { ...loaded, grantedPermissions: granted };
    },
  );

  // Scaffold a starter plugin and load it as a dev plugin in one step (D171),
  // so "I want to write a plugin" never starts with an empty folder. The
  // scaffold only writes files; loading waits for the same review as a folder
  // picked by hand.
  handle(
    IPC.invoke.pluginCreateFromTemplate,
    async (req: { template?: string }) => {
      if (!host) throw new Error("host unavailable");
      const template = req?.template;
      if (!isTemplateName(template)) {
        throw new Error(`unknown plugin template: ${String(template)}`);
      }
      const picked = await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || !picked.filePaths[0]) {
        return { canceled: true };
      }
      const dir = picked.filePaths[0];
      const created = await scaffold({ dir, template });
      return {
        id: created.id,
        name: created.name,
        dir: created.dir,
        files: created.files,
        review: reviewFor(dir, "load"),
      };
    },
  );

  handle(IPC.invoke.pluginInstallFromPath, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true };
    }
    const path = result.filePaths[0];
    const installed = await installLocal("plugins.installFromPath", path);
    if (!installed) return { canceled: true };
    if (installed.result?.plugin?.enabled && installed.result?.plugin?.path) {
      await plugins.loadFromPath(
        installed.result.plugin.path,
        installed.result.plugin.permissions ?? [],
      );
    }
    for (const toast of plugins.drainToasts()) {
      sendToRenderer(IPC.event.toast, { message: toast });
    }
    sendToRenderer(IPC.event.pluginChanged,{
      reason: "install",
      pluginId: installed.result?.plugin?.id,
    });
    return installed;
  });

  handle(IPC.invoke.pluginInstallFromPackage, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [
        { name: "PI Plugin", extensions: ["piplug", "zip"] },
      ],
    });
    if (result.canceled || !result.filePaths[0]) {
      return { canceled: true };
    }
    const path = result.filePaths[0];
    const installed = await installLocal("plugins.installFromPackage", path);
    if (!installed) return { canceled: true };
    if (installed.result?.plugin?.enabled && installed.result?.plugin?.path) {
      await plugins.loadFromPath(
        installed.result.plugin.path,
        installed.result.plugin.permissions ?? [],
      );
    }
    for (const toast of plugins.drainToasts()) {
      sendToRenderer(IPC.event.toast, { message: toast });
    }
    sendToRenderer(IPC.event.pluginChanged,{
      reason: "install",
      pluginId: installed.result?.plugin?.id,
    });
    return installed;
  });

  handle(IPC.invoke.pluginEnable, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    const res = await host.call<{ plugin?: PluginSummary }>("plugins.enable", { id });
    await updateVoice(id, res.plugin);
    if (res.plugin?.path) {
      await plugins.loadFromPath(res.plugin.path, res.plugin.permissions ?? [], {
        development: res.plugin.source === "dev",
        legacyRegisteredId: res.plugin.id,
      });
      if (res.plugin.source === "dev") plugins.watchDevPlugin(id);
    }
    if (id === TASK_PROGRESS_PLUGIN_ID) await refreshTaskProgress?.();
    logger.app("plugin", "info", "plugin enabled", { pluginId: id });
    sendToRenderer(IPC.event.pluginChanged,{ reason: "enable", pluginId: id });
    return res;
  });

  handle(IPC.invoke.pluginDisable, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    pluginViews.closePlugin(id);
    if (id === BROWSER_PLUGIN_ID) browserHost.disposeGuest();
    const registry = host;
    const res = await expertProcesses.duringPluginRemoval(id, async () => {
      await plugins.unload(id);
      return registry.call("plugins.disable", { id });
    });
    logger.app("plugin", "info", "plugin disabled", { pluginId: id });
    await updateVoice(id);
    if (id === TASK_PROGRESS_PLUGIN_ID) await refreshTaskProgress?.();
    sendToRenderer(IPC.event.pluginChanged,{ reason: "disable", pluginId: id });
    return res;
  });

  handle(IPC.invoke.pluginUninstall, async (id: string) => {
    if (!host) throw new Error("host unavailable");
    pluginViews.closePlugin(id);
    const registry = host;
    const res = await expertProcesses.duringPluginRemoval(id, async () => {
      await plugins.unload(id);
      return registry.call("plugins.uninstall", { id });
    });
    logger.app("plugin", "info", "plugin uninstalled", { pluginId: id });
    await updateVoice(id);
    if (id === TASK_PROGRESS_PLUGIN_ID) await refreshTaskProgress?.();
    sendToRenderer(IPC.event.pluginChanged,{ reason: "uninstall", pluginId: id });
    return res;
  });

  handle(IPC.invoke.pluginSetAutoUpdate, async (payload: { id: string; enabled: boolean }) => {
    if (!host) throw new Error("host unavailable");
    return host.call("plugins.setAutoUpdate", {
      id: payload.id,
      enabled: payload.enabled,
    });
  });

  handle(
    IPC.invoke.pluginSetScope,
    async (payload: { id: string; scope: ActivationScope }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call<{ plugin?: PluginSummary }>(
        "plugins.setScope",
        { id: payload.id, scope: payload.scope },
      );
      scopeRevision++;
      invalidateCardScope(payload.id);
      await expertProcesses.releasePlugin(payload.id);
      // Keep the dispatch-path cache honest without waiting for the next list.
      if (res.plugin?.id && res.plugin.scope) {
        pluginScopes.set(res.plugin.id, res.plugin.scope);
      }
      logger.app("plugin", "info", "plugin scope changed", {
        pluginId: payload.id,
        data: { mode: payload.scope?.mode, projects: payload.scope?.projects?.length ?? 0 },
      });
      await updateVoice(payload.id, res.plugin);
      if (payload.id === TASK_PROGRESS_PLUGIN_ID) await refreshTaskProgress?.();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scope", pluginId: payload.id });
      return res;
    },
  );

  // --- MCP servers the user owns -------------------------------------------
  // host-core persists and validates; this side owns the connections, so every
  // mutation is followed by a refresh that drops stale ones.
}
