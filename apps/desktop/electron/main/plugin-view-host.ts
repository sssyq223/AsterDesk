import type { PluginViewSelection } from "@asterdesk/plugin-sdk";
import { session, shell, type BrowserWindow } from "electron";
import { workPanelSurfaces, type WorkPanelSurface } from "./work-panel-surface";
import { DetachedPluginView } from "./plugin-view-placement";
import { sameWorkPanelGuestOwner, type WorkPanelGuestOwner } from "../shared/work-panel-guests";
import { pluginViewContextGone, type PluginViewContext, type RemovedViewContext } from "./plugin-view-scope";
import { join } from "node:path";
import { parseAllowedExternalUrl } from "./safe-open-external";
import {
  PLUGIN_VIEW_LOCATION_EVENT,
  PLUGIN_VIEW_LOCATION_PARAM,
  normalizeLocation,
  planLocationDelivery,
  viewEntryUrl,
} from "./plugin-view-location";
import {
  applyPluginEgressPolicy,
  pluginSessionPartition,
  type PluginPanelBlockedRequest,
} from "./plugin-panel-host";
import {
  PLUGIN_PANEL_EMBEDDED_ARGUMENT,
  PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX,
  type PluginPanelTheme,
} from "../shared/plugin-panel-chrome";

/**
 * Re-exported so the location contract stays addressable through the module
 * that owns the view lifecycle. The rules themselves live in
 * `plugin-view-location.ts`, free of Electron, so they stay unit-testable.
 */
export { PLUGIN_VIEW_LOCATION_EVENT, PLUGIN_VIEW_LOCATION_PARAM, viewEntryUrl };

/**
 * Plugin-contributed work panel views (ADR 0104).
 *
 * A view is the same isolated web page as a `ui.panel` window — sandboxed
 * preload, per-plugin persisted partition, `net.domains` egress allowlist — but
 * composited inside the main window at a rect the renderer measures, exactly as
 * `BrowserPane` does for the preview browser. The renderer stays the visibility
 * authority: a `WebContentsView` always draws above renderer content, so it
 * must be hidden whenever the view is not the active panel surface or a
 * blocking overlay is open.
 *
 * Views are cached rather than destroyed on tab switch so a plugin keeps its
 * scroll position and in-page state, bounded by `MAX_LIVE_VIEWS` so a user who
 * browses many plugins does not accumulate renderer processes forever.
 */

/** Live views kept warm; the least recently shown one is evicted past this. */
const MAX_LIVE_VIEWS = 4;

export type PluginViewOpenRequest = {
  runtimeId?: string;
  pluginId: string;
  viewId: string;
  instance?: string;
  /** Explicit editor opt-in; selected only when creating a new surface. */
  layout?: "focus" | "wideSplit" | "split";
  title?: string;
  context?: PluginViewContext;
  locale: string;
  theme: PluginPanelTheme;
  /** Absolute path to the view's HTML entry. */
  htmlPath: string;
  /** Egress allowlist from `manifest.net.domains`. */
  netDomains?: readonly string[];
  /** Effective host grant, never inferred from the manifest alone. */
  netAnyHost?: boolean;
  /**
   * What this view should show, when the opener knows (D320 follow-up).
   *
   * A work-panel view is opened either from the tool launcher, which has no
   * specific subject, from a chat file reference, which does, or by a plan or
   * goal approval artifact, whose host-chosen view receives the artifact path
   * (D452). The value is
   * opaque to the host: it travels as the entry URL's `piViewOpen` query
   * parameter on creation and as the `view:open` event afterwards, and the
   * plugin decides what it means. `pi.browser` uses its own chrome channel
   * instead and never receives this.
   */
  location?: string;
  openRequestId?: string;
  /** Main-only delivery guards; never serialize these into the guest URL. */
  selection?: PluginViewSelection & { current: () => boolean; projectPath: string | null };
};

export type PluginViewBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type LiveView = {
  runtimeId?: string;
  key: string;
  pluginId: string;
  viewId: string;
  instance?: string;
  layout?: PluginViewOpenRequest["layout"];
  title?: string;
  detached?: DetachedPluginView;
  context?: PluginViewContext;
  view: WorkPanelSurface;
  /** Absolute path to this view's HTML entry; its URL is rebuilt from it. */
  htmlPath: string;
  /** Monotonic counter; lowest value is the least recently shown. */
  usedAt: number;
  /**
   * What this view should show, or null when nothing specific was requested.
   * The page reads it from its own URL, so this is also the value a later
   * request is re-delivered against.
   */
  location: string | null;
  openRequestId?: string;
  /** False until the first document finished loading. */
  loaded: boolean;
  selection?: PluginViewOpenRequest["selection"];
};

