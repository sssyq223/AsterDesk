import type { BrowserState } from "@asterdesk/shared";
import type { BrowserPane } from "./browser-view";
import { BrowserCdp } from "./browser-cdp";
import { planNavigateTab } from "./browser-tab-plan";
import type { NavigateTabPlan } from "./browser-tab-plan";
import { isRemoteFavicon } from "./favicon-data";
import { inlineFavicon } from "./favicon-inline";

export type { NavigateTabPlan, planNavigateTab } from "./browser-tab-plan";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const BROWSER_PLUGIN_ID = "pi.browser";
export const BROWSER_VIEW_ID = "browser";

export type BrowserRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserNavigateInput = {
  url?: string;
  path?: string;
  /**
   * Open in a fresh tab instead of the agent's own browsing tab.
   *
   * Defaults to reusing one tab: a browsing session is a sequence of pages in
   * the same place, and a new tab per URL buries the user's own pages under it.
   * Set this only when the previous page has to stay on screen.
   */
  newTab?: boolean;
};

/**
 * Translate a plugin-page hole into window coordinates and clamp it so the
 * guest cannot cover chat/composer outside the calling plugin view.
 */
export function clampGuestBounds(
  view: BrowserRect,
  hole: BrowserRect,
): BrowserRect | null {
  const x = Math.max(view.x, view.x + hole.x);
  const y = Math.max(view.y, view.y + hole.y);
  const right = Math.min(view.x + view.width, view.x + hole.x + hole.width);
  const bottom = Math.min(view.y + view.height, view.y + hole.y + hole.height);
  const width = Math.floor(right - x);
  const height = Math.floor(bottom - y);
  if (width < 1 || height < 1) return null;
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    width,
    height,
  };
}

function asRect(value: unknown): BrowserRect | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const x = Number(record.x);
  const y = Number(record.y);
  const width = Number(record.width);
  const height = Number(record.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  return { x, y, width, height };
}

export type BrowserHostDeps = {
  pane: BrowserPane;
  isPluginLoaded: (pluginId: string) => boolean;
  getFileRoot: (sessionId?: string) => Promise<string | null>;
  getScratchDir?: (sessionId?: string) => string | null;
  onState: (state: BrowserState) => void;
  /** Agent navigations can materialize a distinct work-panel browser tab. */
  onNavigate?: (sessionId: string | undefined, location: string) => void;
};

type ChromeSurface = {
  pluginId: string;
  viewId: string;
  visible: boolean;
  bounds: BrowserRect;
};

/**
 * Public `pi.browser.*` implementation: one host-owned guest WebContentsView,
 * driven by plugin chrome through a clamped hole, plus CDP for the agent.
 */
export class BrowserHost {
  private readonly pane: BrowserPane;
  private readonly cdp = new BrowserCdp((wc, connected) => {
    this.pane.setAgentConnected(wc.id, connected);
  });
  private readonly deps: BrowserHostDeps;
  private chrome: ChromeSurface | null = null;
  private hole: BrowserRect | null = null;
  private holePluginId: string | null = null;
  private chromeSessionId: string | null = null;
  private chromeTabId: string | null = null;
  /**
   * The tab the agent browses in. Kept stable across navigations so a browsing
   * session stays one tab and the user's own pages are not pushed aside.
   */
  private readonly agentTabs = new Map<string, string>();
  private get agentTabId(): string | undefined {
    return this.agentTabs.get(this.chromeSessionId ?? "");
  }
  private set agentTabId(tabId: string | undefined) {
    const owner = this.chromeSessionId ?? "";
    if (tabId) this.agentTabs.set(owner, tabId);
    else this.agentTabs.delete(owner);
  }
  private readonly locations = new Map<string, string>();
  private started = false;

  constructor(deps: BrowserHostDeps) {
    this.deps = deps;
    this.pane = deps.pane;
  }

