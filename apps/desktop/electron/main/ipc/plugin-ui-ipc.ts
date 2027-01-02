import type { BrowserWindow, WebFrameMain } from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  IPC,
  matchLauncherTrigger,
  type LauncherPayload,
  type PluginScenicThemesDestinationMeta,
  type PluginViewMeta,
} from "@asterdesk/shared";
import { type PluginViewContrib, normalizeThemeAssetPath, pluginThemeId, resolvePluginLocalizedString, themeAssetUrl } from "@asterdesk/plugin-sdk";
import type { BrowserHost } from "../browser-host";
import type { HostProcess } from "../host-process";
import {
  isLocalViewSession, pluginViewContextGone, pluginViewScope, resolvePluginViewInstance,
  type PluginViewInstance, type RemovedViewContext,
} from "../plugin-view-scope";
import { BROWSER_PLUGIN_ID, BROWSER_VIEW_ID } from "../browser-host";
import type { PluginRuntime } from "../plugin-runtime";
import { resolveInsidePlugin as resolveInsidePluginRoot } from "../plugin-runtime";
import { PluginViewHost, pluginViewKey } from "../plugin-view-host";
import { PluginPanelHost } from "../plugin-panel-host";
import type { PluginPanelTheme } from "../../shared/plugin-panel-chrome";
import type { IpcRegistrar } from "./types";

const LAUNCHER_PAYLOAD_MAX_LENGTH = 512;

type PluginPanelOpenInput = string | {
  pluginId?: unknown;
  triggerId?: unknown;
  payload?: unknown;
};

export type PluginUiIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getPluginLauncherWindow: () => BrowserWindow | null;
  sessionProjects: Map<string, string | null>;
  shellSelection: () => { id: string; frame: WebFrameMain } | null;
  plugins: PluginRuntime;
  browserHost: BrowserHost;
  pluginViews: PluginViewHost;
  pluginPanels: PluginPanelHost;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentWorkspacePath: () => string | null;
  getUpdaterLocale: () => string;
  getPluginPanelTheme: () => PluginPanelTheme;
};

function acceptsSelection(pluginId: string, view: PluginViewContrib): boolean {
  return view.placement !== "sidebar" && view.acceptsTranscriptSelection === true &&
    !(pluginId === BROWSER_PLUGIN_ID && view.id === BROWSER_VIEW_ID);
}