export function pluginViewKey(pluginId: string, viewId: string, instance?: string): string {
  const ref = `${pluginId}/${viewId}`;
  return instance ? `${ref}#${instance}` : ref;
}

export class PluginViewHost {
  private views = new Map<string, LiveView>();
  private window: BrowserWindow | null = null;
  /** The one view currently attached to the window, if any. */
  private visibleKey: string | null = null;
  private dockSelectionKey: string | null = null;
  private bounds: PluginViewBounds = { x: 0, y: 0, width: 0, height: 0 };
  private clock = 0;
  private onBlockedRequest?: PluginPanelBlockedRequest;

  constructor(onBlockedRequest?: PluginPanelBlockedRequest) {
    this.onBlockedRequest = onBlockedRequest;
  }

  /**
   * Fired when the visible plugin view changes. The work-panel browser guest
   * clamps itself to this rect so it cannot cover chat/composer.
   */
  onSurface?: (
    surface: {
      pluginId: string;
      viewId: string;
      visible: boolean;
      bounds: PluginViewBounds;
      surfaceView: WorkPanelSurface;
    } | null,
  ) => void;

  /**
   * Push a one-way event to every live docked view. Detached panel windows
   * are broadcast separately by `PluginPanelHost`; both surfaces share the
   * preload channel `pi-plugin-panel-event:<event>`.
   */
  broadcast(event: string, payload: unknown, accepts?: (senderId: number) => boolean): void {
    const channel = `pi-plugin-panel-event:${event}`;
    for (const entry of this.views.values()) {
      const wc = entry.view.webContents;
      if (!wc || wc.isDestroyed() || (accepts && !accepts(wc.id))) continue;
      try {
        wc.send(channel, payload);
      } catch {
        // One view that cannot receive must not starve the others.
      }
    }
  }

  setWindow(window: BrowserWindow | null): void {
    if (this.window === window) return;
    this.detachVisible();
    this.window = window;
    workPanelSurfaces.setWindow(window);
  }

  /** Whether a live web contents exists for this view. */
  has(pluginId: string, viewId: string, instance?: string): boolean {
    const entry = this.views.get(pluginViewKey(pluginId, viewId, instance));
    return Boolean(entry && !entry.view.destroyed);
  }

  /**
   * The plugin owning a web contents, so `PluginPanelHost` can accept bridge
   * calls from docked views on the same channel it serves panel windows.
   */
  pluginIdForSender(senderId: number): string | null {
    for (const entry of this.views.values()) {
      const wc = entry.view.webContents;
      if (wc && !wc.isDestroyed() && wc.id === senderId) return entry.pluginId;
    }
    return null;
  }