  setChromeSurface(surface: ChromeSurface | null): void {
    this.chrome = surface;
    this.applyGuest();
  }

  ownsChromeSession(sessionId?: string, tabId?: string): boolean {
    return this.chromeSessionId === (sessionId?.trim() || null) &&
      this.chromeTabId === (tabId?.trim() || null);
  }

  isChromeTab(tabId: string): boolean {
    return this.chromeTabId === tabId.trim();
  }

  setChromeSession(sessionId: string | undefined, tabId?: string): void {
    const next = sessionId?.trim() || null;
    const nextTab = tabId?.trim() || null;
    // A pending guest still needs its name when the renderer re-reports the same
    // session. An agent navigation creates that guest *before* the renderer owns
    // a tab id, so the first report arrived with no pending guest to adopt; the
    // second report repeats identical arguments and used to return early,
    // stranding the guest as permanently unnamed.
    // Publish adoption under its new visible owner, never the previous tab.
    this.chromeSessionId = next;
    this.chromeTabId = nextTab;
    if (this.pane.adoptPending(nextTab ?? undefined, next ?? undefined)) {
      if (nextTab) this.agentTabId = nextTab;
      this.pane.setTabId(nextTab ?? undefined);
      this.started = true;
      this.applyGuest();
      return;
    }
    // Reconcile even an unchanged chrome ID: an agent may have selected a pending guest.
    this.pane.setTabId(nextTab ?? (next ? `session:${encodeURIComponent(next)}:browser` : undefined));
    this.started = this.pane.hasPage();
    this.applyGuest();
    const key = nextTab ?? next;
    if (key) void this.rebindLocation(key, next ?? undefined);
  }

  /**
   * Content-relative hole inside the calling plugin view. Last writer wins
   * (v1 is a singleton guest).
   */
  setGuestHole(pluginId: string, hole: unknown): BrowserRect | null {
    const rect = asRect(hole);
    if (!rect) {
      this.hole = null;
      this.holePluginId = pluginId;
      this.applyGuest();
      return null;
    }
    this.hole = rect;
    this.holePluginId = pluginId;
    this.applyGuest();
    return rect;
  }

  setGuestVisible(pluginId: string, visible: boolean): void {
    if (!visible && this.holePluginId === pluginId) {
      this.pane.setVisible(false);
      return;
    }
    if (visible) this.applyGuest();
  }
  rememberLocation(sessionId: string | undefined, location: string, tabId?: string): void {
    const id = tabId?.trim() || sessionId?.trim();
    const value = location.trim();
    if (!id || !value) return;
    this.locations.set(id, value);
  }

  async navigate(
    input: BrowserNavigateInput,
    sessionId?: string,
    announce = true,
    tabId?: string,
  ): Promise<BrowserState | null> {
    const target = String(input.path ?? input.url ?? "").trim();
    if (!target) return this.pane.getState();
    const background =
      Boolean(sessionId) &&
      Boolean(this.chromeSessionId) &&
      sessionId !== this.chromeSessionId;
    const locationKey = tabId?.trim() ||
      (sessionId ? sessionId.trim() : this.chromeTabId ?? this.chromeSessionId ?? undefined);
    this.rememberLocation(sessionId ?? this.chromeSessionId ?? undefined, target, locationKey);
    // A browsing session is a run of pages in one place, not one tab per URL:
    // the agent keeps one tab and navigates inside it, so the user's own pages
    // are never buried. See `planNavigateTab` for the full rule set.
    const plan = planNavigateTab({
      announce,
      newTab: input.newTab,
      tabId,
      chromeTabId: this.chromeTabId,
      agentTabId: this.agentTabId,
    });
    if (background) {
      // Queue the owning session's tab, never rebind the visible session's guest.
      this.deps.onNavigate?.(sessionId, target);
      return null;
    }
    const owner = this.chromeSessionId;
    const chromeTab = this.chromeTabId;
    const root = await this.deps.getFileRoot(sessionId ?? owner ?? undefined);
    if (owner !== this.chromeSessionId || chromeTab !== this.chromeTabId) {
      throw new Error("Browser session changed before navigation started");
    }
    if (plan.announceNewTab) this.pane.beginPendingTab(target, sessionId ?? owner ?? undefined);
    this.started = true;
    // Bind/create the guest before announcing it; renderer adoption may race
    // with load completion, but must never create a second guest for the URL.
    const loading = this.pane.navigateAndWait(target, root, undefined, plan.tab);
    if (plan.announceNewTab) this.deps.onNavigate?.(sessionId ?? owner ?? undefined, target);
    const state = await loading;
    if (owner === this.chromeSessionId) {
      this.applyGuest();
      if (state) this.deps.onState(state);
    }
    return state;
  }

