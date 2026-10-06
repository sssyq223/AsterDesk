import { existsSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { protocol } from "electron";
import type { WallpaperFit, WallpaperItem, WallpaperKind } from "@asterdesk/shared";
import { createWallpaperFileResponse } from "./wallpaper-byte-range";
import {
  sceneRuntimeAsset,
  sceneWallpaperRuntimeUrl,
  WALLPAPER_RUNTIME_HOST,
  WALLPAPER_SCHEME,
} from "./wallpaper-runtime";
export { WALLPAPER_SCHEME } from "./wallpaper-runtime";

export const WALLPAPER_ENGINE_APP_ID = "431960";

type RegisteredWallpaper = {
  id: string;
  title: string;
  kind: WallpaperKind;
  fit?: WallpaperFit;
  root: string;
  preview?: string;
  media?: string;
  entry?: string;
  diagnostics?: string[];
};

function inside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

function workshopRoot(root: string): boolean {
  const normalized = resolve(root).replaceAll("\\", "/").toLowerCase();
  return /\/steamapps\/workshop\/content\/431960\/[^/]+$/.test(normalized);
}

function safeAsset(root: string, asset: unknown): string | null {
  if (typeof asset !== "string" || !asset || asset.includes("\0")) return null;
  const path = resolve(root, asset);
  return inside(root, path) && existsSync(path) && statSync(path).isFile() ? path : null;
}

function toItem(pluginId: string, input: RegisteredWallpaper, selected: string | null): WallpaperItem | null {
  if (!input.id || !workshopRoot(input.root)) return null;
  const preview = safeAsset(input.root, input.preview);
  const media = safeAsset(input.root, input.media);
  const entry = safeAsset(input.root, input.entry);
  const fit = input.fit ?? "contain";
  return {
    id: `${pluginId}:${input.id}`,
    title: input.title || input.id,
    kind: input.kind,
    fit,
    previewUrl: preview ? wallpaperUrl(pluginId, input.id, input.preview!) : null,
    mediaUrl: media ? wallpaperUrl(pluginId, input.id, input.media!) : null,
    runtimeUrl: input.kind === "scene" && entry
      ? sceneWallpaperRuntimeUrl(pluginId, input.id, fit)
      : null,
    entry: entry ? input.entry! : null,
    selected: selected === `${pluginId}:${input.id}`,
    diagnostics: Array.isArray(input.diagnostics) ? input.diagnostics.slice(0, 8).map(String) : [],
  };
}

export function wallpaperUrl(pluginId: string, id: string, asset: string): string {
  const encodedAsset = asset.split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join("/");
  return `${WALLPAPER_SCHEME}://${encodeURIComponent(pluginId)}/${encodeURIComponent(id)}/${encodedAsset}`;
}

export class WallpaperEngineService {
  private catalogs = new Map<string, Map<string, RegisteredWallpaper>>();
  private selected: string | null = null;
  private disposed = false;
  private readonly onChanged?: () => void;

  constructor(onChanged?: () => void) {
    this.onChanged = onChanged;
  }

  register(pluginId: string, entries: unknown): WallpaperItem[] {
    if (this.disposed) throw new Error("wallpaper service disposed");
    if (!Array.isArray(entries)) throw new Error("wallpaper catalog must be an array");
    const catalog = new Map<string, RegisteredWallpaper>();
    for (const raw of entries.slice(0, 500)) {
      if (!raw || typeof raw !== "object") continue;
      const input = raw as Partial<RegisteredWallpaper>;
      if (typeof input.id !== "string" || typeof input.root !== "string") continue;
      if (!["image", "video", "web", "scene"].includes(String(input.kind))) continue;
      const item: RegisteredWallpaper = {
        id: input.id,
        title: String(input.title ?? input.id),
        kind: input.kind as WallpaperKind,
        fit: ["cover", "contain", "center", "stretch"].includes(String(input.fit))
          ? input.fit as WallpaperFit
          : "contain",
        root: input.root,
        preview: typeof input.preview === "string" ? input.preview : undefined,
        media: typeof input.media === "string" ? input.media : undefined,
        entry: typeof input.entry === "string" ? input.entry : undefined,
        diagnostics: Array.isArray(input.diagnostics) ? input.diagnostics.map(String) : [],
      };
      if (workshopRoot(item.root) && existsSync(item.root) && statSync(item.root).isDirectory()) catalog.set(item.id, item);
    }
    this.catalogs.set(pluginId, catalog);
    if (!this.selected || !this.list().some((item) => item.id === this.selected)) this.selected = this.list()[0]?.id ?? null;
    this.onChanged?.();
    return this.list();
  }

  list(): WallpaperItem[] {
    const items: WallpaperItem[] = [];
    for (const [pluginId, catalog] of this.catalogs) {
      for (const entry of catalog.values()) {
        const item = toItem(pluginId, entry, this.selected);
        if (item) items.push(item);
      }
    }
    return items.sort((a, b) => a.title.localeCompare(b.title));
  }

  select(id: string | null): WallpaperItem | null {
    if (id === null) {
      this.selected = null;
      this.onChanged?.();
      return null;
    }
    if (!this.list().some((item) => item.id === id)) throw new Error("wallpaper not found");
    this.selected = id;
    this.onChanged?.();
    return this.list().find((item) => item.id === id) ?? null;
  }

  selectedItem(): WallpaperItem | null {
    return this.selected ? this.list().find((item) => item.id === this.selected) ?? null : null;
  }

  resolveResource(pluginId: string, id: string, asset: string): string | null {
    const entry = this.catalogs.get(pluginId)?.get(id);
    return entry ? safeAsset(entry.root, asset) : null;
  }

  unregister(pluginId: string): void {
    this.catalogs.delete(pluginId);
    if (this.selected?.startsWith(`${pluginId}:`)) this.selected = this.list()[0]?.id ?? null;
    this.onChanged?.();
  }

  dispose(): void {
    this.disposed = true;
    this.catalogs.clear();
    this.selected = null;
  }
}

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".bmp": "image/bmp", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mov": "video/quicktime", ".m4v": "video/mp4", ".avi": "video/x-msvideo",
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".pkg": "application/octet-stream",
};