  /** Current file-entry identity for layout, placement and live capture. Hidden cache entries never qualify. */
  visibleViewForSender(senderId: number | undefined, includeDetached = false) {
    for (const entry of this.views.values()) {
      const wc = entry.view.webContents;
      const detached = includeDetached && entry.detached?.viewport();
      const docked = entry.key === this.visibleKey && this.window && !this.window.isDestroyed() &&
        this.window.isVisible() && !this.window.isMinimized() && entry.view.visible;
      if ((!detached && !docked) || !entry.loaded || !wc || wc.isDestroyed() || wc.id !== senderId ||
          wc.isLoadingMainFrame() || wc.getURL().split(/[?#]/, 1)[0] !== viewEntryUrl(entry.htmlPath, null)) continue;
      return { pluginId: entry.pluginId, viewId: entry.viewId, instance: entry.instance,
        context: entry.context, owner: entry.view.owner, htmlPath: entry.htmlPath, runtimeId: entry.runtimeId,
        layout: entry.layout, placement: entry.detached ? "detached" as const : "docked" as const };
    }
    return null;
  }

  captureSurfaceForSender(senderId: number): { width: number; height: number } | null {
    if (!this.visibleViewForSender(senderId, true)) return null;
    const entry = [...this.views.values()].find(item => item.view.webContents?.id === senderId);
    if (!entry) return null;
    if (entry.detached) return entry.detached.viewport();
    const { width, height } = entry.view.bounds;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  setPlacement(pluginId: string, senderId: number, placement: "docked" | "detached"): void {
    const identity = this.visibleViewForSender(senderId, true);
    const entry = [...this.views.values()].find(item => item.view.webContents?.id === senderId);
    if (!entry || identity?.pluginId !== pluginId || entry.layout !== "focus" || !entry.view.native) {
      throw new Error("PERMISSION_DENIED: placement needs a live opt-in editor view");
    }
    if ((placement === "detached") === !!entry.detached) return;
    if (placement === "docked") { this.dock(entry); return; }
    if ([...this.views.values()].some(item => item.pluginId === pluginId && item.detached)) {
      throw new Error("PERMISSION_DENIED: this plugin already has a detached view");
    }
    const wasDocked = this.visibleKey === entry.key;
    if (wasDocked) this.detachVisible();
    try {
      entry.detached = new DetachedPluginView(entry.view, entry.title ?? entry.viewId, () => this.dock(entry));
    } catch (error) {
      if (wasDocked) this.dock(entry);
      throw error;
    }
    entry.view.webContents?.send("pi-plugin-panel-event:view:placement", { placement: "detached" });
  }

  private dock(entry: LiveView): void {
    entry.detached?.release();
    entry.detached = undefined;
    if (this.views.get(entry.key) !== entry || entry.view.destroyed) return;
    // Never steal the dock from a newer tab, hidden panel or overlay.
    if (this.dockSelectionKey === entry.key && !this.visibleKey && this.window && !this.window.isDestroyed()) {
      entry.view.setBounds(this.bounds);
      entry.view.setVisible(true);
      this.visibleKey = entry.key;
      this.emitSurface();
    }
    entry.view.webContents?.send("pi-plugin-panel-event:view:placement", { placement: "docked" });
  }

  /** Never route a selected-session response to a panel, another instance or an unrelated cached page. */
  matchesSessionSender(senderId: number | undefined, pluginId: string, runtimeId: string, sessionId: string, project?: string | null): boolean {
    for (const entry of this.views.values()) {
      const wc = entry.view.webContents;
      if (!wc || wc.isDestroyed() || wc.id !== senderId || entry.pluginId !== pluginId || entry.runtimeId !== runtimeId) continue;
      const context = entry.context;
      if (!context || (entry.view.owner?.sessionId && entry.view.owner.sessionId !== sessionId)) return false;
      return context.scope === "global" || ((context.scope !== "session" || context.sessionId === sessionId) &&
        (project === undefined || context.projectPath === project));
    }
    return false;
  }

  isVisibleViewSender(senderId: number | undefined, pluginId: string, viewId: string, instance?: string, expectedHtml?: string): boolean {
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : undefined;
    const wc = entry?.view.webContents;
    return this.visibleKey === pluginViewKey(pluginId, viewId, instance) &&
      Boolean(this.window && !this.window.isDestroyed() && entry?.view.visible &&
        wc && !wc.isDestroyed() && wc.id === senderId &&
        (expectedHtml === undefined || (entry.htmlPath === expectedHtml &&
          wc.getURL().split(/[?#]/, 1)[0] === viewEntryUrl(expectedHtml, null))));
  }

  /**
   * Create the view if needed and mark it as the most recently used. Nothing is
   * attached here: the renderer follows with `setBounds` / `setVisible` once it
   * has measured the panel surface.
   *
   * Re-opening an already live view re-delivers its location — a second click
   * on the same chat reference is a request to show that file, not a cache
   * hit — and never tears the view down, so unsaved work inside a plugin is
   * not discarded by navigation.
   */
  open(request: PluginViewOpenRequest): void {
    const key = pluginViewKey(request.pluginId, request.viewId, request.instance);
    const location = normalizeLocation(request.location);
    const existing = this.views.get(key);
    if (existing && !existing.view.destroyed) {
      existing.usedAt = ++this.clock;
      this.deliverLocation(existing, location, request.openRequestId);
      if (request.selection) {
        existing.selection = request.selection;
        this.deliverSelection(existing);
      }
      return;
    }
    const view = this.createView(request);
    const entry: LiveView = {
      runtimeId: request.runtimeId,
      key,
      pluginId: request.pluginId,
      viewId: request.viewId,
      instance: request.instance,
      layout: request.layout,
      title: request.title,
      context: request.context,
      selection: request.selection,
      view,
      htmlPath: request.htmlPath,
      usedAt: ++this.clock,
      location,
      openRequestId: request.openRequestId,
      loaded: false,
    };
    this.views.set(key, entry);
    void view.ready.then((wc) => {
      wc.once("destroyed", () => { if (this.views.get(key) === entry) this.destroy(key); });
      wc.once("did-finish-load", () => {
        entry.loaded = true;
        this.deliverSelection(entry);
      });
    }).catch(() => {});
    this.load(entry);
    this.evictBeyondLimit();
  }

  /**
   * Hand a view the subject it should show.
   *
   * A document that has not finished loading cannot have subscribed to the
   * event yet, so the location is written into its URL and the load restarted;
   * nothing has run, so nothing is lost. Once loaded, the view subscribes and
   * is told through the same preload event channel as every other panel event.
   */
  private deliverLocation(entry: LiveView, location: string | null, requestId?: string): void {
    const delivery = planLocationDelivery(entry.location, location, entry.loaded, entry.openRequestId, requestId);
    if (requestId && location) entry.openRequestId = requestId;
    if (delivery.kind === "none") return;
    // The page reads its subject from the URL it was loaded with, so the
    // remembered value has to follow every accepted request.
    entry.location = delivery.location;
    if (delivery.kind === "reload") {
      this.load(entry);
      return;
    }
    const wc = entry.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.send(`pi-plugin-panel-event:${PLUGIN_VIEW_LOCATION_EVENT}`, {
      path: delivery.location,
    });
  }

  clearSelections(): void {
    for (const entry of this.views.values()) entry.selection = undefined;
  }

  private deliverSelection(entry: LiveView): void {
    if (!entry.loaded || !entry.selection) return;
    const { sessionId, text, current } = entry.selection;
    entry.selection = undefined;
    const wc = entry.view.webContents;
    if (this.views.get(entry.key) !== entry || !wc || wc.isDestroyed() || !current()) return;
    // A guest may have navigated away from the declared entry since it was opened.
    if (wc.getURL().split(/[?#]/, 1)[0] !== viewEntryUrl(entry.htmlPath, null)) return;
    wc.send("pi-plugin-panel-event:view:selection", { sessionId, text });
  }

  private load(entry: LiveView): void {
    const target = viewEntryUrl(entry.htmlPath, entry.location);
    void entry.view.ready.then(async wc => {
      if (entry.view.destroyed || target !== viewEntryUrl(entry.htmlPath, entry.location)) return;
      await wc.loadURL(target);
    }).catch(() => {
      // A superseded load must not drop the replacement page's excerpt.
      if (target === viewEntryUrl(entry.htmlPath, entry.location)) entry.selection = undefined;
    });
  }

  setBounds(bounds: PluginViewBounds): void {
    this.bounds = {
      x: Math.max(0, Math.round(Number(bounds.x) || 0)),
      y: Math.max(0, Math.round(Number(bounds.y) || 0)),
      width: Math.max(0, Math.round(Number(bounds.width) || 0)),
      height: Math.max(0, Math.round(Number(bounds.height) || 0)),
    };
    const visible = this.visibleKey ? this.views.get(this.visibleKey) : null;
    visible?.view.setBounds(this.bounds);
    this.emitSurface();
  }

  /**
   * Show exactly one view, or none.
   *
   * Only one work panel surface is on screen at a time, so showing a view
   * implicitly detaches whichever was attached before. That keeps a stale view
   * from lingering above the renderer when the user switches tabs quickly.
   */
  setVisible(pluginId: string, viewId: string, visible: boolean, owner?: WorkPanelGuestOwner, instance?: string): void {
    const key = pluginViewKey(pluginId, viewId, instance);
    if (!visible) {
      // A project page can have been rebound to another chat without reopening.
      if (instance && owner && !sameWorkPanelGuestOwner(owner, this.views.get(key)?.view.owner)) return;
      if (this.dockSelectionKey === key) this.dockSelectionKey = null;
      if (this.visibleKey === key) this.detachVisible();
      return;
    }
    const entry = this.views.get(key);
    if (!entry) return;
    this.dockSelectionKey = key;
    if (entry.detached) {
      if (this.visibleKey) this.detachVisible();
      return;
    }
    entry.view.owner = owner;
    if (this.visibleKey && this.visibleKey !== key) this.detachVisible();
    entry.usedAt = ++this.clock;
    if (!this.window || this.window.isDestroyed()) return;
    entry.view.setVisible(true);
    entry.view.setBounds(this.bounds);
    this.visibleKey = key;
    this.emitSurface();
  }

  close(pluginId: string, viewId: string, instance?: string, owner?: WorkPanelGuestOwner): void {
    const key = pluginViewKey(pluginId, viewId, instance);
    // A stale close must not destroy the project page another tab is using.
    if (instance && owner && key === this.visibleKey &&
        !sameWorkPanelGuestOwner(owner, this.views.get(key)?.view.owner)) return;
    this.destroy(key);
  }

  closeContext(gone: RemovedViewContext): void {
    for (const [key, entry] of this.views) {
      if (entry.selection && pluginViewContextGone({ scope: "session", sessionId: entry.selection.sessionId,
        projectPath: entry.selection.projectPath }, gone)) entry.selection = undefined;
      if (pluginViewContextGone(entry.context, gone)) this.destroy(key);
      else if ("sessionId" in gone && entry.view.owner?.sessionId === gone.sessionId) {
        if (entry.detached) this.destroy(key);
        else if (entry.context?.scope === "project" && this.visibleKey === key) this.detachVisible();
      }
    }
  }

  /** Drop every view a plugin owns — disable, uninstall, reload, or crash. */
  closePlugin(pluginId: string): void {
    for (const [key, entry] of [...this.views]) {
      if (entry.pluginId === pluginId) this.destroy(key);
    }
  }

  dispose(): void {
    for (const key of [...this.views.keys()]) this.destroy(key);
  }

  private destroy(key: string): void {
    const entry = this.views.get(key);
    if (!entry) return;
    if (this.visibleKey === key) this.detachVisible();
    if (this.dockSelectionKey === key) this.dockSelectionKey = null;
    entry.detached?.release();
    entry.detached = undefined;
    entry.selection = undefined;
    this.views.delete(key);
    entry.view.destroy();
  }

  private detachVisible(): void {
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : null;
    this.visibleKey = null;
    entry?.view.setVisible(false);
    this.emitSurface();
  }

  private emitSurface(): void {
    if (!this.onSurface) return;
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : undefined;
    if (!entry) {
      this.onSurface(null);
      return;
    }
    this.onSurface({
      pluginId: entry.pluginId,
      viewId: entry.viewId,
      visible: true,
      bounds: this.bounds,
      surfaceView: entry.view,
    });
  }

  /** Evict least-recently-shown views, never the one currently on screen. */
  private evictBeyondLimit(): void {
    while (this.views.size > MAX_LIVE_VIEWS) {
      const candidates = [...this.views.values()]
        .filter((entry) => entry.key !== this.visibleKey && !entry.detached)
        .sort((a, b) => a.usedAt - b.usedAt);
      const oldest = candidates[0];
      if (!oldest) return;
      this.destroy(oldest.key);
    }
  }

  private createView(request: PluginViewOpenRequest): WorkPanelSurface {
    const ses = session.fromPartition(pluginSessionPartition(request.pluginId), {
      cache: true,
    });
    applyPluginEgressPolicy(ses, {
      pluginId: request.pluginId,
      netDomains: request.netDomains,
      netAnyHost: request.netAnyHost,
      onBlockedRequest: this.onBlockedRequest,
    });

    const view = workPanelSurfaces.create({
        partition: pluginSessionPartition(request.pluginId),
        preload: join(__dirname, "../preload/plugin-panel.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        additionalArguments: [
          `${PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX}${encodeURIComponent(request.locale)}`,
          `--pi-plugin-panel-theme=${request.theme}`,
          PLUGIN_PANEL_EMBEDDED_ARGUMENT,
        ],
    }, "plugin", request.layout === "focus" ? "native" : undefined);
    void view.ready.then((wc) => {
    // A docked view gets exactly one web contents. `window.open` would mint a
    // chromeless window outside the egress policy applied above.
    wc.setWindowOpenHandler(({ url }) => {
      const allowed = parseAllowedExternalUrl(url);
      if (allowed) void shell.openExternal(allowed);
      return { action: "deny" };
    });
    }).catch(() => {});
    return view;
  }
}
