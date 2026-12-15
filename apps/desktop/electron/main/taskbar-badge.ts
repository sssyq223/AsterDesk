import { app, nativeImage, type BrowserWindow, type NativeImage } from "electron";
import { join } from "node:path";
import type { AppNotification } from "@asterdesk/shared";

type TaskbarBadgeHost = {
  call: <T>(method: string, params?: unknown) => Promise<T>;
};

export type TaskbarBadgeRefresherDependencies = {
  getWindow: () => BrowserWindow | null;
  getHost: () => TaskbarBadgeHost | null;
  onError?: (reason: string) => void;
  onFocus?: () => void;
};

export type TaskbarBadgeRefresher = (() => Promise<void>) & {
  observe: (notification: Pick<AppNotification, "id" | "readAt" | "assistantReply">) => Promise<void>;
  dispose: () => void;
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

/** Taskbar attention is separate from the durable inbox: returning to the app attends it. */
export function createTaskbarBadgeRefresher({
  getWindow,
  getHost,
  onError,
  onFocus,
}: TaskbarBadgeRefresherDependencies): TaskbarBadgeRefresher {
  let refreshSerial = 0;
  let ownerHost: TaskbarBadgeHost | null = null;
  let ownerWindow: BrowserWindow | null = null;
  let detachWindow = () => {};
  const pending = new Set<string>();
  const observed = new Set<string>();

  const focused = (window: BrowserWindow) =>
    !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused();

  function bindWindow(window: BrowserWindow): void {
    if (window === ownerWindow) return;
    detachWindow();
    ownerWindow = window;
    const attend = () => {
      if (window !== getWindow() || !focused(window)) return;
      ++refreshSerial;
      pending.clear();
      setTaskbarBadge(window, 0, onError);
      onFocus?.();
    };
    const closed = () => {
      ++refreshSerial;
      detachWindow();
      ownerWindow = null;
    };
    window.on("focus", attend);
    window.on("show", attend);
    window.on("restore", attend);
    window.once("closed", closed);
    detachWindow = () => {
      window.removeListener("focus", attend);
      window.removeListener("show", attend);
      window.removeListener("restore", attend);
      window.removeListener("closed", closed);
    };
  }

  function syncHost(): TaskbarBadgeHost | null {
    const host = getHost();
    if (host !== ownerHost) {
      ++refreshSerial;
      pending.clear();
      observed.clear();
      ownerHost = host;
    }
    return host;
  }

  const refresh = async () => {
    if (process.platform !== "win32") return;
    const window = getWindow();
    const host = syncHost();
    if (!window || window.isDestroyed()) return;
    bindWindow(window);
    if (focused(window)) {
      pending.clear();
      onFocus?.();
    }
    setTaskbarBadge(window, pending.size, onError);

    const serial = ++refreshSerial;
    if (!host || !pending.size) return;
    try {
      const result = await host.call<{ notifications?: Pick<AppNotification, "id">[] }>(
        "notification.list",
        { unreadOnly: true, limit: 200 },
      );
      if (serial !== refreshSerial || host !== getHost() || window !== getWindow()) return;
      if (!Array.isArray(result?.notifications)) {
        onError?.("unread-list-unavailable");
        return;
      }
      const unread = new Set(result.notifications.map(item => item.id));
      for (const id of pending) if (!unread.has(id)) pending.delete(id);
      if (focused(window)) pending.clear();
      setTaskbarBadge(window, pending.size, onError);
    } catch {
      // A host restart can race this best-effort decoration refresh.
      onError?.("unread-count-unavailable");
    }
  };
  return Object.assign(refresh, {
    observe: (notification: Pick<AppNotification, "id" | "readAt" | "assistantReply">) => {
      if (notification.assistantReply) return Promise.resolve();
      syncHost();
      const window = getWindow();
      if (notification.readAt) pending.delete(notification.id);
      else if (!observed.has(notification.id) && (!window || !focused(window))) pending.add(notification.id);
      observed.add(notification.id);
      while (observed.size > 512) observed.delete(observed.values().next().value!);
      // Match the inbox's bounded retained history; replays never increment it.
      while (pending.size > 200) pending.delete(pending.values().next().value!);
      return refresh();
    },
    dispose: () => {
      ++refreshSerial;
      detachWindow();
      ownerWindow = null;
      pending.clear();
      observed.clear();
    },
  });
}