function webWallGlRoot(): string | null {
  const candidates = [
    join(process.resourcesPath || "", "plugins", "pi.wallpaper-engine", "webwallgl"),
    join(__dirname, "../../resources/plugins/pi.wallpaper-engine/webwallgl"),
    join(__dirname, "../../../resources/plugins/pi.wallpaper-engine/webwallgl"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "index.html"))) ?? null;
}

function notFound(): Response {
  return new Response("not found", { status: 404, headers: { "content-type": "text/plain", "x-content-type-options": "nosniff" } });
}

export function registerWallpaperEngineScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: WALLPAPER_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
}

export function installWallpaperEngineProtocol(service: WallpaperEngineService): void {
  protocol.handle(WALLPAPER_SCHEME, createWallpaperHandler(service));
}

const wallpaperSessions = new WeakSet<Electron.Session>();

export function installWallpaperEngineProtocolForSession(targetSession: Electron.Session, service: WallpaperEngineService): void {
  if (wallpaperSessions.has(targetSession)) return;
  targetSession.protocol.handle(WALLPAPER_SCHEME, createWallpaperHandler(service));
  wallpaperSessions.add(targetSession);
}

function createWallpaperHandler(service: WallpaperEngineService): (request: Request) => Response {
  return (request) => {
    let url: URL;
    try { url = new URL(request.url); } catch { return notFound(); }
    if (url.hostname === WALLPAPER_RUNTIME_HOST) {
      const relativeAsset = sceneRuntimeAsset(url.pathname);
      const runtimeRoot = webWallGlRoot();
      const absolute = relativeAsset && runtimeRoot ? safeAsset(runtimeRoot, relativeAsset) : null;
      if (!absolute) return notFound();
      return createWallpaperFileResponse(request, absolute, MIME_TYPES[extname(absolute).toLowerCase()] ?? "application/octet-stream") ?? notFound();
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length < 2) return notFound();
    let id: string;
    let asset: string;
    try {
      id = decodeURIComponent(parts.shift()!);
      asset = parts.map((part) => decodeURIComponent(part)).join("/");
    } catch { return notFound(); }
    const absolute = service.resolveResource(decodeURIComponent(url.hostname), id, asset);
    if (!absolute) return notFound();
    const name = basename(absolute);
    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    return createWallpaperFileResponse(request, absolute, MIME_TYPES[ext] ?? "application/octet-stream") ?? notFound();
  };
}
