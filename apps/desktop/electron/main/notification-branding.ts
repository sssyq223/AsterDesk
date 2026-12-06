import { app, shell } from "electron";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { APP_ID, APP_NAME } from "@asterdesk/shared";
import { registerWindowsNotificationIdentity } from "./windows-notification-identity";

type IdentityStatus = "skipped" | "ready" | "updated" | "failed";

export function applicationIconPath(): string | undefined {
  const path = app.isPackaged
    ? join(process.resourcesPath, "app-icon.ico")
    : join(app.getAppPath(), "build", "icon.ico");
  return process.platform === "win32" && existsSync(path) ? path : undefined;
}

export function notificationHeaderIconPath(): string | undefined {
  const path = app.isPackaged
    ? join(process.resourcesPath, "notification-icon.png")
    : join(app.getAppPath(), "build", "notification-icon.png");
  return process.platform === "win32" && existsSync(path) ? path : undefined;
}

/** Use PNG display assets for native headers; retain ICO for shell/window icons. */
export async function ensureWindowsNotificationAssets(isolatedProfile: boolean): Promise<IdentityStatus> {
  if (process.platform !== "win32" || !app.isPackaged || isolatedProfile) return "skipped";
  const iconSource = notificationHeaderIconPath();
  if (!iconSource) return "failed";
  try {
    return await registerWindowsNotificationIdentity({
      appId: APP_ID,
      displayName: APP_NAME,
      iconSource,
      cacheDirectory: join(app.getPath("userData"), "notification-assets"),
    });
  } catch {
    // Startup logs this result; shortcut-based native delivery remains usable.
    return "failed";
  }
}

/** Portable builds also need a stable Start Menu identity, not just a desktop link. */
export function ensureWindowsNotificationShortcut(isolatedProfile: boolean): IdentityStatus {
  // Main exports ASTERDESK_DATA_DIR for all child processes after resolving its
  // profile. Use the launch-time isolation flag, not that mutated environment.
  if (process.platform !== "win32" || !app.isPackaged || isolatedProfile) return "skipped";
  const path = join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs", `${APP_NAME}.lnk`);
  const icon = applicationIconPath() ?? process.execPath;
  try {
    const exists = existsSync(path);
    if (exists) {
      const link = shell.readShortcutLink(path);
      if (link.target === process.execPath && link.appUserModelId === APP_ID && link.icon === icon) return "ready";
    }
    mkdirSync(dirname(path), { recursive: true });
    return shell.writeShortcutLink(path, exists ? "update" : "create", {
      target: process.execPath, cwd: dirname(process.execPath),
      description: APP_NAME, icon, iconIndex: 0, appUserModelId: APP_ID,
    }) ? "updated" : "failed";
  } catch { return "failed"; }
}