/** Register plugin panels, views, themes and services. */
export function registerPluginUiIpc({
  registrar,
  getHost,
  getPluginLauncherWindow,
  sessionProjects,
  shellSelection,
  plugins,
  browserHost,
  pluginViews,
  pluginPanels,
  pluginActiveInProject,
  currentWorkspacePath,
  getUpdaterLocale,
  getPluginPanelTheme,
}: PluginUiIpcDependencies) {
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, fn);
  };
  registrar.handleWithEvent(IPC.invoke.pluginOpenPanel, async (event, rawRequest: PluginPanelOpenInput) => {
    const request = typeof rawRequest === "string" ? { pluginId: rawRequest } : rawRequest;
    const id = typeof request?.pluginId === "string" ? request.pluginId : "";
    const loaded = plugins.getLoaded(id);
    if (!loaded) throw new Error("plugin not loaded");
    const manifest = loaded.manifest;
    if (!manifest.ui?.panel) throw new Error("plugin has no panel");
    if (!(loaded.permissions.has("ui.panel"))) {
      throw new Error("PERMISSION_DENIED: ui.panel");
    }
    let launcherPayload: LauncherPayload | undefined;
    const { triggerId, payload } = request;
    if (triggerId !== undefined || payload !== undefined) {
      const launcher = getPluginLauncherWindow();
      if (!launcher || launcher.isDestroyed() || event.sender.id !== launcher.webContents.id ||
          !event.senderFrame || event.senderFrame !== launcher.webContents.mainFrame) {
        throw Object.assign(new Error("only the plugin launcher may send a launcher payload"), {
          errorCode: "PERMISSION_DENIED",
        });
      }
      const trigger = manifest.contributes?.launcherTriggers?.find((candidate) => candidate.id === triggerId);
      if (!loaded.ready || loaded.disposing || !trigger || typeof payload !== "string" ||
          payload.length > LAUNCHER_PAYLOAD_MAX_LENGTH || !matchLauncherTrigger(trigger, payload)) {
        throw Object.assign(new Error("invalid or stale launcher trigger"), { errorCode: "INVALID_ARGUMENT" });
      }
      launcherPayload = { triggerId: trigger.id, payload: payload.trim() };
    }
    const htmlPath = resolveInsidePluginRoot(loaded.path, manifest.ui.panel);
    if (!htmlPath) throw new Error("plugin panel must stay inside the plugin");
    await pluginPanels.open({
      pluginId: id,
      title: resolvePluginLocalizedString(manifest.ui.title, getUpdaterLocale(), manifest.name),
      locale: getUpdaterLocale(),
      theme: getPluginPanelTheme(),
      shape: manifest.ui.shape,
      alwaysOnTop: manifest.ui.alwaysOnTop,
      resizable: manifest.ui.resizable,
      width: manifest.ui.width ?? 480,
      height: manifest.ui.height ?? 360,
      htmlPath,
      launcherPayload,
    });
    return { ok: true };
  });

  handle(IPC.invoke.pluginOpenSettings, async (id: string) => {
    if (!pluginActiveInProject(id, currentWorkspacePath())) throw new Error("plugin is not active in this project");
    return plugins.openSettings(String(id ?? ""));
  });

  /**
   * Work panel tabs and sidebar pages a plugin contributes.
   *
   * Unlike `pluginThemes`, this list *is* filtered by activation scope: a theme
   * is one global app setting, but a view is something the plugin does inside a
   * project, so a project-scoped plugin must not offer its view elsewhere.
   */
  handle(IPC.invoke.pluginViews, async () => {
    const workspacePath = currentWorkspacePath();
    const views: PluginViewMeta[] = [];
    for (const loaded of plugins.listLoaded()) {
      const pluginId = loaded.manifest.id;
      if (!loaded.permissions.has("ui.view")) continue;
      if (!pluginActiveInProject(pluginId, workspacePath)) continue;
      const contributed = loaded.manifest.contributes?.views ?? [];
      contributed.forEach((view, index) => {
        if (!view?.id || !view.entry) return;
        // The manifest is validated at install, but a development plugin's
        // files change under us; a missing entry must not become a blank pane.
        if (!existsSync(join(loaded.path, view.entry))) return;
        views.push({
          pluginId,
          viewId: view.id,
          ref: pluginViewKey(pluginId, view.id),
          ...(loaded.manifest.ui?.settingsView === view.id ? { isSettingsView: true } : {}),
          scope: pluginId === BROWSER_PLUGIN_ID && view.id === BROWSER_VIEW_ID ? "global" : pluginViewScope(view),
          placement: view.placement === "sidebar" ? "sidebar" : "workPanel",
          layout: view.layout,
          ...(view.placement !== "sidebar" && view.sidebarEntry === true ? { sidebarEntry: true } : {}),
          ...(view.placement === "sidebar" && typeof view.dockTarget === "string" &&
            /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.dockTarget) && view.dockTarget !== view.id &&
            contributed.some(target => target.id === view.dockTarget && target.placement !== "sidebar")
            ? { dockTarget: view.dockTarget } : {}),
          ...(acceptsSelection(pluginId, view) ? { acceptsTranscriptSelection: true } : {}),
          title: resolvePluginLocalizedString(view.title, getUpdaterLocale(), view.id),
          pluginName: loaded.manifest.name,
          icon: view.icon,
          order: Number.isFinite(view.order) ? Number(view.order) : index,
        });
      });
    }
    // Stable order across refreshes: declared order first, then plugin name, so
    // the menu never reshuffles under the pointer when an unrelated plugin
    // loads.
    return views.sort(
      (a, b) =>
        a.order - b.order ||
        a.pluginName.localeCompare(b.pluginName) ||
        a.viewId.localeCompare(b.viewId),
    );
  });

  handle(IPC.invoke.pluginScenicThemesDestinations, async () => {
    const destinations: PluginScenicThemesDestinationMeta[] = [];
    for (const loaded of plugins.listLoaded()) {
      if (!loaded.permissions.has("ui.settings") || !loaded.permissions.has("ui.theme")) continue;
      const scenicThemes = loaded.manifest.contributes?.scenicThemes;
      if (!scenicThemes) continue;
      const pluginId = loaded.manifest.id;
      const cards: PluginScenicThemesDestinationMeta["themes"] = [];
      let valid = true;
      for (const card of scenicThemes.themes) {
        const contribution = (loaded.manifest.contributes?.themes ?? []).find((theme) => theme.id === card.themeId);
        const namespacedThemeId = pluginThemeId(pluginId, card.themeId);
        const theme = plugins.getThemes().find((candidate) => candidate.id === namespacedThemeId);
        const previewAsset = normalizeThemeAssetPath(card.previewAsset);
        const ownsTheme = theme?.pluginId === pluginId;
        const ownsPreview = !!contribution && !!previewAsset && (contribution.assets ?? []).some((asset) => normalizeThemeAssetPath(asset) === previewAsset);
        const blur = contribution?.variables?.find((variable) => variable.name === "--nexus-backdrop-blur");
        const validBlur = blur?.type === "length" && blur.unit === "px" && blur.min === 0 && blur.max === 20 && Number.isInteger(blur.default);
        if (!ownsTheme || !ownsPreview || !validBlur) {
          valid = false;
          break;
        }
        const stored = plugins.getThemeVariableValue(pluginId, namespacedThemeId, "--nexus-backdrop-blur");
        const currentBlur = typeof stored === "number" && Number.isInteger(stored) && stored >= 0 && stored <= 20 ? stored : blur.default;
        cards.push({
          themeId: namespacedThemeId,
          label: resolvePluginLocalizedString(card.label, getUpdaterLocale(), card.themeId),
          description: resolvePluginLocalizedString(card.description, getUpdaterLocale(), ""),
          previewUrl: themeAssetUrl(pluginId, previewAsset),
          blur: currentBlur,
          blurDefault: blur.default,
        });
      }
      if (!valid || !cards.length) continue;
      destinations.push({
        pluginId,
        destinationId: scenicThemes.id,
        ref: pluginViewKey(pluginId, scenicThemes.id),
        label: resolvePluginLocalizedString(scenicThemes.label, getUpdaterLocale(), scenicThemes.id),
        description: resolvePluginLocalizedString(scenicThemes.description, getUpdaterLocale(), ""),
        pluginName: loaded.manifest.name,
        icon: "palette",
        keywords: (scenicThemes.keywords ?? []).map((keyword) => resolvePluginLocalizedString(keyword, getUpdaterLocale(), "")),
        themes: cards,
      });
    }
    return destinations.sort((a, b) => a.pluginName.localeCompare(b.pluginName) || a.destinationId.localeCompare(b.destinationId));
  });

  handle(IPC.invoke.pluginScenicThemesSetBlur, async (payload: { pluginId?: string; themeId?: string; blur?: unknown }) => {
    const pluginId = String(payload?.pluginId ?? "");
    const themeId = String(payload?.themeId ?? "");
    const blur = payload?.blur;
    if (!Number.isInteger(blur) || (blur as number) < 0 || (blur as number) > 20) {
      throw new Error("INVALID_ARGUMENT: blur must be an integer from 0 to 20");
    }
    const loaded = plugins.getLoaded(pluginId);
    const destination = loaded?.manifest.contributes?.scenicThemes;
    if (!loaded || !destination || !loaded.permissions.has("ui.settings") || !loaded.permissions.has("ui.theme")) {
      throw new Error("PERMISSION_DENIED: scenic theme controls unavailable");
    }
    const owned = destination.themes.some((card) => pluginThemeId(pluginId, card.themeId) === themeId);
    if (!owned) throw new Error("NOT_FOUND: scenic theme not found");
    await plugins.setScenicThemeBlur(pluginId, themeId, blur as number);
    return { ok: true };
  });


  // Surface control is local to the main window, never an internal or remote invoke.
  function handleView<T>(channel: string, fn: (input: T, frame: WebFrameMain | null) => Promise<unknown>) {
    registrar.handleWithEvent(channel, async (event, input) => {
      registrar.assertMainWindowSender(event);
      return fn(input, event.senderFrame);
    });
  }

  type Target = { pluginId: string; viewId: string; sessionId: string; tabId: string };
  const target = (input: Partial<Target>): Target => ({
    pluginId: String(input?.pluginId ?? ""),
    viewId: String(input?.viewId ?? ""),
    sessionId: String(input?.sessionId ?? "").trim(),
    tabId: String(input?.tabId ?? "").trim(),
  });
  const pending = new Set<Target & { show: boolean; removedProjects: string[] }>();
  function cancelPending(request: Target, close: boolean) {
    for (const read of pending) {
      if ((close || read.show) && read.pluginId === request.pluginId && read.viewId === request.viewId &&
          read.sessionId === request.sessionId && read.tabId === request.tabId) pending.delete(read);
    }
  }

  // A hide/close must not wait on the host or follow a different active workspace.
  // Only a successful summary lookup can bind a cold session to a project.
  function existingPage({ pluginId, viewId, sessionId }: Target) {
    const view = plugins.getLoaded(pluginId)?.manifest.contributes?.views?.find(v => v.id === viewId);
    if (!view) return null;
    const page = resolvePluginViewInstance(pluginViewScope(view), {
      sessionId, projectPath: sessionId ? sessionProjects.get(sessionId) : currentWorkspacePath(),
    });
    return "error" in page ? null : page;
  }

  async function withPage(
    request: Target,
    show: boolean,
    use: (page: PluginViewInstance, loaded: NonNullable<ReturnType<PluginRuntime["getLoaded"]>>, entry: string,
      projectPath: string | null) => void,
    { excerpt = false, location = "" }: { excerpt?: boolean; location?: string } = {},
  ) {
    const { pluginId, viewId, sessionId } = request;
    const loaded = plugins.getLoaded(pluginId);
    if (!loaded) throw new Error("plugin not loaded");
    if (!loaded.permissions.has("ui.view")) throw new Error("PERMISSION_DENIED: ui.view");
    const view = loaded.manifest.contributes?.views?.find(v => v.id === viewId);
    if (!view) throw new Error("plugin has no such view");
    if (view.placement === "sidebar" && location) {
      throw new Error("INVALID_ARGUMENT: a sidebar view does not take a location");
    }
    const scope = pluginId === BROWSER_PLUGIN_ID && viewId === BROWSER_VIEW_ID ? "global" : pluginViewScope(view);
    const workspace = currentWorkspacePath();
    let projectPath = workspace;
    // Global pages also need a host-verified local source when receiving chat text.
    if ((scope !== "global" || excerpt) && sessionId) {
      if (!isLocalViewSession(sessionId)) throw new Error("INVALID_ARGUMENT: view needs a local conversation");
      const host = getHost();
      if (!host) throw new Error("host unavailable");
      // Only the latest navigation for a tab may deliver its location. Two
      // chats can address the same project page while summaries are in flight.
      if (!show) {
        for (const read of pending) {
          if (!read.show && read.pluginId === pluginId && read.viewId === viewId &&
              read.tabId === request.tabId && (scope === "project" || read.sessionId === sessionId)) {
            pending.delete(read);
          }
        }
      }
      const read = { ...request, show, removedProjects: [] as string[] };
      pending.add(read);
      try {
        const { session } = await host.call<{
          session?: { id: string; source?: string; projectPath?: string | null } | null;
        }>("session.get", { id: sessionId, summaryOnly: true });
        if (!pending.has(read)) return;
        if (host !== getHost() || workspace !== currentWorkspacePath() || plugins.getLoaded(pluginId) !== loaded ||
            loaded.disposing || !loaded.permissions.has("ui.view")) throw new Error("view context changed");
        if (session?.id !== sessionId || (session.source ?? "desktop") !== "desktop") {
          throw new Error("INVALID_ARGUMENT: view needs a local conversation");
        }
        projectPath = session.projectPath?.trim() || null;
        if (read.removedProjects.some(path => pluginViewContextGone({ scope: "session", sessionId, projectPath }, { projectPath: path }))) return;
      } finally {
        pending.delete(read);
      }
    }
    const page = resolvePluginViewInstance(scope, { sessionId, projectPath });
    if ("error" in page) throw new Error(page.error);
    if (!pluginActiveInProject(pluginId, currentWorkspacePath()) ||
        ((scope !== "global" || excerpt) && !pluginActiveInProject(pluginId, projectPath))) {
      throw new Error("plugin is not active in this project");
    }
    if (scope !== "global" && sessionId) sessionProjects.set(sessionId, projectPath);
    use(page, loaded, view.entry, projectPath);
  }

  handleView(IPC.invoke.pluginViewOpen, async (payload: Partial<Target> & { location?: string; openRequestId?: unknown; selection?: unknown; browserTabs?: unknown }, frame) => {
    const request = target(payload);
    const { pluginId, viewId, sessionId, tabId } = request;
    const location = String(payload?.location ?? "").trim();
    const isBrowserView = pluginId === BROWSER_PLUGIN_ID && viewId === BROWSER_VIEW_ID;
    const openRequestId = !isBrowserView && location && typeof payload.openRequestId === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(payload.openRequestId) ? payload.openRequestId : undefined;
    const text = payload?.selection;
    const source = text === undefined ? null : shellSelection();
    const workspace = currentWorkspacePath();
    const host = getHost();
    const unavailable = () => new Error("INVALID_ARGUMENT: transcript selection is unavailable for this view");
    if (text !== undefined && (
      typeof text !== "string" || !text.trim() || Buffer.byteLength(text) >= 64 * 1024 ||
      location || !isLocalViewSession(sessionId) || payload.sessionId !== sessionId ||
      !source || source.frame !== frame || source.id !== sessionId ||
      !plugins.getLoaded(pluginId)?.manifest.contributes?.views?.some(v => v.id === viewId && acceptsSelection(pluginId, v))
    )) throw unavailable();
    let opened = false;
    await withPage(request, false, (page, loaded, entry, projectPath) => {
      const current = () => shellSelection() === source && getHost() === host && workspace === currentWorkspacePath() &&
        plugins.getLoaded(pluginId) === loaded && !loaded.disposing && loaded.permissions.has("ui.view") &&
        loaded.manifest.contributes?.views?.some(v => v.id === viewId && acceptsSelection(pluginId, v)) === true &&
        pluginActiveInProject(pluginId, workspace) && pluginActiveInProject(pluginId, projectPath);
      if (text !== undefined && !current()) throw unavailable();
      const htmlPath = join(loaded.path, entry);
      if (!existsSync(htmlPath)) throw new Error("view entry missing");
      if (isBrowserView && sessionId && payload.browserTabs !== undefined) {
        browserHost.setTabDirectory(sessionId, payload.browserTabs);
      }
      if (isBrowserView && sessionId && location) {
        browserHost.rememberLocation(sessionId, location, tabId || undefined);
      }
      if (isBrowserView && (sessionId || tabId)) browserHost.setChromeSession(sessionId, tabId);
      pluginViews.open({
        runtimeId: loaded.runtimeId,
        pluginId,
        viewId,
        layout: loaded.manifest.contributes?.views?.find(view => view.id === viewId)?.layout,
        title: resolvePluginLocalizedString(loaded.manifest.contributes?.views?.find(view => view.id === viewId)?.title, getUpdaterLocale(), viewId),
        ...page,
        locale: getUpdaterLocale(),
        theme: getPluginPanelTheme(),
        htmlPath,
        netDomains: loaded.manifest.net?.domains?.map((domain) => String(domain)),
        netAnyHost: loaded.permissions.has("net.anyHost"),
        // Browser history belongs to the tab, not the shared chrome page.
        ...(isBrowserView || !location ? {} : { location }),
        ...(openRequestId ? { openRequestId } : {}),
        ...(text === undefined ? {} : { selection: { sessionId, text, current, projectPath } }),
      });
      opened = true;
    }, { excerpt: text !== undefined, location });
    if (text !== undefined && !opened) throw unavailable();
    // A superseded read never delivered its location; leave the tab's receipt pending.
    if (openRequestId && !opened) throw new Error("CANCELLED: plugin view reveal was superseded");
    return { ok: true };
  });

  handleView(IPC.invoke.pluginViewClose, async (payload: Partial<Target>) => {
    const request = target(payload);
    const { pluginId, viewId, tabId } = request;
    const browser = pluginId === BROWSER_PLUGIN_ID && viewId === BROWSER_VIEW_ID;
    // A stale tab can release its own guest, never the current shared chrome.
    if (browser && (!tabId || browserHost.isChromeTab(tabId))) pluginViews.close(pluginId, viewId);
    if (browser && tabId) browserHost.disposeTab(tabId);
    if (!browser) {
      cancelPending(request, true);
      const page = existingPage(request);
      if (page) pluginViews.close(pluginId, viewId, page.instance, { sessionId: request.sessionId || null, tabId });
    }
    return { ok: true };
  });

  handleView(
    IPC.invoke.pluginViewSetBounds,
    async (payload: { x: number; y: number; width: number; height: number }) => {
      pluginViews.setBounds(payload ?? { x: 0, y: 0, width: 0, height: 0 });
      return { ok: true };
    },
  );

  handleView(IPC.invoke.pluginViewSetVisible, async (payload: Partial<Target> & { visible?: boolean }) => {
    const request = target(payload);
    const { pluginId, viewId, sessionId, tabId } = request;
    const browser = pluginId === BROWSER_PLUGIN_ID && viewId === BROWSER_VIEW_ID;
    const owner = { sessionId: sessionId || null, tabId };
    if (payload?.visible === true) {
      // A slow show may not take the surface back after a newer show or hide.
      for (const read of pending) if (read.show) pending.delete(read);
      await withPage(request, true, page => {
        if (browser && sessionId) browserHost.setChromeSession(sessionId, tabId);
        if (page.instance) pluginViews.setVisible(pluginId, viewId, true, owner, page.instance);
        else pluginViews.setVisible(pluginId, viewId, true, tabId ? owner : undefined);
      });
    } else if (browser) {
      // With no owner left, the chrome still needs to come down.
      if (!(sessionId || tabId) || !browserHost.hasChromeOwner() || browserHost.ownsChromeSession(sessionId, tabId)) {
        pluginViews.setVisible(pluginId, viewId, false);
      }
    } else {
      cancelPending(request, false);
      const page = existingPage(request);
      if (page?.instance) pluginViews.setVisible(pluginId, viewId, false, owner, page.instance);
      else if (page) pluginViews.setVisible(pluginId, viewId, false);
    }
    return { ok: true };
  });

  // Plugin themes: the renderer needs the sanitized CSS itself, so this
  // channel returns the payload rather than only the catalog.
  //
  // Deliberately *not* scope-filtered. The selected theme is one global app
  // setting, so filtering here would make the whole window repaint when the
  // user opened a different folder, and strand them on a theme that no longer
  // resolves. Project scope governs what a plugin may *do* in a project, not
  // how the app looks.
  handle(IPC.invoke.pluginThemes, async () => plugins.getThemes());

  // Resident service supervision state; refreshed on the pluginChanged event.
  handle(IPC.invoke.pluginServices, async () => plugins.getServiceStates());

  return (gone: RemovedViewContext) => {
    for (const read of pending) {
      if ("projectPath" in gone) read.removedProjects.push(gone.projectPath);
      else if (read.sessionId === gone.sessionId) pending.delete(read);
    }
    pluginViews.closeContext(gone);
  };
}
