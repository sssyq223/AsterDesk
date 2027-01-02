import { BrowserWindow, ipcMain, Menu, session, systemPreferences } from "electron";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { catalogs, resolveLocale } from "@asterdesk/i18n";
import { isNetUrlAllowedWithGrant, THEME_ASSET_SCHEME } from "@asterdesk/plugin-sdk";
import { builtinWindowBackground, type LauncherPayload } from "@asterdesk/shared";
import { installWallpaperEngineProtocolForSession, WALLPAPER_SCHEME, type WallpaperEngineService } from "./wallpaper-engine";
import { suppressLinuxFramelessSystemMenu } from "./frameless-system-menu";
import { panelUserGesture } from "../shared/plugin-user-gesture";
import {
  isPluginPanelWindowControlAction,
  PLUGIN_PANEL_MIN_SIZE,
  PLUGIN_PANEL_WIDGET_MIN_SIZE,
  PLUGIN_PANEL_WIDGET_ARGUMENT,
  PLUGIN_PANEL_WINDOW_CONTROL_CHANNEL,
  PLUGIN_PANEL_WINDOW_STATE_CHANNEL,
  PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX,
  type PluginPanelTheme,
  type PluginPanelWindowControlAction,
} from "../shared/plugin-panel-chrome";

export type PluginPanelOpenRequest = {
  focus?: boolean;
  /** Settings has its own window, independent of the plugin chat/widget panel. */
  surface?: "settings";
  pluginId: string;
  title: string;
  locale: string;
  theme: PluginPanelTheme;
  width: number;
  height: number;
  htmlPath: string;
  /**
   * `"panel"` (default) keeps the 46px host drag band and its three-control
   * capsule. `"widget"` opens the same sandboxed page as a transparent floating
   * surface with neither, so a plugin can be a small orb the user keeps on
   * screen. The plugin surface itself is unchanged: same preload bridge, same
   * partition, same egress policy.
   */
  shape?: "panel" | "widget";
  /** Floating widget placement only: keep the surface above other windows. */
  alwaysOnTop?: boolean;
  /** Overrides the per-shape default: panels are resizable, widgets are not. */
  resizable?: boolean;
  /**
   * Egress allowlist from `manifest.net.domains`. A panel is a full web page:
   * `sandbox: true` removes Node, not the network, so without this the panel is
   * an unmetered outbound channel that bypasses the `net.fetch` permission.
   */
  netDomains?: readonly string[];
  /** Effective host grant, never inferred from the manifest alone. */
  netAnyHost?: boolean;
  /** Allows microphone audio for plugins with the explicit ui.microphone grant. */
  allowMicrophone?: boolean;
  /** Adds a development-only reminder for the non-clickable drag band. */
  development?: boolean;
  /** One-shot payload from the global launcher, never encoded into the panel URL. */
  launcherPayload?: LauncherPayload;
};

/**
 * Schemes a panel may always load: its own bundle, devtools plumbing, and the
 * host scheme that serves declared theme assets. The asset handler resolves
 * through the requested plugin's own declarations, so admitting it here does
 * not widen egress — it is read-only and package-scoped (ADR 0248).
 */
const PANEL_LOCAL_SCHEMES = new Set([
  "file:",
  "data:",
  "blob:",
  "devtools:",
  "chrome-extension:",
  `${THEME_ASSET_SCHEME}:`,
  `${WALLPAPER_SCHEME}:`,
]);

const DROPPED_PATH_TTL_MS = 30_000;


// Other legacy channels coerce primitives to an omitted payload. For reveal,
// omission is itself a valid request to open the plugin's sole work panel view.
function invalidRevealPayload(channel: string, raw: unknown): boolean {
  return channel === "ui.revealView" && raw !== undefined && (raw === null || typeof raw !== "object");
}

type BridgeHandler = (
  pluginId: string,
  channel: string,
  payload?: Record<string, unknown>,
  context?: { droppedPath?: string; senderId?: number; senderIsMainFrame?: boolean; userGesture?: boolean },
) => Promise<unknown>;

export type PluginViewBridge = (
  event: Pick<Electron.IpcMainInvokeEvent, "sender" | "senderFrame">,
  pluginId: string, channel: string, input: unknown,
  context: NonNullable<Parameters<BridgeHandler>[3]>,
) => Promise<unknown> | undefined;

