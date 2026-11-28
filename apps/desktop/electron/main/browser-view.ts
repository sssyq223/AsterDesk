import { app, shell, type BrowserWindow } from "electron";
import { workPanelSurfaces, type WorkPanelSurface } from "./work-panel-surface";
import { BrowserHistory } from "./browser-history";
import { statSync, watch, type FSWatcher } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserState } from "@asterdesk/shared";
import { isAllowedHttpUrl, parseAllowedExternalUrl } from "./safe-open-external";
import { isRemoteFavicon } from "./favicon-data";
import { inlineFavicon } from "./favicon-inline";

/**
 * Work panel embedded preview browser (D100, ADR 0019).
 *
 * A single WebContentsView owned by the main process, attached to the main
 * window and positioned from renderer-measured bounds. The renderer is the
 * visibility authority: it hides the view whenever the browser tab is not
 * the active panel surface or a blocking overlay opens (the view always
 * composites above renderer content).
 *
 * Besides http(s) URLs, the pane renders HTML files inside the workspace
 * (agent-generated pages) with live reload: the loaded file's directory is
 * watched so edits to the page or its sibling assets refresh the preview.
 */

const PARTITION = "persist:work-browser";
const LIVE_RELOAD_DEBOUNCE_MS = 250;
// The inert attachment document is not a navigated browser page.
const GUEST_BOOTSTRAP_PREFIX = "about:blank#asterdesk-guest-";



export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function isWithinRoot(path: string, root: string): boolean {
  const resolvedRoot = resolve(root);
  return path === resolvedRoot || path.startsWith(resolvedRoot + sep);
}

/**
 * Resolve user input to a previewable file inside the workspace: a file://
 * URL, an absolute path, or a workspace-relative path (./demo/index.html,
 * index.html). Returns null unless the target exists as a file within the
 * root — inputs like "localhost:3000/a.html" then fall through to URL
 * handling instead of a broken file load.
 */