  action(action: "back" | "forward" | "reload" | "stop"): void {
    this.pane.action(action);
  }

  getState(): BrowserState | null {
    return this.pane.getState();
  }

  async getHistory() {
    const entries = await this.pane.history.list();
    // Icons have to be inlined here: the browser chrome is a plugin view under
    // an egress allowlist, so it cannot fetch a remote icon itself. This covers
    // both entries recorded before inlining existed and entries that never got
    // an icon at all - `page-favicon-updated` only fires for pages that declare
    // one, and a short visit can finish loading before it does.
    return await Promise.all(
      entries.map(async (entry) => {
        const inlined = await this.pane.history.ensureFavicon(entry, (url) =>
          inlineFavicon(url),
        );
        return inlined ? { ...entry, favicon: inlined } : entry;
      }),
    );
  }
  removeHistory(url: unknown) { return this.pane.history.remove(url); }
  clearHistory() { return this.pane.history.clear(); }

  openExternal(): void {
    this.pane.openExternal();
  }

  async snapshot(): Promise<{
    tree: string;
    url: string;
    title: string;
    favicon?: string;
  }> {
    const wc = this.requireWebContents();
    const snapshot = await this.cdp.snapshot(wc);
    const state = this.pane.getState();
    return state?.favicon ? { ...snapshot, favicon: state.favicon } : snapshot;
  }

  async screenshot(
    input: { fullPage?: boolean } = {},
    sessionId?: string,
  ): Promise<{ mimeType: string; data: string; path?: string }> {
    const wc = this.requireWebContents();
    const shot = await this.cdp.screenshot(wc, input);
    const scratch = this.deps.getScratchDir?.(sessionId ?? this.chromeSessionId ?? undefined);
    if (!scratch) return shot;
    try {
      mkdirSync(scratch, { recursive: true });
      const path = join(scratch, `browser-screenshot-${Date.now()}.jpg`);
      writeFileSync(path, Buffer.from(shot.data, "base64"));
      return { ...shot, path };
    } catch {
      return shot;
    }
  }

  async click(uid: string): Promise<{ x: number; y: number; label: string }> {
    return this.cdp.click(this.requireWebContents(), uid);
  }

  async fill(
    uid: string,
    text: string,
  ): Promise<{ label: string }> {
    return this.cdp.fill(this.requireWebContents(), uid, text);
  }

  async evaluate(expression: string): Promise<unknown> {
    return this.cdp.evaluate(this.requireWebContents(), expression);
  }

  console(limit?: number): { messages: ReturnType<BrowserCdp["console"]> } {
    this.ensureCdp();
    return { messages: this.cdp.console(limit) };
  }

  async cdpCommand(method: string, params?: unknown): Promise<unknown> {
    return this.cdp.send(this.requireWebContents(), method, params);
  }