/** Reports an egress attempt a panel was not allowed to make. */
export type PluginPanelBlockedRequest = (input: {
  pluginId: string;
  url: string;
}) => void;

/**
 * Confine a plugin's web contents to its effective egress grant.
 *
 * Shared by the detached panel window and the docked work-panel view: both are
 * full web pages under the same plugin identity, so one policy governs both.
 * Registering again on the same persisted partition replaces the previous
 * handlers, so re-opening re-reads the current allowlist rather than stacking
 * filters.
 */
export function applyPluginEgressPolicy(
  ses: Electron.Session,
  input: {
    pluginId: string;
    netDomains?: readonly string[];
    netAnyHost?: boolean;
    allowMicrophone?: boolean;
    onBlockedRequest?: PluginPanelBlockedRequest;
  },
): void {
  const grant = { domains: input.netDomains ?? [], anyHost: input.netAnyHost === true };
  ses.webRequest.onBeforeRequest({ urls: ["<all_urls>"] }, (details, callback) => {
    let scheme = "";
    try {
      scheme = new URL(details.url).protocol;
    } catch {
      // An unparseable URL cannot be matched against the allowlist; drop it.
      callback({ cancel: true });
      return;
    }
    if (PANEL_LOCAL_SCHEMES.has(scheme)) {
      callback({ cancel: false });
      return;
    }
    if (isNetUrlAllowedWithGrant(details.url, grant)) {
      callback({ cancel: false });
      return;
    }
    input.onBlockedRequest?.({ pluginId: input.pluginId, url: details.url });
    callback({ cancel: true });
  });
  // A panel is denied device access by default. The only opt-in is an
  // audio-only media request for a plugin that declared ui.microphone.

  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes =
      permission === "media" && "mediaTypes" in details ? details.mediaTypes : undefined;
    const audioOnly =
      Array.isArray(mediaTypes) && mediaTypes.length > 0 && mediaTypes.every((type) => type === "audio");
    callback(input.allowMicrophone === true && audioOnly);
  });
  ses.setPermissionCheckHandler((_contents, permission, _origin, details) => {
    if (permission !== "media" || input.allowMicrophone !== true) return false;
    // Chromium probes with "unknown" (or an empty mediaType) before the
    // request. Denying that fails getUserMedia even when the following
    // request is audio-only.
    return details.mediaType !== "video";
  });

}

/** macOS TCC: a sandboxed file:// panel often never prompts on its own. */
async function ensureOsMicrophone(allowMicrophone?: boolean): Promise<void> {
  if (!allowMicrophone || process.platform !== "darwin") return;
  try {
    if (systemPreferences.getMediaAccessStatus("microphone") === "granted") return;
    await systemPreferences.askForMediaAccess("microphone");
  } catch {
    // Headless tests have no TCC surface.
  }
}