export function resolveLocalFile(raw: string, root: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !root) return null;
  let candidate: string | null = null;
  if (/^file:/i.test(trimmed)) {
    try {
      candidate = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else if (isAbsolute(trimmed)) {
    candidate = trimmed;
  } else if (/^\.{1,2}\//.test(trimmed) || /\.[a-zA-Z0-9]+$/.test(trimmed)) {
    candidate = resolve(root, trimmed);
  }
  if (!candidate) return null;
  const resolved = resolve(candidate);
  if (!isWithinRoot(resolved, root)) return null;
  try {
    if (!statSync(resolved).isFile()) return null;
  } catch {
    return null;
  }
  return resolved;
}

/**
 * One live guest per browser tab.
 *
 * The work panel can hold several browser tabs at once and each one is a
 * separate page. A single shared `WebContentsView` made every navigation
 * destroy the page the user was already on, so opening a page in the
 * background - which is exactly what an agent navigation does - silently threw
 * away the previous tab's scroll position, form state and running scripts.
 * Each tab now owns its guest: switching tabs re-attaches the guest that already
 * holds that page instead of loading the URL again.
 */
type PaneEntry = {
  pendingSessionId?: string;
  pendingLocation?: string;
  navigationSequence?: number;
  navigation?: { sequence: number | undefined; target: string; promise: Promise<void> };
  failedNavigation?: { url: string; error: Error };
  agentConnected?: boolean;
  view: WorkPanelSurface;
  fileRoot: string | null;
  favicon: string;
  watcher: FSWatcher | null;
  watchedDir: string | null;
  reloadTimer: NodeJS.Timeout | null;
};

/** Key for a guest bound to no renderer tab yet. */
const DEFAULT_TAB_KEY = "\u0000default";
const PENDING_PREFIX = "\u0000pending:";
/**
 * Cap on live guests. Every guest is a renderer process, so a long session that
 * opens page after page would grow without bound; the least recently used tab
 * that is not on screen is closed first.
 */
const MAX_LIVE_TABS = 8;

export class BrowserPane {
  private readonly entries = new Map<string, PaneEntry>();
  private activeKey = DEFAULT_TAB_KEY;
  private pendingSeq = 0;
  private window: BrowserWindow | null = null;
  private visible = false;
  private bounds = { x: 0, y: 0, width: 0, height: 0 };
  private onState: (state: BrowserState) => void;
  private historyStore: BrowserHistory | null = null;
  get history(): BrowserHistory {
    return this.historyStore ??= new BrowserHistory(resolve(app.getPath("userData"), "browser-history.json"));
  }

  constructor(onState: (state: BrowserState) => void) {
    this.onState = onState;
  }

  setWindow(window: BrowserWindow | null): void {
    if (this.window === window) return;
    this.detach();
    this.window = window;
    workPanelSurfaces.setWindow(window);
  }

  /**
   * Bind the guest to a work-panel tab. Switching only re-attaches the guest
   * that already holds that tab's page - it never navigates, because the page
   * and its live state have to survive the switch.
   */
  setTabId(tabId: string | undefined): void {
    const next = tabId?.trim() || DEFAULT_TAB_KEY;
    const changed = next !== this.activeKey;
    if (changed) {
      this.detach();
      this.activeKey = next;
    }
    this.touch(next);
    if (this.visible) {
      if (this.hasPage()) this.attach();
      else this.detach();
    }
    if (changed || !this.hasPage()) {
      // Closing the last page leaves activeKey intact. Reopening that same ID
      // must still clear the renderer's retained URL/title and shared chrome.
      this.onState(this.getState() ?? {
        url: "", title: "", isLoading: false,
        canGoBack: false, canGoForward: false,
        ...(this.reportedTabId() ? { tabId: this.reportedTabId() } : {}),
      });
    }
  }

  /** Load the next page into a guest of its own, leaving every open tab alone. */
  beginPendingTab(location?: string, sessionId?: string, background = false): string {
    const key = PENDING_PREFIX + ++this.pendingSeq;
    const entry = this.ensureEntry(key);
    entry.pendingSessionId = sessionId?.trim();
    entry.pendingLocation = location?.trim();
    if (!background) this.setTabId(key);
    return key;
  }

  /**
   * Give the pending guest the name the renderer chose for its tab, so the page
   * that was just loaded is not loaded a second time.
   *
   * The renderer can report the tab id after an agent navigation has already
   * moved the active tab elsewhere, so the pending guest is located by the page
   * it holds instead of by `activeKey`. Keying off `activeKey` stranded the
   * user's own tab as permanently unnamed: its title fell back to the plugin
   * name and its agent badge could never be addressed.
   */
  adoptPending(tabId: string | undefined, sessionId?: string): boolean {
    const next = tabId?.trim();
    if (!next || this.entries.has(next)) return false;
    const pendingKey = this.matchPendingKey(next, sessionId);
    if (pendingKey === undefined) return false;
    const entry = this.entries.get(pendingKey);
    if (!entry) return false;
    this.entries.delete(pendingKey);
    if (this.activeKey === pendingKey) this.activeKey = next;
    this.entries.set(next, entry);
    // Publish this entry, not the active one. A CDP connection can go live while
    // the guest is still pending, so its connection flag was reported under a
    // tab id the renderer could not match and got dropped. Re-publishing after
    // the rename is the only moment that flag becomes addressable; waiting for
    // the next agent action left the tab looking idle in the meantime.
    this.publish(entry);
    return true;
  }

  /**
   * Pick the pending guest a newly reported tab id belongs to. A tab id may
   * embed the encoded URL. Match the owning session first, then the exact
   * location; only an unqualified tab may adopt its owner's sole pending page.
   */
  private matchPendingKey(tabId: string, sessionId?: string): string | undefined {
    const owner = sessionId?.trim();
    const pendingKeys = [...this.entries.keys()].filter((key) =>
      key.startsWith(PENDING_PREFIX) && this.entries.get(key)?.pendingSessionId === owner,
    );
    const encoded = pendingKeys.filter((key) => {
      const location = this.entries.get(key)?.pendingLocation;
      return Boolean(location && tabId.endsWith(":" + encodeURIComponent(location)));
    });
    if (encoded.length === 1) return encoded[0];
    // A location-keyed tab must never adopt an unrelated pending navigation.
    if (tabId.includes("plugin:pi.browser/browser:")) return undefined;
    return pendingKeys.length === 1 ? pendingKeys[0] : undefined;
  }

  /** True when the active tab already holds a live document. */
  hasPage(): boolean {
    const wc = this.activeEntry()?.view.webContents;
    return Boolean(wc && !wc.isDestroyed() && wc.getURL() && !wc.getURL().startsWith(GUEST_BOOTSTRAP_PREFIX));
  }

  /** The tab id the renderer can match; a pending guest has no name yet. */
  private reportedTabId(key = this.activeKey): string | undefined {
    if (key === DEFAULT_TAB_KEY || key.startsWith(PENDING_PREFIX)) return undefined;
    return key;
  }

  setAgentConnected(guestId: number, connected: boolean): void {
    for (const entry of this.entries.values()) {
      if (entry.view.webContents?.id !== guestId) continue;
      entry.agentConnected = connected;
      const state = this.stateFor(entry);
      if (state) this.onState(state);
      break;
    }
  }

  getState(tabKey = this.activeKey): BrowserState | null {
    return this.stateFor(this.entries.get(tabKey));
  }

  private stateFor(entry: PaneEntry | undefined): BrowserState | null {
    const wc = entry?.view.webContents;
    if (!entry || !wc || wc.isDestroyed()) return null;
    const key = Array.from(this.entries).find(([, candidate]) => candidate === entry)?.[0];
    const tabId = key === undefined ? undefined : this.reportedTabId(key);
    const url = wc.getURL();
    const bootstrap = url.startsWith(GUEST_BOOTSTRAP_PREFIX);
    return {
      agentConnected: entry.agentConnected === true,
      url: bootstrap ? "" : url,
      title: bootstrap ? "" : wc.getTitle(),
      ...(entry.favicon ? { favicon: entry.favicon } : {}),
      ...(tabId ? { tabId } : {}),
      isLoading: !bootstrap && wc.isLoading(),
      canGoBack: !bootstrap && wc.navigationHistory.canGoBack(),
      canGoForward: !bootstrap && wc.navigationHistory.canGoForward(),
    };
  }

  assertNavigationReady(tabKey = this.activeKey): void {
    const failure = this.entries.get(tabKey)?.failedNavigation;
    if (failure) throw failure.error;
  }

  getWebContents(tabKey = this.activeKey) {
    const wc = this.entries.get(tabKey)?.view.webContents;
    if (!wc || wc.isDestroyed() || wc.getURL().startsWith(GUEST_BOOTSTRAP_PREFIX)) return null;
    return wc;
  }

  /** Foreground automation may use focus the user gave the guest, never claim it. */
  isInputTarget(guestId: number): boolean {
    const entry = this.activeEntry();
    const wc = this.getWebContents();
    return this.visible && !!this.window?.isFocused() && wc?.id === guestId && wc.isFocused() &&
      Boolean(entry?.view.native || wc.hostWebContents);
  }

  /** Only an explicitly native owned surface may use background protocol input. */
  isBackgroundInputTarget(guestId: number): boolean {
    for (const [key, entry] of this.entries) {
      const wc = entry.view.webContents;
      if (wc?.id !== guestId) continue;
      this.assertNavigationReady(key);
      // WorkPanelSurface represents its backend by native, not hostWebContents.
      return !entry.view.destroyed && this.getWebContents(key) === wc &&
        entry.view.native?.webContents === wc &&
        !this.isInputTarget(guestId);
    }
    return false;
  }

  /** Synthetic activation only; this never grants raw Input to DOM guests. */
  isBackgroundDomClickTarget(guestId: number): boolean {
    const owner = this.window;
    if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
    for (const [key, entry] of this.entries) {
      const wc = entry.view.webContents;
      if (wc?.id !== guestId) continue;
      this.assertNavigationReady(key);
      return !entry.view.native && !entry.view.destroyed && this.getWebContents(key) === wc &&
        wc.hostWebContents === owner.webContents && !this.isInputTarget(guestId);
    }
    return false;
  }

  /**
   * Load a target inside one tab's guest.
   *
   * `tabKey` names the tab that should own the page. Rebinding the active key
   * lets the host say "this navigation belongs to the agent's own tab" and
   * later navigations then reuse that same guest instead of stacking a new tab
   * per URL.
   */
  navigate(
    raw: string,
    fileRoot: string | null = null,
    tabKey?: string,
  ): BrowserState | null {
    const entry = this.bindTo(tabKey);
    entry.navigationSequence = (entry.navigationSequence ?? 0) + 1;
    entry.failedNavigation = undefined;
    if (fileRoot) entry.fileRoot = fileRoot;
    const localPath = resolveLocalFile(raw, entry.fileRoot);
    entry.favicon = "";
    if (localPath) {
      this.watchDirForReload(entry, dirname(localPath));
      this.load(entry, pathToFileURL(localPath).toString());
      if (this.visible) this.attach();
      return this.getState();
    }
    const url = normalizeUrl(raw);
    if (!url) return this.getState();
    this.clearLiveReload(entry);
    this.load(entry, url);
    if (this.visible) this.attach();
    return this.getState();
  }

  async navigateAndWait(
    raw: string,
    fileRoot: string | null = null,
    timeoutMs = 15_000,
    tabKey?: string,
    background = false,
  ): Promise<BrowserState | null> {
    const entry = background && tabKey ? this.ensureEntry(tabKey) : this.bindTo(tabKey);
    const retryFailedNavigation = Boolean(entry.failedNavigation);
    entry.navigationSequence = (entry.navigationSequence ?? 0) + 1;
    entry.failedNavigation = undefined;
    if (fileRoot) entry.fileRoot = fileRoot;
    const localPath = resolveLocalFile(raw, entry.fileRoot);
    entry.favicon = "";
    const target = localPath
      ? pathToFileURL(localPath).toString()
      : normalizeUrl(raw);
    if (!target) throw new Error("Unsupported or invalid browser navigation URL");
    if (localPath) this.watchDirForReload(entry, dirname(localPath));
    else this.clearLiveReload(entry);
    const sequence = entry.navigationSequence;
    if (this.visible && this.activeEntry() === entry) this.attach();
    this.load(entry, target, retryFailedNavigation);
    const navigation = entry.navigation;
    if (!navigation || navigation.sequence !== sequence || navigation.target !== target) {
      throw new Error("Navigation superseded or guest closed");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        navigation.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Navigation timed out")), Math.max(1, timeoutMs));
        }),
      ]);
      if (sequence !== entry.navigationSequence) throw new Error("Navigation superseded by a newer request");
    } catch (cause) {
      const wc = entry.view.webContents;
      if (sequence !== entry.navigationSequence || entry.view.destroyed) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      const error = Object.assign(new Error(
        "Navigation to " + target + " failed: " + detail +
        ". The retained embedded page is not the requested page; this is not evidence of a redirect.",
      ), { code: "BROWSER_NAVIGATION_FAILED" });
      entry.failedNavigation = { url: target, error };
      wc?.stop();
      if (this.activeEntry() === entry) this.publish();
      // Fall back only to the original web URL, never an old page or a file/protocol handler.
      if (!background && this.visible && this.activeEntry() === entry && /^https?:\/\//i.test(target)) {
        try {
          await shell.openExternal(target);
          error.message += " Opened the requested URL in the system default browser. This tool cannot control that external window.";
        } catch (externalError) {
          error.message += " System browser fallback also failed: " + String(externalError);
        }
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return this.stateFor(entry);
  }

  action(action: "back" | "forward" | "reload" | "stop", tabKey = this.activeKey): void {
    const wc = this.entries.get(tabKey)?.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (action === "back" && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    } else if (action === "forward" && wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    } else if (action === "reload") {
      wc.reload();
    } else if (action === "stop") {
      wc?.stop();
    }
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    const safe = {
      x: Math.max(0, Math.round(Number(bounds.x) || 0)),
      y: Math.max(0, Math.round(Number(bounds.y) || 0)),
      width: Math.max(0, Math.round(Number(bounds.width) || 0)),
      height: Math.max(0, Math.round(Number(bounds.height) || 0)),
    };
    this.bounds = safe;
    const entry = this.activeEntry();
    if (entry && this.visible) {
      // Renderer/plugin surfaces can be reattached while the browser is
      // visible. Re-add the guest here as well as updating its bounds so it
      // remains the top native view and keeps receiving real pointer input.
      this.attach();
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!this.activeEntry()) return;
    if (visible) this.attach();
    else this.detach();
  }

  openExternal(tabKey = this.activeKey): void {
    const entry = this.entries.get(tabKey);
    const url = entry?.failedNavigation?.url ?? entry?.view.webContents?.getURL();
    if (!entry || !url) return;
    const allowed = parseAllowedExternalUrl(url);
    if (allowed) {
      void shell.openExternal(allowed);
      return;
    }
    if (this.isAllowedFileUrl(entry, url)) {
      try {
        void shell.openPath(fileURLToPath(url));
      } catch {
        // Invalid file URL — leave the preview in place.
      }
    }
  }

  /** Close every guest. */
  dispose(): void {
    for (const key of [...this.entries.keys()]) this.disposeTab(key);
    this.activeKey = DEFAULT_TAB_KEY;
    this.visible = false;
  }

  disposeSession(sessionId: string): void {
    const prefix = `session:${encodeURIComponent(sessionId)}:`;
    for (const [key, entry] of this.entries) {
      if (entry.pendingSessionId === sessionId || key.startsWith(prefix)) this.disposeTab(key);
    }
  }

  /** Close one tab's guest, releasing its renderer process. */
  disposeTab(tabId: string): void {
    const key = tabId.trim() || DEFAULT_TAB_KEY;
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.clearLiveReload(entry);
    this.removeFromWindow(entry.view);
    entry.view.destroy();
  }

  private activeEntry(): PaneEntry | undefined {
    return this.entries.get(this.activeKey);
  }

  private touch(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    // Re-insert so the map's insertion order stays a least-recently-used list.
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  private publish(entry?: PaneEntry): void {
    const state = entry ? this.stateFor(entry) : this.getState();
    if (state) this.onState(state);
  }

  /**
   * Point the pane at `tabKey` and hand back that tab's guest.
   *
   * An agent navigation belongs to a tab, not to "whatever is on screen". When
   * the host names the tab, later navigations must land in the same guest so a
   * browsing session stays one tab (the user asked for reuse, not a new tab per
   * URL), while a different tab keeps its own page untouched.
   */
  private bindTo(tabKey?: string): PaneEntry {
    const next = tabKey?.trim();
    if (next && this.activeKey !== next) this.setTabId(next);
    return this.ensureEntry();
  }

  private ensureEntry(key = this.activeKey): PaneEntry {
    const existing = this.entries.get(key);
    if (existing && !existing.view.destroyed) {
      this.touch(key);
      return existing;
    }
    const entry = this.createEntry();
    // A hidden page still needs a usable viewport for layout and screenshots.
    // This sizes only its own surface and never changes visibility or selection.
    entry.view.setBounds(this.bounds.width > 0 && this.bounds.height > 0
      ? this.bounds : { x: 0, y: 0, width: 1024, height: 768 });
    this.entries.set(key, entry);
    this.evictIfNeeded();
    return entry;
  }

  private evictIfNeeded(): void {
    while (this.entries.size > MAX_LIVE_TABS) {
      const victim = [...this.entries.keys()].find((key) => key !== this.activeKey);
      if (!victim) return;
      this.disposeTab(victim);
    }
  }

  /** Load a target unless this guest already shows it. */
  private load(entry: PaneEntry, target: string, force = false): void {
    const sequence = entry.navigationSequence;
    const promise = entry.view.ready.then(async (wc) => {
      if (entry.view.destroyed || sequence !== entry.navigationSequence) {
        throw new Error("Navigation superseded or guest closed");
      }
      if (!force && wc.getURL() === target && !wc.isLoading()) return;
      await wc.loadURL(target);
    });
    entry.navigation = { sequence, target, promise };
    void promise.catch((error) => {
      if (!entry.view.destroyed && sequence === entry.navigationSequence) {
        entry.failedNavigation = { url: target, error: error instanceof Error ? error : new Error(String(error)) };
      }
    });
  }

  private attach(): void {
    const entry = this.activeEntry();
    if (!this.window || this.window.isDestroyed() || !entry) return;
    entry.view.setBounds(this.bounds);
    entry.view.setVisible(true);
  }

  private detach(): void {
    for (const entry of this.entries.values()) this.removeFromWindow(entry.view);
  }

  private removeFromWindow(view: WorkPanelSurface): void {
    view.setVisible(false);
  }

  /** Watch the previewed file's directory so page + asset edits re-render. */
  private watchDirForReload(entry: PaneEntry, dir: string): void {
    if (entry.watcher && entry.watchedDir === dir) return;
    this.clearLiveReload(entry);
    try {
      entry.watcher = watch(dir, { persistent: false }, () => this.scheduleReload(entry));
      entry.watchedDir = dir;
    } catch {
      entry.watcher = null;
      entry.watchedDir = null;
    }
  }

  private scheduleReload(entry: PaneEntry): void {
    if (entry.reloadTimer) clearTimeout(entry.reloadTimer);
    entry.reloadTimer = setTimeout(() => {
      entry.reloadTimer = null;
      const wc = entry.view.webContents;
      if (wc && !wc.isDestroyed() && wc.getURL().startsWith("file:")) {
        wc.reloadIgnoringCache();
      }
    }, LIVE_RELOAD_DEBOUNCE_MS);
  }

  private clearLiveReload(entry: PaneEntry): void {
    if (entry.reloadTimer) {
      clearTimeout(entry.reloadTimer);
      entry.reloadTimer = null;
    }
    entry.watcher?.close();
    entry.watcher = null;
    entry.watchedDir = null;
  }

  private isAllowedFileUrl(entry: PaneEntry, url: string): boolean {
    if (!entry.fileRoot) return false;
    try {
      return isWithinRoot(resolve(fileURLToPath(url)), entry.fileRoot);
    } catch {
      return false;
    }
  }

  private createEntry(): PaneEntry {
    const view = workPanelSurfaces.create({
      sandbox: true, contextIsolation: true, nodeIntegration: false, partition: PARTITION,
    }, "page");
    const entry: PaneEntry = {
      view,
      fileRoot: null,
      favicon: "",
      watcher: null,
      watchedDir: null,
      reloadTimer: null,
    };
    void view.ready.then((wc) => {
    wc.setWindowOpenHandler(({ url }) => {
      const allowed = parseAllowedExternalUrl(url);
      if (allowed) void shell.openExternal(allowed);
      return { action: "deny" };
    });
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    wc.on("will-navigate", (event, url) => {
      if (isAllowedHttpUrl(url)) return;
      // Relative links inside a previewed page may point at sibling files;
      // anything escaping the workspace root stays blocked.
      if (/^file:/i.test(url) && this.isAllowedFileUrl(entry, url)) return;
      event.preventDefault();
    });
    const push = () => {
      // A background tab must not overwrite the visible tab's browser state.
      if (this.activeEntry() === entry) this.publish();
    };
    // An icon is the one part of a tab's state the panel cannot recover later:
    // the page reports it once, on a tab that may not be the visible one, and a
    // returning tab only republishes what its entry already holds. Two tabs on
    // the same site therefore showed different icons - the visible one had
    // reported, the other never did. Remember it on the entry either way; the
    // switch itself republishes from `setTabId`.
    const rememberFavicon = (value: string) => {
      entry.favicon = value;
      push();
    };
    let failedLoad = false;
    wc.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) failedLoad = false;
    });
    wc.on("did-fail-load", (_event, _code, _description, _url, mainFrame) => {
      if (mainFrame) failedLoad = true;
    });
    wc.on("did-finish-load", () => {
      if (failedLoad || wc.isDestroyed() || wc.getURL().startsWith(GUEST_BOOTSTRAP_PREFIX)) return;
      void this.history.record(wc.getURL(), wc.getTitle(), Date.now(), entry.favicon).catch(() => {
        // History persistence failure must not interrupt navigation.
      });
    });
    wc.on("did-navigate", (_event, url) => {
      // A new document may not declare a favicon at all. Clear the previous
      // page's icon before the next page-favicon-updated event arrives, and
      // report it now: otherwise the tab keeps showing the old site's icon
      // until some unrelated event happens to fire.
      entry.favicon = "";
      push();
      if (!/^file:/i.test(url)) return;
      try {
        this.watchDirForReload(entry, dirname(fileURLToPath(url)));
      } catch {
        // Non-path file URL — keep the previous watcher.
      }
    });
    wc.on("did-start-loading", push);
    wc.on("did-stop-loading", push);
    wc.on("did-navigate", push);
    wc.on("did-navigate-in-page", push);
    wc.on("page-title-updated", push);
    wc.on("page-favicon-updated", (_event, favicons) => {
      const raw =
        Array.isArray(favicons) && typeof favicons[0] === "string" ? favicons[0] : "";
      rememberFavicon(raw);
      // The browser chrome is a plugin view under an egress allowlist that
      // cancels every remote request, so it can never render this URL itself.
      // Read the bytes here, where the network is reachable, and replace the
      // icon with the inlined form once it arrives.
      if (raw && isRemoteFavicon(raw)) {
        void inlineFavicon(raw).then((inlined) => {
          // A newer navigation may have replaced the icon while this loaded.
          if (!inlined || entry.favicon !== raw) return;
          rememberFavicon(inlined);
          if (!failedLoad && !wc.isDestroyed()) {
            void this.history.updateFavicon(wc.getURL(), inlined).catch(() => {
              // An icon write must not interrupt browsing or revive removed history.
            });
          }
          push();
        });
      }
      if (!failedLoad && !wc.isDestroyed() && entry.favicon) {
        void this.history.updateFavicon(wc.getURL(), entry.favicon).catch(() => {
          // An icon write must not interrupt browsing or revive removed history.
        });
      }
      push();
    });
    wc.on("did-fail-load", push);
    }).catch(() => { /* A closed or evicted pending guest must not navigate. */ });
    return entry;
  }
}
