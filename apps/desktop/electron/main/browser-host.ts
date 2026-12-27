import type { BrowserState } from "@asterdesk/shared";
import type { BrowserPane } from "./browser-view";
import { resolveBrowserTarget, resolveLocalFile, type BrowserFileRoot } from "./browser-file-target";
import { BrowserCdp } from "./browser-cdp";
import { BrowserActivity, type BrowserActivityContext } from "./browser-activity";
import { planNavigateTab } from "./browser-tab-plan";
import type { NavigateTabPlan } from "./browser-tab-plan";
import { isRemoteFavicon } from "./favicon-data";
import { inlineFavicon } from "./favicon-inline";
import { isAllowedHttpUrl } from "./safe-open-external";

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
  getFileRoots: (sessionId?: string) => Promise<readonly BrowserFileRoot[]>;
  onNavigationError?: (error: unknown, phase: "restore" | "file-root-lookup") => void;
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
 * Public `pi.browser.*`: session-owned agent tabs and per-guest CDP state.
 * The visible chrome/hole is presentation only, never an automation target.
 */
export class BrowserHost {
  private readonly activity = new BrowserActivity();

  withActivity<T>(context: BrowserActivityContext, operation: () => Promise<T>): Promise<T> {
    return this.activity.run(context, operation);
  }