  /**
   * Host `BrowserPreview` facade: plugin must be enabled; the guest loads the
   * workspace file only when that session's chrome is visible (D142).
   */
  async previewWorkspaceFile(
    sessionId: string,
    path: string,
    root: string,
  ): Promise<{ ok: true } | { ok: false; content: string }> {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      return {
        ok: false,
        content:
          "BrowserPreview: the Browser plugin is disabled. Enable pi.browser in Plugins to preview HTML.",
      };
    }
    this.rememberLocation(sessionId, path);
    const background =
      Boolean(this.chromeSessionId) && this.chromeSessionId !== sessionId;
    if (!background) this.pane.setTabId(undefined);
    if (!background) {
      this.started = true;
      await this.pane.navigateAndWait(path, root);
      this.applyGuest();
    }
    return { ok: true };
  }

  disposeGuest(): void {
    this.cdp.detach(this.pane.getWebContents() ?? undefined);
    this.pane.dispose();
    this.agentTabs.clear();
    this.started = false;
    this.hole = null;
    this.holePluginId = null;
  }

  /** Release one closed tab's page; the other tabs keep their live state. */
  disposeTab(tabId: string): void {
    this.pane.disposeTab(tabId);
    this.locations.delete(tabId.trim());
    if (this.chromeTabId === tabId.trim()) {
      this.chromeTabId = null;
      this.started = false;
    }
    // The agent's browsing tab may be the one that just closed. Forgetting it
    // makes the next navigation open a tab of its own instead of loading into
    // a guest that no longer exists.
    for (const [owner, agentTab] of this.agentTabs) {
      if (agentTab === tabId.trim()) this.agentTabs.delete(owner);
    }
  }

  private guestBounds(): BrowserRect | null {
    if (!this.chrome?.visible || !this.hole) return null;
    if (this.holePluginId !== this.chrome.pluginId) return null;
    return clampGuestBounds(this.chrome.bounds, this.hole);
  }

  private applyGuest(): void {
    const bounds = this.guestBounds();
    const url = this.pane.getState()?.url;
    if (!bounds || (!this.started && !url)) {
      this.pane.setVisible(false);
      return;
    }
    this.pane.setBounds(bounds);
    this.pane.setVisible(true);
  }

  private async rebindLocation(key: string, sessionId?: string): Promise<void> {
    const location = this.locations.get(key);
    if (!location) return;
    // Restoring a tab that already holds its page must not reload it: the live
    // guest still carries the user's scroll position, form input and script
    // state, and `navigateAndWait` would throw all of that away.
    if (this.pane.hasPage()) {
      this.started = true;
      this.applyGuest();
      return;
    }
    const root = await this.deps.getFileRoot(sessionId ?? this.chromeSessionId ?? undefined);
    if (key !== (this.chromeTabId ?? this.chromeSessionId)) return;
    this.started = true;
    await this.pane.navigateAndWait(location, root, undefined, this.chromeTabId ?? undefined);
    this.applyGuest();
  }

  private requireWebContents() {
    // Agent actions belong to the agent's own tab. Without this, switching tabs
    // by hand would silently redirect the next click or snapshot onto whatever
    // page the user happens to be looking at.
    if (this.agentTabId && this.agentTabId !== this.chromeTabId) {
      this.pane.setTabId(this.agentTabId);
    }
    // An agent action is the first moment this guest is known to be the page the
    // user is looking at, so name the pending guest here. Waiting for the
    // renderer to re-report the session kept the tab unnamed for the whole turn
    // - it has no reason to repeat an unchanged session - and an unnamed guest
    // cannot carry a title or an agent badge.
    const adoptTarget = this.agentTabId ?? this.chromeTabId;
    if (adoptTarget) this.pane.adoptPending(adoptTarget, this.chromeSessionId ?? undefined);
    this.pane.assertNavigationReady();
    const wc = this.pane.getWebContents();
    if (!wc || wc.isDestroyed()) {
      throw Object.assign(new Error("browser guest is not available"), {
        code: "UNAVAILABLE",
      });
    }
    return wc;
  }

  private ensureCdp(): void {
    const wc = this.pane.getWebContents();
    if (wc && !wc.isDestroyed()) void this.cdp.attach(wc);
  }
}
