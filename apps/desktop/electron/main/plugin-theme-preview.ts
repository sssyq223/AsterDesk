import { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { THEME_CSS_MAX_BYTES, THEME_ASSET_MAX_BYTES, type PluginThemePreviewInput } from "@asterdesk/plugin-sdk";
import { renderThemeFixture, themePreviewDocument, themePreviewScenes } from "./plugin-theme-preview-fixture";

interface Surface {
  win: BrowserWindow;
  tail: Promise<unknown>;
  pending: number;
  closed: Promise<never>;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}
const surfaces = new Map<string, Surface>();

export function releaseThemePreview(owner: string) {
  const surface = surfaces.get(owner);
  if (!surface) return;
  surfaces.delete(owner);
  clearTimeout(surface.timer);
  surface.reject(new Error("Theme preview closed"));
  if (!surface.win.isDestroyed()) surface.win.destroy();
}

function open(owner: string): Surface {
  if (surfaces.size >= 4) throw new Error("Too many theme previews");
  const win = new BrowserWindow({
    show: false, frame: false, useContentSize: true, skipTaskbar: true, focusable: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      devTools: false, webSecurity: true, partition: `theme-preview-${randomUUID()}` },
  });
  let reject!: Surface["reject"];
  const closed = new Promise<never>((_resolve, fail) => { reject = fail; });
  void closed.catch(() => undefined);
  const surface: Surface = { win, pending: 0, tail: Promise.resolve(), closed, reject };
  surfaces.set(owner, surface);
  try {
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", event => event.preventDefault());
    contents.on("will-redirect", event => event.preventDefault());
    contents.on("will-attach-webview", event => event.preventDefault());
    contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    contents.session.setPermissionCheckHandler(() => false);
    contents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith("data:") }));
    const fail = () => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); };
    contents.once("render-process-gone", fail);
    win.once("unresponsive", fail);
    win.once("closed", () => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); });
    surface.tail = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(themePreviewDocument)}`);
    return surface;
  } catch (error) {
    releaseThemePreview(owner);
    throw error;
  }
}

function size(value: unknown, fallback: number, max: number) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(240, Math.min(max, Math.round(value))) : fallback;
}

/** Receives CSS already sanitized by the runtime. It never loads the app, its
 * preload, a session DOM, or plugin URLs; approved images are bounded snapshots. */
export async function previewTheme(owner: string, input: PluginThemePreviewInput, approvedAssets: string[]): Promise<Record<string, unknown>> {
  if (input.action === "dispose") { releaseThemePreview(owner); return { ok: true }; }
  if (input.action === "validate") return { ok: true, css: input.css, assets: approvedAssets };
  if (input.action === "capabilities") return {
    version: 1, liveCanvas: false, maxCssBytes: THEME_CSS_MAX_BYTES, maxAssetBytes: THEME_ASSET_MAX_BYTES,
    scenes: structuredClone(themePreviewScenes), states: ["hover", "focus", "disabled", "selected"],
    actions: ["render", "components", "inspect", "interact", "hitTest", "dispose", "validate", "capabilities"],
  };
  if (!["render", "components", "inspect", "interact", "hitTest"].includes(input.action)) throw new Error("Unknown preview action");
  const scene = input.scene ?? "shell";
  if (!themePreviewScenes.some(entry => entry.id === scene)) throw new Error("Unknown preview scene");
  // Only literal safe IDs from sanitized selectors; no HTML or arbitrary attrs.
  const markers = [...(input.css ?? "").matchAll(/\[data-plugin-theme\s*=\s*["'](plugin:[a-zA-Z0-9._-]+:[a-zA-Z][a-zA-Z0-9_-]{0,63})["']\]/g)].map(match => match[1]);
  const request = {
    action: input.action, css: input.css, assets: approvedAssets, base: input.base === "light" ? "light" as const : "dark" as const,
    width: size(input.width, 1280, 2560), height: size(input.height, 800, 1600), scene, markers: markers.slice(0, 1),
    component: typeof input.component === "string" ? input.component.slice(0, 128) : undefined,
    states: Array.isArray(input.states) ? input.states.filter(state => ["hover", "focus", "disabled", "selected"].includes(state)).slice(0, 4) : [],
    x: typeof input.x === "number" && Number.isFinite(input.x) ? input.x : 0,
    y: typeof input.y === "number" && Number.isFinite(input.y) ? input.y : 0,
  };
  const surface = surfaces.get(owner) ?? open(owner);
  if (surface.pending >= 4) throw new Error("Theme preview busy");
  surface.pending++;
  clearTimeout(surface.timer);
  const current = () => {
    if (surfaces.get(owner) !== surface || surface.win.isDestroyed()) throw new Error("Theme preview closed");
  };
  const work = surface.tail.then(async () => {
    current();
    surface.win.setContentSize(request.width, request.height);
    const result: Record<string, unknown> = await surface.win.webContents.executeJavaScript(`(${renderThemeFixture.toString()})(${JSON.stringify(request)})`);
    current();
    if (request.action !== "render" && request.action !== "interact") return result;
    const image = await surface.win.webContents.capturePage();
    current();
    if (image.isEmpty()) throw new Error("Empty theme capture");
    return { ...result, image: image.toDataURL(), width: request.width, height: request.height };
  });
  const job = Promise.race([work, surface.closed]);
  surface.tail = job.catch(() => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); });
  const watchdog = setTimeout(() => { if (surfaces.get(owner) === surface) releaseThemePreview(owner); }, 15000);
  try { return await job; }
  finally {
    clearTimeout(watchdog);
    if (--surface.pending === 0 && surfaces.get(owner) === surface) surface.timer = setTimeout(() => releaseThemePreview(owner), 30000);
  }
}