  endActivity(sessionId: string, turnId?: string): void {
    this.activity.clear(sessionId, turnId);
  }
  private readonly pane: BrowserPane;
  private readonly controllers = new Map<number, BrowserCdp>();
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
    if (tabId) this.assignAgentTab(owner, tabId);
    else this.releaseAgentTab(owner);
  }
  private assignAgentTab(owner: string, key: string): void {
    const previous = this.agentTabs.get(owner);
    this.agentTabs.set(owner, key);
    if (previous && previous !== key && !this.isAgentTab(previous)) this.pane.setAgentShared(previous, false);
    this.pane.setAgentShared(key, true);
  }
  private releaseAgentTab(owner: string): void {
    const key = this.agentTabs.get(owner);
    this.agentTabs.delete(owner);
    if (key && !this.isAgentTab(key)) this.pane.setAgentShared(key, false);
  }
  private isAgentTab(key: string): boolean {
    return [...this.agentTabs.values()].includes(key);
  }
  private readonly locations = new Map<string, string>();
  private started = false;
  private guestGeneration = 0;
  private chromeNavigationSequence = 0;
  private restoreSequence = 0;
  private readonly sessionVersions = new Map<string, number>();

  constructor(deps: BrowserHostDeps) {
    this.deps = deps;
    this.pane = deps.pane;
  }

  setChromeSurface(surface: ChromeSurface | null): void {
    const previous = this.chrome;
    this.chrome = surface;
    // The hole is content-relative to one surface. A plugin view outlives the
    // panel that showed it, so it can keep reporting a rect it measured for a
    // surface that is no longer the one on screen. Dropping the hole whenever
    // the surface leaves or another plugin takes the panel over keeps a stale
    // rect from ever placing the guest again.
    const changed = previous?.pluginId !== surface?.pluginId || previous?.viewId !== surface?.viewId;
    if (!surface || changed) {
      this.hole = null;
      this.holePluginId = null;
    }
    this.applyGuest();
    if (surface?.visible && surface.pluginId === BROWSER_PLUGIN_ID && surface.viewId === BROWSER_VIEW_ID &&
        (changed || !previous?.visible)) {
      // Retained chrome may return at the same size, so ResizeObserver will not
      // report the hole we dropped on hide. Re-deliver state only after the
      // surface is current: chrome measures it again without reloading the page.
      const state = this.pane.getState();
      if (state) this.deps.onState(state);
    }
  }

  /** True while any session or tab still claims the shared chrome. */
  hasChromeOwner(): boolean {
    return this.chromeSessionId !== null || this.chromeTabId !== null;
  }

  ownsChromeSession(sessionId?: string, tabId?: string): boolean {
    const session = sessionId?.trim() || null;
    const tab = tabId?.trim() || null;
    if (this.chromeSessionId !== session) return false;
    // A chrome whose tab was disposed keeps its session and loses its tab id.
    // That session's own hide is then the only signal that can take the surface
    // off screen: comparing against a tab id that no longer exists would leave
    // the browser page attached, and therefore painted, forever.
    return this.chromeTabId === null || this.chromeTabId === tab;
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
    if (next !== this.chromeSessionId || nextTab !== this.chromeTabId) this.chromeNavigationSequence++;
    this.chromeSessionId = next;
    this.chromeTabId = nextTab;
    const adopted = this.pane.adoptPending(nextTab ?? undefined, next ?? undefined);
    if (adopted && nextTab) this.agentTabId = nextTab;
    const paneKey = nextTab ?? (next ? `session:${encodeURIComponent(next)}:browser` : undefined);
    // A pending load adopted immediately after its own authorization still
    // belongs to that request; do not interrupt it to ask for the same grant.
    const refresh = this.pane.suspendFileRoots(paneKey, adopted);
    this.pane.setTabId(paneKey, paneKey ? { sessionId: next, tabId: nextTab ?? paneKey } : undefined);
    this.started = this.pane.hasPage();
    this.applyGuest();
    const key = nextTab ?? next;
    if (key && (!adopted || refresh)) {
      void this.rebindLocation(key, next ?? undefined, refresh).catch((error: unknown) => {
        this.reportNavigationError(error, "restore");
      });
    }
  }

  /**
   * Content-relative hole inside the calling plugin view. Last writer wins
   * for the visible chrome only; background guests retain their own viewport.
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
    // A renderer tab can replay its original relative label after the host has
    // resolved it. Never let that replay replace a remembered file URL.
    if (!/^file:/i.test(value) && /^file:/i.test(this.locations.get(id) ?? "")) return;
    this.locations.set(id, value);
  }

  async navigate(
    input: BrowserNavigateInput,
    sessionId?: string,
    announce = true,
    tabId?: string,
  ): Promise<BrowserState | null> {
    const owner = announce ? this.requireSession(sessionId) : this.chromeSessionId;
    const chromeTab = this.chromeTabId;
    const target = String(input.path ?? input.url ?? "").trim();
    if (!target) return this.getState(announce ? owner ?? undefined : undefined);
    if (announce && tabId && tabId !== this.agentTabs.get(owner!)) {
      throw new Error("Browser tab does not belong to the calling session");
    }
    const sequence = announce ? undefined : ++this.chromeNavigationSequence;
    const generation = this.guestGeneration;
    const version = this.sessionVersions.get(owner ?? "");
    const authorization = await this.deps.getFileRoots(owner ?? undefined).then(
      (roots) => ({ roots }),
      (error: unknown) => ({ error }),
    );
    if (generation !== this.guestGeneration || version !== this.sessionVersions.get(owner ?? "")) {
      throw new Error("Browser session or guest closed before navigation started");
    }
    if (!announce && (owner !== this.chromeSessionId || chromeTab !== this.chromeTabId)) {
      throw new Error("Browser session changed before navigation started");
    }
    if (!announce && sequence !== this.chromeNavigationSequence) {
      throw new Error("Browser navigation was superseded");
    }
    const plan = planNavigateTab({
      announce, newTab: input.newTab, tabId: announce ? undefined : tabId,
      chromeTabId: this.chromeTabId,
      agentTabId: owner ? this.agentTabs.get(owner) : undefined,
    });
    // Reusing the agent's tab must not select it behind the renderer's back.
    // Another tab in the same session can own chrome; switching only the pane
    // leaves its guest identity out of sync and the DOM host hides the page.
    const background = announce && (owner !== this.chromeSessionId ||
      (!plan.announceNewTab && plan.tab !== this.chromeTabId));
    const existing = announce ? this.agentTabs.get(owner!) : chromeTab ?? undefined;
    let roots: readonly BrowserFileRoot[];
    if ("error" in authorization) {
      if (!announce || existing) this.pane.updateFileRoots([], existing);
      if (input.path !== undefined || !isAllowedHttpUrl(target)) throw authorization.error;
      // Web navigation does not need a local session record. Report lookup
      // failures, but give this navigation no file grants.
      this.reportNavigationError(authorization.error, "file-root-lookup");
      roots = [];
    } else {
      roots = authorization.roots;
    }
    const resolved = input.path !== undefined ? resolveLocalFile(target, roots) : resolveBrowserTarget(target, roots);
    if (!resolved) {
      const error = new Error("Invalid browser target or file outside the authorized preview roots");
      if (!announce || existing) {
        this.pane.updateFileRoots(roots, existing);
        this.pane.rejectNavigation(error, existing);
      }
      throw error;
    }
    // Web input retains its existing renderer tab identity; local targets are
    // remembered as file URLs even when supplied in the `url` field.
    const location = resolved.kind === "file" ? resolved.url : target;
    if (!background) this.restoreSequence++;
    let key = plan.tab;
    if (plan.announceNewTab) {
      key = this.pane.beginPendingTab(location, owner ?? undefined, background);
      this.assignAgentTab(owner!, key);
    }
    const locationKey = key ?? owner;
    if (locationKey) this.locations.set(locationKey, location);
    if (!background) this.started = true;
    const loading = this.pane.navigateAndWait(location, roots, undefined, key, background);
    if (plan.announceNewTab) this.deps.onNavigate?.(owner ?? undefined, location);
    const state = await loading;
    if (!background && owner === this.chromeSessionId) {
      this.applyGuest();
      if (state) this.deps.onState(state);
    }
    return state;
  }

  action(action: "back" | "forward" | "reload" | "stop", sessionId?: string): void {
    this.pane.action(action, sessionId === undefined ? undefined : this.requireAgentTab(sessionId));
  }

  getState(sessionId?: string): BrowserState | null {
    return this.pane.getState(sessionId === undefined ? undefined : this.requireAgentTab(sessionId));
  }

  setChromeAudioMuted(input?: Record<string, unknown>): { ok: boolean } {
    const { sessionId, tabId, muted } = input ?? {};
    if (!this.chrome?.visible || this.chrome.pluginId !== BROWSER_PLUGIN_ID ||
      this.chrome.viewId !== BROWSER_VIEW_ID || typeof muted !== "boolean" ||
      typeof sessionId !== "string" || typeof tabId !== "string" ||
      sessionId !== this.chromeSessionId || tabId !== this.chromeTabId) return { ok: false };
    return { ok: this.pane.setAudioMuted(muted, tabId) };
  }

  /** UI read goes by renderer identity, so base visibility cannot grant a stale page access. */
  getAgentAccessForChrome(input?: Record<string, unknown>): { ok: boolean; tabId: string; shared: boolean; sessionId: string } | { ok: false } {
    const state = this.pane.getState();
    if (!this.chrome?.visible || this.chrome.pluginId !== BROWSER_PLUGIN_ID ||
      this.chrome.viewId !== BROWSER_VIEW_ID || typeof input?.sessionId !== "string" ||
      typeof input?.tabId !== "string" || !state?.url || state.sessionId !== input.sessionId ||
      state.tabId !== input.tabId || state.sessionId !== this.chromeSessionId || state.tabId !== this.chromeTabId) return { ok: false };
    return { ok: true, sessionId: state.sessionId, tabId: state.tabId, shared: state.agentShared === true };
  }

  /** Private first-party chrome handoff: bind the visible owned page, never navigate it. */
  setChromeAgentAccess(input?: Record<string, unknown>): { ok: boolean } {
    const { sessionId, tabId, shared } = input ?? {};
    if (!this.chrome?.visible || this.chrome.pluginId !== BROWSER_PLUGIN_ID ||
      this.chrome.viewId !== BROWSER_VIEW_ID || typeof shared !== "boolean" ||
      typeof sessionId !== "string" || typeof tabId !== "string" ||
      sessionId !== this.chromeSessionId || tabId !== this.chromeTabId) return { ok: false };
    if (!shared) {
      if (this.agentTabs.get(sessionId) === tabId) this.releaseAgentTab(sessionId);
      return { ok: true };
    }
    if (this.isAgentTab(tabId) && this.agentTabs.get(sessionId) !== tabId) return { ok: false };
    if (!this.pane.shareAgentTab(sessionId, tabId)) return { ok: false };
    this.assignAgentTab(sessionId, tabId);
    return { ok: true };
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

  openExternal(sessionId?: string): void {
    this.pane.openExternal(sessionId === undefined ? undefined : this.requireAgentTab(sessionId));
  }

  async snapshot(sessionId?: string): Promise<{
    tree: string;
    url: string;
    title: string;
    favicon?: string;
  }> {
    const wc = this.requireWebContents(sessionId);
    const snapshot = await this.controller(wc).snapshot(wc);
    const state = this.getState(sessionId);
    return state?.favicon ? { ...snapshot, favicon: state.favicon } : snapshot;
  }

  async screenshot(
    input: { fullPage?: boolean } = {},
    sessionId?: string,
  ): Promise<{ mimeType: string; data: string; path?: string }> {
    const wc = this.requireWebContents(sessionId);
    const shot = await this.controller(wc).screenshot(wc, input);
    // A web-only session can still capture pixels, but cannot derive a disk
    // destination from its identifier. Only a verified, live guest gets one.
    const scratch = this.pane.getAuthorizedScratch(wc);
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

  async click(uid: string, sessionId?: string): Promise<{ x: number; y: number; label: string }> {
    const wc = this.requireWebContents(sessionId);
    return this.controller(wc).click(wc, uid);
  }

  async fill(uid: string, text: string, sessionId?: string): Promise<{ label: string }> {
    const wc = this.requireWebContents(sessionId);
    return this.controller(wc).fill(wc, uid, text);
  }

  async evaluate(expression: string, sessionId?: string): Promise<unknown> {
    const wc = this.requireWebContents(sessionId);
    return this.controller(wc).evaluate(wc, expression);
  }

  async console(limit?: number, sessionId?: string): Promise<{ messages: ReturnType<BrowserCdp["console"]> }> {
    const wc = this.requireWebContents(sessionId);
    const cdp = this.controller(wc);
    await cdp.attach(wc);
    return { messages: cdp.console(limit) };
  }

  async cdpCommand(method: string, params?: unknown, sessionId?: string): Promise<unknown> {
    const wc = this.requireWebContents(sessionId);
    return this.controller(wc).send(wc, method, params);
  }

  async automation(input: unknown, sessionId?: string): Promise<unknown> {
    const wc = this.requireWebContents(sessionId);
    return this.controller(wc).automation(wc, input, this.activity.guard());
  }

  /** Validate the tool's local input before it announces a renderer tab.
   * The tab loads through rebindLocation, never an unowned default guest. */
  async previewWorkspaceFile(
    path: string,
    sessionId: string,
  ): Promise<{ ok: true; location: string } | { ok: false; content: string }> {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      return {
        ok: false,
        content:
          "BrowserPreview: the Browser plugin is disabled. Enable pi.browser in Plugins to preview HTML.",
      };
    }
    const generation = this.guestGeneration;
    try {
      const owner = this.requireSession(sessionId);
      const version = this.sessionVersions.get(owner);
      const roots = await this.deps.getFileRoots(owner);
      if (generation !== this.guestGeneration || version !== this.sessionVersions.get(owner)) {
        return { ok: false, content: "BrowserPreview: the session or browser was closed." };
      }
      const file = resolveLocalFile(path, roots);
      if (file) return { ok: true, location: file.url };
    } catch (error) {
      return { ok: false, content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { ok: false, content: "BrowserPreview: path does not resolve to an existing file inside this session's workspace or scratch directory." };
  }

  disposeGuest(): void {
    this.activity.clear();
    this.guestGeneration++;
    this.sessionVersions.clear();
    this.locations.clear();
    for (const cdp of this.controllers.values()) cdp.detach();
    this.controllers.clear();
    this.pane.dispose();
    this.agentTabs.clear();
    this.started = false;
    this.hole = null;
    this.holePluginId = null;
  }

  /** Release a session's guests and invalidate its pending authorization lookups. */
  disposeSession(sessionId: string, reason?: "project-move"): void {
    this.activity.clear(sessionId);
    const owner = this.requireSession(sessionId);
    const keepChrome = reason === "project-move" && this.chromeSessionId === owner;
    const chromeTab = keepChrome ? this.chromeTabId : null;
    this.sessionVersions.set(owner, (this.sessionVersions.get(owner) ?? 0) + 1);
    const key = this.agentTabs.get(owner);
    if (key) this.disposeTab(key);
    if (chromeTab && chromeTab !== key) this.disposeTab(chromeTab);
    this.pane.disposeSession(owner);
    this.releaseAgentTab(owner);
    this.locations.delete(owner);
    for (const locationKey of this.locations.keys()) {
      if (locationKey.startsWith(`session:${encodeURIComponent(owner)}:`)) this.locations.delete(locationKey);
    }
    if (this.chromeSessionId === owner) {
      this.started = false;
      if (keepChrome) {
        // Keep the tab selected but empty. Its next manual navigation must
        // look up the moved session's roots, not use the visible workspace.
        this.chromeTabId = chromeTab;
        const paneKey = chromeTab ?? `session:${encodeURIComponent(owner)}:browser`;
        this.pane.setTabId(paneKey, { sessionId: owner, tabId: paneKey });
        this.applyGuest();
      } else {
        this.chromeSessionId = null;
        this.chromeTabId = null;
      }
    }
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
      if (agentTab === tabId.trim()) {
        this.releaseAgentTab(owner);
        this.sessionVersions.set(owner, (this.sessionVersions.get(owner) ?? 0) + 1);
      }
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

  private async rebindLocation(key: string, sessionId: string | undefined, refresh: boolean): Promise<void> {
    const restore = ++this.restoreSequence;
    // A request owns its guest before attachment. Capture that ownership across
    // grant refresh too: settling or failing during the lookup must not replay it.
    const occupied = this.pane.hasPage() || this.pane.hasPendingNavigation();
    const location = this.locations.get(key);
    if (!refresh && (occupied || !location)) return;
    const generation = this.guestGeneration;
    const sequence = this.chromeNavigationSequence;
    const version = this.sessionVersions.get(sessionId ?? "");
    const current = () => generation === this.guestGeneration && restore === this.restoreSequence &&
      sequence === this.chromeNavigationSequence && version === this.sessionVersions.get(sessionId ?? "") &&
      key === (this.chromeTabId ?? this.chromeSessionId);
    let roots: readonly BrowserFileRoot[];
    try {
      roots = await this.deps.getFileRoots(sessionId);
    } catch (error) {
      if (!current()) return;
      roots = [];
      if (occupied) {
        this.pane.updateFileRoots(roots);
        this.started = this.pane.hasPage();
        this.applyGuest();
        throw error;
      }
      if (!location || !isAllowedHttpUrl(location)) throw error;
      this.reportNavigationError(error, "file-root-lookup");
    }
    if (!current()) return;
    if (occupied) {
      this.pane.updateFileRoots(roots);
      this.started = this.pane.hasPage();
    } else if (location) {
      const file = resolveLocalFile(location, roots);
      if (file) this.locations.set(key, file.url);
      await this.pane.navigateAndWait(file?.url ?? location, roots, undefined, this.chromeTabId ?? undefined);
      if (!current()) return;
      this.started = true;
    }
    this.applyGuest();
  }

  private reportNavigationError(error: unknown, phase: "restore" | "file-root-lookup"): void {
    if (this.deps.onNavigationError) this.deps.onNavigationError(error, phase);
    else console.warn("Browser navigation failed", { phase, errorType: error instanceof Error ? error.name : typeof error });
  }

  private requireSession(sessionId?: string): string {
    const owner = sessionId?.trim();
    if (!owner) throw new Error("Browser automation requires a calling session");
    return owner;
  }

  private requireAgentTab(sessionId?: string): string {
    const key = this.agentTabs.get(this.requireSession(sessionId));
    if (!key) {
      throw new Error(
        "Browser session guest is not available. No shared browser tab for this conversation. Ask the user to click the handoff button in the built-in browser toolbar. Do not navigate or reload an already-open page just to bind it; use navigate only when the user wants a new page opened. Stay in the built-in browser; do not switch to Playwright, Edge or desktop automation.",
      );
    }
    return key;
  }

  private requireWebContents(sessionId?: string) {
    const key = this.requireAgentTab(sessionId);
    this.pane.assertNavigationReady(key);
    const wc = this.pane.getWebContents(key);
    if (!wc || wc.isDestroyed()) {
      throw Object.assign(new Error("browser guest is not available"), { code: "UNAVAILABLE" });
    }
    return wc;
  }

  private controller(wc: NonNullable<ReturnType<BrowserPane["getWebContents"]>>): BrowserCdp {
    let cdp = this.controllers.get(wc.id);
    if (!cdp) {
      cdp = new BrowserCdp((guest, connected) => this.pane.setAgentConnected(guest.id, connected),
        () => this.pane.isInputTarget(wc.id),
        () => this.pane.isBackgroundInputTarget(wc.id),
        () => this.pane.isBackgroundDomClickTarget(wc.id),
        () => this.pane.isBackgroundDomGestureTarget(wc.id));
      this.controllers.set(wc.id, cdp);
      const owned = cdp;
      wc.once("destroyed", () => {
        owned.detach();
        this.activity.forget(wc.id);
        this.controllers.delete(wc.id);
      });
    }
    const target = cdp;
    this.activity.touch(wc.id, active => target.setAgentActive(wc, active));
    return cdp;
  }
}
