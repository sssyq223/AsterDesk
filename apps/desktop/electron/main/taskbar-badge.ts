import { app, nativeImage, type BrowserWindow, type NativeImage } from "electron";
import { join } from "node:path";

type TaskbarBadgeHost = {
  call: <T>(method: string, params?: unknown) => Promise<T>;
};

export type TaskbarBadgeRefresherDependencies = {
  getWindow: () => BrowserWindow | null;
  getHost: () => TaskbarBadgeHost | null;
  onError?: (reason: string) => void;
};

const MAX_DISPLAYED_COUNT = 99;
const BADGE_SIZE = 32;
let badgeSheet: NativeImage | undefined;

/**
 * Windows does not expose a native numeric app badge through Electron's
 * cross-platform app API. Overlay icons are the taskbar-native equivalent and
 * are also what makes the count visible while the window is minimized.
 */
export function setTaskbarBadge(window: BrowserWindow | null, count: number, onError?: (reason: string) => void): void {
  if (process.platform !== "win32" || !window || window.isDestroyed()) return;

  try {
    if (!Number.isFinite(count) || count <= 0) {
      window.setOverlayIcon(null, "");
      return;
    }

    const displayedCount = Math.min(Math.max(1, Math.floor(count)), MAX_DISPLAYED_COUNT);
    const label = count > MAX_DISPLAYED_COUNT ? "99+" : String(displayedCount);
    // nativeImage decodes raster formats, not SVG. Pre-rendered cells keep
    // the overlay synchronous and independent of a renderer/font lifetime.
    if (!badgeSheet || badgeSheet.isEmpty()) {
      const directory = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), "build");
      badgeSheet = nativeImage.createFromPath(join(directory, "taskbar-badges.png"));
    }
    if (badgeSheet.isEmpty()) {
      onError?.("badge-image-unavailable");
      return;
    }
    const index = count > MAX_DISPLAYED_COUNT ? MAX_DISPLAYED_COUNT : displayedCount - 1;
    const overlay = badgeSheet.crop({ x: index * BADGE_SIZE, y: 0, width: BADGE_SIZE, height: BADGE_SIZE });
    if (overlay.isEmpty()) {
      onError?.("badge-cell-empty");
      return;
    }
    window.setOverlayIcon(overlay, `${label} completed task${label === "1" ? "" : "s"}`);
  } catch {
    // Decoration failures remain observable without affecting the chat runtime.
    onError?.("native-overlay-failed");
  }
}

/** Reconcile the Windows taskbar badge with the host's durable unread count. */
export function createTaskbarBadgeRefresher({
  getWindow,
  getHost,
  onError,
}: TaskbarBadgeRefresherDependencies): () => Promise<void> {
  let refreshSerial = 0;

  return async () => {
    if (process.platform !== "win32") return;
    const window = getWindow();
    const host = getHost();
    if (!window || window.isDestroyed() || !host) return;

    const serial = ++refreshSerial;
    try {
      const result = await host.call<{ unreadCount?: unknown }>(
        "notification.list",
        { unreadOnly: true, limit: 1 },
      );
      if (serial !== refreshSerial || host !== getHost() || window !== getWindow()) return;
      const unreadCount =
        typeof result?.unreadCount === "number" && Number.isFinite(result.unreadCount)
          ? result.unreadCount
          : 0;
      setTaskbarBadge(window, unreadCount, onError);
    } catch {
      // A host restart can race this best-effort decoration refresh.
      onError?.("unread-count-unavailable");
    }
  };
}
