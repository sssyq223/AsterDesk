import { ipcMain, session, WebContentsView, type BrowserWindow, type WebContents, type WebPreferences } from "electron";
import { randomUUID } from "node:crypto";
import { builtinWindowBackground } from "@asterdesk/shared";
import { IPC } from "@asterdesk/shared/protocol";
import { state } from "./main-state";
import type { WorkPanelGuestSnapshot, WorkPanelGuestDescriptor } from "../shared/work-panel-guests";
import { sameWorkPanelGuestOwner, type WorkPanelGuestOwner } from "../shared/work-panel-guests";

/** ADR 0303: native fallback is opt-in; policy always remains in main. */
export const workPanelGuestBackend = process.env.ASTERDESK_WORK_PANEL_BACKEND === "native" ? "native" : "webview";
const TOKEN_ARGUMENT = "--asterdesk-work-panel-guest=";
const ATTACH_TIMEOUT_MS = 15_000;
type Rect = WorkPanelGuestDescriptor["bounds"];

export class WorkPanelSurface {
  readonly id = randomUUID();
  readonly ready: Promise<WebContents>;
  webContents: WebContents | null = null;
  readonly native: WebContentsView | null;
  bounds: Rect = { x: 0, y: 0, width: 1, height: 1 };
  visible = false;
  disposed = false;
  attaching = false;
  private resolveReady!: (wc: WebContents) => void;
  private rejectReady!: (error: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private presentationOwner?: WorkPanelGuestOwner;
  private nativeWindow: BrowserWindow | null = null;
  private detachedWindow: BrowserWindow | null = null;

  get owner(): WorkPanelGuestOwner | undefined { return this.presentationOwner; }
  set owner(owner: WorkPanelGuestOwner | undefined) {
    if (this.disposed || sameWorkPanelGuestOwner(this.presentationOwner, owner)) return;
    this.presentationOwner = owner ? { ...owner } : undefined;
    workPanelSurfaces.publish();
  }

  constructor(readonly preferences: WebPreferences, readonly layer: "plugin" | "page", readonly backend: "native" | "webview" = workPanelGuestBackend) {
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    // The owner may close/evict a pending surface before it ever awaits readiness.
    void this.ready.catch(() => {});
    this.native = backend === "native" ? new WebContentsView({ webPreferences: preferences }) : null;
    if (this.native) {
      // A fresh view paints white until its document commits, so the dock showed
      // a white flash against its own tone on every native-backend open. Seed the
      // view with the resolved window background; the guest still repaints over
      // it once it loads.
      this.native.setBackgroundColor(builtinWindowBackground(state.pluginPanelTheme));
      this.accept(this.native.webContents);
    }
    else this.timer = setTimeout(() => this.fail(new Error("Work-panel guest attachment timed out")), ATTACH_TIMEOUT_MS);
  }

  get destroyed(): boolean { return this.disposed || Boolean(this.webContents?.isDestroyed()); }

  accept(wc: WebContents): void {
    if (this.disposed || this.webContents) { if (!wc.isDestroyed()) wc.close(); return; }
    clearTimeout(this.timer);
    this.webContents = wc;
    wc.once("destroyed", () => this.destroy());
    wc.once("render-process-gone", () => this.destroy());
    this.resolveReady(wc);
  }

  setBounds(bounds: Rect): void {
    if (this.disposed) return;
    if (Object.keys(bounds).every(key => bounds[key as keyof Rect] === this.bounds[key as keyof Rect])) return;
    this.bounds = { ...bounds };
    this.native?.setBounds(this.bounds);
    workPanelSurfaces.publish();
  }

  /** Native-only transfer: never creates, navigates or replaces the guest document. */
  moveToWindow(window: BrowserWindow | null): void {
    if (!this.native || this.disposed) throw new Error("Surface cannot be moved between windows");
    this.removeNative();
    this.detachedWindow = window;
    this.setVisible(this.visible);
  }

  private removeNative(): void {
    const window = this.nativeWindow;
    if (this.native && window && !window.isDestroyed() && window.contentView.children.includes(this.native)) {
      window.contentView.removeChildView(this.native);
    }
    this.nativeWindow = null;
  }

  setVisible(visible: boolean): void {
    if (this.disposed) return;
    const changed = this.visible !== visible;
    this.visible = visible;
    const window = this.detachedWindow ?? workPanelSurfaces.window;
    if (this.native && window && !window.isDestroyed()) {
      if (this.nativeWindow && this.nativeWindow !== window) this.removeNative();
      const children = window.contentView.children;
      if (children.includes(this.native) && (!visible || children.at(-1) !== this.native)) window.contentView.removeChildView(this.native);
      if (visible && !window.contentView.children.includes(this.native)) window.contentView.addChildView(this.native);
      this.native.setBounds(this.bounds);
      this.nativeWindow = visible ? window : null;
    }
    if (!visible) this.removeNative();
    if (changed) workPanelSurfaces.publish();
  }

  fail(error: Error): void { this.rejectReady(error); this.destroy(); }

  destroy(): void {
    if (this.disposed) return;
    this.setVisible(false);
    this.disposed = true;
    clearTimeout(this.timer);
    this.rejectReady(new Error("Work-panel guest was closed before attachment"));
    workPanelSurfaces.remove(this.id);
    if (this.webContents && !this.webContents.isDestroyed()) this.webContents.close();
  }
}

class WorkPanelSurfaces {
  window: BrowserWindow | null = null;
  private entries = new Map<string, WorkPanelSurface>();
  private revision = 0;
  private registered = false;
  private publishQueued = false;

