import { nativeImage, type BrowserWindow } from "electron";

type TaskbarBadgeHost = {
  call: <T>(method: string, params?: unknown) => Promise<T>;
};

export type TaskbarBadgeRefresherDependencies = {
  getWindow: () => BrowserWindow | null;
  getHost: () => TaskbarBadgeHost | null;
};

const MAX_DISPLAYED_COUNT = 99;

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

/**
 * Windows does not expose a native numeric app badge through Electron's
 * cross-platform app API. Overlay icons are the taskbar-native equivalent and
 * are also what makes the count visible while the window is minimized.
 */
export function setTaskbarBadge(window: BrowserWindow | null, count: number): void {
  if (process.platform !== "win32" || !window || window.isDestroyed()) return;

  try {
    if (!Number.isFinite(count) || count <= 0) {
      window.setOverlayIcon(null, "");
      return;
    }

    const displayedCount = Math.min(Math.max(1, Math.floor(count)), MAX_DISPLAYED_COUNT);
    const label = count > MAX_DISPLAYED_COUNT ? "99+" : String(displayedCount);
    const fontSize = label.length >= 3 ? 12 : 16;
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
        <circle cx="16" cy="16" r="15" fill="#d92d20" stroke="#ffffff" stroke-width="2"/>
        <text x="16" y="16" dy="0.36em" text-anchor="middle"
          font-family="Segoe UI, Arial, sans-serif" font-size="${fontSize}px"
          font-weight="700" fill="#ffffff">${escapeXml(label)}</text>
      </svg>`;
    const overlay = nativeImage.createFromDataURL(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    );
    window.setOverlayIcon(overlay, `${label} completed task${label === "1" ? "" : "s"}`);
  } catch {
    // Taskbar decoration is best effort and must never affect the chat runtime.
  }
}

/** Reconcile the Windows taskbar badge with the host's durable unread count. */
export function createTaskbarBadgeRefresher({
  getWindow,
  getHost,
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
      if (serial !== refreshSerial || host !== getHost()) return;
      const unreadCount =
        typeof result?.unreadCount === "number" && Number.isFinite(result.unreadCount)
          ? result.unreadCount
          : 0;
      setTaskbarBadge(window, unreadCount);
    } catch {
      // A host restart can race this best-effort decoration refresh.
    }
  };
}