/** Persisted session partition shared by a plugin's panel window and views. */
export function pluginSessionPartition(pluginId: string): string {
  return `persist:pi-plugin-${pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
}

/**
 * Hosts isolated plugin panel windows.
 * Each plugin panel gets a dedicated session partition and no Node integration.
 */
export class PluginPanelHost {
  private windows = new Map<string, BrowserWindow>();
  private readonly launcherInputs = new WeakMap<Electron.WebContents, { url: string; value: LauncherPayload }>();
  private windowOwners = new Map<number, string>();
  private bridge: BridgeHandler;
  private onBlockedRequest?: PluginPanelBlockedRequest;
  private viewBridge?: PluginViewBridge;
  private readonly captureEntries = new Map<number, string>();
  private handlerReady = false;
  /** Paths reported by the preload for a real drop, keyed by web contents. */
  private pendingDrops = new Map<number, Map<string, number>>();
  /**
   * Other owners of plugin web contents that may use the panel bridge — the
   * docked work-panel views. Kept separate from `windows` so window controls
   * stay window-only: a docked view must not be able to close the same
   * plugin's detached panel window.
   */
  private senderResolvers: Array<(senderId: number) => string | null> = [];
  /** Observer for failures of the fire-and-forget legacy sync bridge. */
  private onBridgeError?: (pluginId: string, channel: string, error: unknown) => void;
  private readonly wallpaperEngine?: WallpaperEngineService;
  /**
   * Locale per floating-widget web contents. Presence in this map is also what
   * makes a window a widget for `showWidgetMenu`, so a panel never gets a
   * context menu it did not ask for.
   */
  private widgetLocales = new Map<number, string>();
  constructor(
    bridge: BridgeHandler,
    onBlockedRequest?: PluginPanelBlockedRequest,
    onBridgeError?: (pluginId: string, channel: string, error: unknown) => void,
    wallpaperEngine?: WallpaperEngineService,
  ) {
    this.bridge = bridge;
    this.onBlockedRequest = onBlockedRequest;
    this.onBridgeError = onBridgeError;
    this.wallpaperEngine = wallpaperEngine;
    this.ensureHandlers();
  }
  /** Lets another host serve `pluginBridge` calls from its own web contents. */
  addSenderResolver(resolve: (senderId: number) => string | null): void {
    this.senderResolvers.push(resolve);
  }

  setViewBridge(bridge: PluginViewBridge): void { this.viewBridge = bridge; }

  /** Ordinary panels only; widgets, Settings, stale files and hidden windows fail closed. */
  captureSurfaceForSender(senderId: number, pluginId: string, expectedHtml?: string): { width: number; height: number } | null {
    const win = this.windows.get(pluginId);
    const url = this.captureEntries.get(senderId);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.id !== senderId ||
        !url || this.widgetLocales.has(senderId) || !win.isVisible() || win.isMinimized() ||
        (expectedHtml === undefined || url !== pathToFileURL(expectedHtml).toString()) ||
        win.webContents.isLoadingMainFrame() || win.webContents.getURL().split(/[?#]/, 1)[0] !== url) return null;
    const { width, height } = win.getContentBounds();
    return width > 0 && height > 0 ? { width, height } : null;
  }

  private ensureHandlers(): void {
    if (this.handlerReady) return;
    this.handlerReady = true;

    ipcMain.on("pi-plugin-panel-consume-launcher", (event) => {
      const input = this.launcherInputs.get(event.sender);
      if (!input || !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== input.url) {
        event.returnValue = null;
        return;
      }
      this.launcherInputs.delete(event.sender);
      event.returnValue = input.value;
    });
    ipcMain.handle(
      "pi-plugin-panel-invoke",
      async (event, rawChannel: unknown, rawPayload: unknown, metadata: unknown) => {
        const pluginId = this.pluginIdForSender(event.sender.id);
        if (!pluginId) throw new Error("invalid panel invoker");
        const channel = String(rawChannel ?? "");
        const payload =
          rawPayload && typeof rawPayload === "object"
            ? (rawPayload as Record<string, unknown>)
            : undefined;
        if (invalidRevealPayload(channel, rawPayload)) throw new Error("INVALID_ARGUMENT: invalid reveal request");
        const droppedPath =
          channel === "fs.registerDropped"
            ? this.consumeDroppedPath(event.sender.id, payload?.path)
            : undefined;
        const context = {
          ...(droppedPath ? { droppedPath } : {}),
          senderId: event.sender.id,
          senderIsMainFrame: event.senderFrame === event.sender.mainFrame,
          userGesture: panelUserGesture(metadata, !!event.senderFrame && event.senderFrame === event.sender.mainFrame),
        };
        const intercepted = this.viewBridge?.(event, pluginId, channel, rawPayload, context);
        if (intercepted) return intercepted;
        if (channel === "view.setLayout" || channel === "view.setPlacement" || channel === "view.captureRegion") {
          throw new Error("PERMISSION_DENIED: view service unavailable");
        }
        return this.bridge(pluginId, channel, payload, context);
      },
    );

    ipcMain.on("pi-plugin-panel-drop", (event, rawPaths: unknown) => {
      const pluginId = this.pluginIdForSender(event.sender.id);
      if (!pluginId || !Array.isArray(rawPaths)) return;
      this.recordDroppedPaths(
        event.sender.id,
        rawPaths.filter((value): value is string => typeof value === "string"),
      );
    });

    // Legacy sync bridge used by older sample panels.
    ipcMain.on(
      "pi-plugin-panel-bridge",
      (event, rawChannel: unknown, rawPayload: unknown, metadata: unknown) => {
        const pluginId = this.pluginIdForSender(event.sender.id);
        if (!pluginId) {
          event.returnValue = {
            ok: false,
            error: { code: "NOT_FOUND", message: "invalid panel invoker" },
          };
          return;
        }
        const channel = String(rawChannel ?? "");
        if (channel === "view.setLayout" || channel === "view.setPlacement" || channel === "view.captureRegion") {
          event.returnValue = { ok: false, error: { code: "PERMISSION_DENIED", message: "view APIs require asynchronous invoke" } };
          return;
        }
        const payload =
          rawPayload && typeof rawPayload === "object"
            ? (rawPayload as Record<string, unknown>)
            : undefined;
        // Sync IPC cannot await; kick async work and return ack. The bridge
        // rejects when the plugin is unloaded or times out, and a panel page
        // can call this at will, so the rejection must be observed here
        // rather than surfacing as an unhandled rejection in main.
        if (invalidRevealPayload(channel, rawPayload)) {
          event.returnValue = { ok: false, error: { code: "INVALID_ARGUMENT", message: "invalid reveal request" } };
          return;
        }
        const context = {
          senderId: event.sender.id, senderIsMainFrame: event.senderFrame === event.sender.mainFrame,
          userGesture: panelUserGesture(metadata, !!event.senderFrame && event.senderFrame === event.sender.mainFrame),
        };
        this.bridge(pluginId, channel, payload, context).catch((error) => {
          this.onBridgeError?.(pluginId, channel, error);
        });
        event.returnValue = { ok: true, accepted: true };
      },
    );

    ipcMain.handle(
      PLUGIN_PANEL_WINDOW_CONTROL_CHANNEL,
      async (event, rawAction: unknown) => {
        const window = this.windowForSender(event.sender.id);
        if (!window) throw new Error("invalid panel window control invoker");
        if (!isPluginPanelWindowControlAction(rawAction)) {
          throw new Error("unsupported panel window control action");
        }
        this.applyWindowControl(window, rawAction);
        return {
          maximized: !window.isDestroyed() && window.isMaximized(),
        };
      },
    );
  }

  ownsPanelSender(senderId: number, pluginId: string): boolean {
    return this.windowOwners.get(senderId) === pluginId && !!this.windowForSender(senderId);
  }

  private pluginIdForSender(senderId: number): string | null {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed() && win.webContents.id === senderId) return this.windowOwners.get(senderId) ?? null;
    }
    for (const resolve of this.senderResolvers) {
      const pluginId = resolve(senderId);
      if (pluginId) return pluginId;
    }
    return null;
  }

  private recordDroppedPaths(senderId: number, paths: readonly string[]): void {
    const now = Date.now();
    const pending = this.pendingDrops.get(senderId) ?? new Map<string, number>();
    for (const rawPath of paths.slice(0, 32)) {
      if (!rawPath) continue;
      pending.set(resolve(rawPath), now + DROPPED_PATH_TTL_MS);
    }
    if (pending.size) this.pendingDrops.set(senderId, pending);
  }

  private consumeDroppedPath(senderId: number, rawPath: unknown): string | null {
    if (typeof rawPath !== "string" || !rawPath) return null;
    const pending = this.pendingDrops.get(senderId);
    if (!pending) return null;
    const now = Date.now();
    for (const [path, expiresAt] of pending) {
      if (expiresAt <= now) pending.delete(path);
    }
    const path = resolve(rawPath);
    if (!pending.has(path)) {
      if (!pending.size) this.pendingDrops.delete(senderId);
      return null;
    }
    pending.delete(path);
    if (!pending.size) this.pendingDrops.delete(senderId);
    return path;
  }

  /**
   * The panel *window* a sender owns. Deliberately not routed through
   * `pluginIdForSender`: that also resolves docked views, and a docked view
   * asking for a window control must not reach the same plugin's separate
   * panel window.
   */
  private windowForSender(senderId: number): BrowserWindow | null {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed() && win.webContents.id === senderId) return win;
    }
    return null;
  }

  private applyWindowControl(
    window: BrowserWindow,
    action: PluginPanelWindowControlAction,
  ): void {
    switch (action) {
      case "getState":
        break;
      case "minimize":
        window.minimize();
        break;
      case "toggleMaximize":
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        break;
      case "contextMenu":
        this.showWidgetMenu(window);
        break;
      case "close":
        window.close();
        break;
    }
  }

  /**
   * A floating widget has no capsule, so its own context menu opens the host's
   * window menu instead. Without it the only way out of a widget would be a
   * plugin-authored close button, and a plugin that never added one would leave
   * a window the user cannot dismiss.
   *
   * Only a widget is registered in `widgetLocales`; a panel or docked view that
   * asks for this action gets nothing, because panels keep the capsule.
   */
  private showWidgetMenu(window: BrowserWindow): void {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    const locale = this.widgetLocales.get(window.webContents.id);
    if (locale === undefined) return;
    const labels = catalogs[resolveLocale(locale)].pluginPanelWidget;
    const menu = Menu.buildFromTemplate([
      {
        label: labels.alwaysOnTop,
        type: "checkbox",
        checked: window.isAlwaysOnTop(),
        click: (item) => {
          if (!window.isDestroyed()) window.setAlwaysOnTop(item.checked);
        },
      },
      { type: "separator" },
      {
        label: labels.minimize,
        click: () => {
          if (!window.isDestroyed()) window.minimize();
        },
      },
      {
        label: labels.close,
        click: () => {
          if (!window.isDestroyed()) window.close();
        },
      },
    ]);
    menu.popup({ window });
  }

  /**
   * Confine everything the panel's web contents can reach to the plugin's
   * declared domains. See `applyPluginEgressPolicy`, which the docked work-panel
   * view host shares.
   */
  private applyEgressPolicy(
    ses: Electron.Session,
    request: PluginPanelOpenRequest,
  ): void {
    applyPluginEgressPolicy(ses, {
      pluginId: request.pluginId,
      netDomains: request.netDomains,
      netAnyHost: request.netAnyHost,
      allowMicrophone: request.allowMicrophone,
      onBlockedRequest: this.onBlockedRequest,
    });
  }

  async open(request: PluginPanelOpenRequest): Promise<void> {
    const key = request.surface === "settings" ? `${request.pluginId}/settings` : request.pluginId;
    const url = pathToFileURL(request.htmlPath).toString();
    const input = request.surface !== "settings" && request.launcherPayload
      ? { url, value: request.launcherPayload } : undefined;
    const existing = this.windows.get(key);
    if (existing && !existing.isDestroyed()) {
      const contents = existing.webContents;
      this.launcherInputs.delete(contents);
      if (input) this.launcherInputs.set(contents, input);
      this.applyEgressPolicy(existing.webContents.session, request);
      await ensureOsMicrophone(request.allowMicrophone);
      if (existing.isDestroyed() || this.windows.get(key) !== existing) throw new Error("plugin window closed while opening");
      if (input && this.launcherInputs.get(contents) === input && !contents.isLoadingMainFrame() &&
          contents.getURL() === url) {
        contents.send("pi-plugin-panel-event:launcher:payload");
      }
      if (request.focus === false) {
        // Restoring a minimized window can activate it. Respect the user's minimize action.
        if (!existing.isMinimized() && !existing.isVisible()) existing.showInactive();
        return;
      }
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return;
    }

    const partition = pluginSessionPartition(request.pluginId);
    const ses = session.fromPartition(partition, { cache: true });
    if (this.wallpaperEngine) installWallpaperEngineProtocolForSession(ses, this.wallpaperEngine);
    this.applyEgressPolicy(ses, request);


    const widget = request.shape === "widget";
    const minSize = widget ? PLUGIN_PANEL_WIDGET_MIN_SIZE : PLUGIN_PANEL_MIN_SIZE;
    const win = new BrowserWindow({
      width: Math.max(minSize.width, request.width || (widget ? 220 : 480)),
      height: Math.max(minSize.height, request.height || (widget ? 220 : 360)),
      title: request.title,
      show: false,
      autoHideMenuBar: true,
      // The host theme is only a fallback; the preload samples the actual
      // plugin page colors after it has loaded and paints the chrome from them.
      backgroundColor: widget ? "#00000000" : builtinWindowBackground(request.theme),
      // Every platform uses the same frameless surface. A panel's visible window
      // controls are the preload's three-button capsule; a floating widget has
      // no chrome of its own — the plugin draws its silhouette edge to edge.
      frame: false,
      transparent: widget,
      // A transparent window would otherwise carry a rectangular native shadow
      // around an orb that is round; a widget draws its own glow instead.
      hasShadow: !widget,
      resizable: request.resizable ?? !widget,
      alwaysOnTop: widget && request.alwaysOnTop === true,
      // A floating widget is a desktop companion, not a taskbar entry, and it
      // has no capsule to restore from a maximized state.
      skipTaskbar: widget,
      maximizable: !widget,
      ...(widget ? { fullscreenable: false } : {}),
      webPreferences: {
        session: ses,
        preload: join(__dirname, "../preload/plugin-panel.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        additionalArguments: [
          `${PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX}${encodeURIComponent(request.locale)}`,
          `--pi-plugin-panel-theme=${request.theme}`,
          ...(widget ? [PLUGIN_PANEL_WIDGET_ARGUMENT] : []),
          ...(request.development
            ? ["--pi-plugin-panel-development=1"]
            : []),
        ],
      },
    });
    // A panel owns its visible surface; do not add a native application menu
    // to the window around the plugin's own UI.
    win.setMenu(null);
    suppressLinuxFramelessSystemMenu(win);

    // A panel gets exactly one web contents. `window.open` would otherwise mint
    // a chromeless window outside the egress policy applied above.
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    const sendWindowState = () => {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send(PLUGIN_PANEL_WINDOW_STATE_CHANNEL, {
        maximized: win.isMaximized(),
      });
    };
    win.on("maximize", sendWindowState);
    win.on("unmaximize", sendWindowState);
    win.webContents.on("did-finish-load", sendWindowState);

    // `closed` fires after the native window is gone. Copy the contents id
    // while the window is still alive; reading `webContents` later throws
    // "Object has been destroyed" and surfaces an uncaught main-process dialog.
    const webContentsId = win.webContents.id;
    const contents = win.webContents;
    let initialNavigation = true;
    contents.on("did-start-navigation", (_event, target, inPlace, mainFrame) => {
      if (!mainFrame || inPlace) return;
      if (!initialNavigation || target !== url) this.launcherInputs.delete(contents);
      initialNavigation = false;
    });
    contents.on("did-finish-load", () => {
      if (this.launcherInputs.has(contents) && contents.getURL() === url) {
        contents.send("pi-plugin-panel-event:launcher:payload");
      }
    });
    if (widget) this.widgetLocales.set(webContentsId, request.locale);
    if (!widget && request.surface !== "settings") this.captureEntries.set(webContentsId, url);
    win.on("closed", () => {
      this.pendingDrops.delete(webContentsId);
      this.captureEntries.delete(webContentsId);
      this.widgetLocales.delete(webContentsId);
      this.windowOwners.delete(webContentsId);
      this.launcherInputs.delete(contents);
      if (this.windows.get(key) === win) this.windows.delete(key);
    });

    this.windows.set(key, win);
    this.windowOwners.set(webContentsId, request.pluginId);
    if (input) this.launcherInputs.set(contents, input);
    try {
      await win.loadURL(url);
      if (win.isDestroyed() || this.windows.get(key) !== win) throw new Error("plugin window closed while loading");
      if (request.focus === false) win.showInactive();
      else win.show();
    } catch (error) {
      this.launcherInputs.delete(contents);
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  async close(pluginId: string, surface?: "panel" | "settings"): Promise<void> {
    const keys = surface === "panel" ? [pluginId] : surface === "settings" ? [`${pluginId}/settings`] : [pluginId, `${pluginId}/settings`];
    for (const key of keys) {
      const win = this.windows.get(key);
      // Host lifecycle cleanup must not be vetoed by plugin beforeunload code.
      if (win && !win.isDestroyed()) win.destroy();
      if (this.windows.get(key) === win) this.windows.delete(key);
    }
  }

  async closeAll(): Promise<void> {
    for (const win of [...this.windows.values()]) {
      if (!win.isDestroyed()) win.destroy();
    }
    this.windows.clear();
  }

  /**
   * Push a one-way event to every open plugin panel. The preload maps
   * `pluginBridge.on(event, handler)` to `pi-plugin-panel-event:<event>`, so
   * the host sends on that channel. Panels that do not subscribe are inert
   * receivers; the event names are fixed by the host (e.g. `appearance:changed`).
   */
  broadcast(event: string, payload: unknown, accepts?: (senderId: number) => boolean): void {
    const channel = `pi-plugin-panel-event:${event}`;
    for (const win of this.windows.values()) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      if (accepts && !accepts(win.webContents.id)) continue;
      try {
        win.webContents.send(channel, payload);
      } catch {
        // One panel that cannot receive must not starve the others.
      }
    }
  }
}