  setWindow(window: BrowserWindow | null): void {
    if (window === this.window) return;
    // A new owner cannot adopt a prior window's guests or attach capabilities.
    for (const surface of [...this.entries.values()]) surface.destroy();
    this.window = window;
    if (!this.registered) {
      this.registered = true;
      ipcMain.handle(IPC.invoke.workPanelGuestsGet, (event) => {
        if (!this.window || event.sender !== this.window.webContents || event.senderFrame !== event.sender.mainFrame) {
          throw new Error("Work-panel guest state is restricted to the main window");
        }
        return { ok: true, data: this.snapshot() };
      });
    }
    if (!window) return;
    const owner = window.webContents;
    owner.on("did-attach-webview", (_event, guest) => {
      // Navigating at dom-ready races the bootstrap's did-finish-load: Electron
      // can resolve the next loadURL promise with that earlier completion.
      guest.once("did-finish-load", () => {
        const prefix = "about:blank#asterdesk-guest-";
        const url = guest.getURL();
        const token = url.startsWith(prefix) ? url.slice(prefix.length) : "";
        const surface = this.entries.get(token);
        if (this.window?.webContents !== owner || !surface || !surface.attaching || surface.disposed || surface.webContents ||
            guest.session !== session.fromPartition(surface.preferences.partition!)) {
          if (!guest.isDestroyed()) guest.close();
          return;
        }
        // Initial document is inert; no target loads until its owner installs policy/bridge listeners.
        surface.accept(guest);
      });
    });
    owner.on("render-process-gone", () => {
      if (this.window?.webContents === owner) for (const surface of [...this.entries.values()]) surface.destroy();
    });
    window.once("closed", () => { if (this.window === window) this.setWindow(null); });
  }

  create(preferences: WebPreferences, layer: "plugin" | "page", backend: "native" | "webview" = workPanelGuestBackend): WorkPanelSurface {
    const surface = new WorkPanelSurface(preferences, layer, backend);
    this.entries.set(surface.id, surface);
    this.publish();
    return surface;
  }

  remove(id: string): void { this.entries.delete(id); this.publish(); }

  /** Called by the global deny hook. Unregistered windows/guests always fail closed. */
  authorize(sender: WebContents, preferences: WebPreferences, params: Record<string, string>): boolean {
    if (sender !== this.window?.webContents) return false;
    const prefix = "about:blank#asterdesk-guest-";
    const id = params.src?.startsWith(prefix) ? params.src.slice(prefix.length) : "";
    const surface = this.entries.get(id);
    if (!surface || surface.native || surface.disposed || surface.attaching || surface.webContents || params.partition !== surface.preferences.partition) return false;
    surface.attaching = true;
    // Never merge renderer-controlled preferences. Only main-owned, allowlisted fields survive.
    for (const key of Object.keys(preferences)) delete (preferences as Record<string, unknown>)[key];
    Object.assign(preferences, {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
      navigateOnDragDrop: false, partition: surface.preferences.partition,
      ...(surface.preferences.preload ? { preload: surface.preferences.preload } : {}),
      additionalArguments: [...(surface.preferences.additionalArguments ?? []), TOKEN_ARGUMENT + surface.id],
    });
    return true;
  }

  snapshot(): WorkPanelGuestSnapshot {
    return { revision: this.revision, guests: [...this.entries.values()].filter(s => !s.native && !s.disposed).map(s => ({
      id: s.id, src: "about:blank#asterdesk-guest-" + s.id,
      partition: s.preferences.partition!, bounds: s.bounds, visible: s.visible, layer: s.layer,
      ...(s.owner ? { owner: s.owner } : {}),
    })) };
  }

  publish(): void {
    this.revision++;
    if (this.publishQueued) return;
    this.publishQueued = true;
    queueMicrotask(() => {
      this.publishQueued = false;
      const wc = this.window?.webContents;
      if (wc && !wc.isDestroyed()) wc.send(IPC.event.workPanelGuestsChanged, this.snapshot());
    });
  }
}

export const workPanelSurfaces = new WorkPanelSurfaces();
