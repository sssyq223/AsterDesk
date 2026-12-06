import { app, dialog, type BrowserWindow } from "electron";
import { catalogs, isAppLocale } from "@asterdesk/i18n";
import { join } from "node:path";
import type { HostProcess } from "./host-process";
import { createNotificationAudioPlayer } from "./notification-audio-player";
import { createNotificationSoundService, importNotificationSound } from "./notification-sound";

export function createNotificationSoundRuntime(deps: {
  dataDir: string;
  getHost(): HostProcess | null;
  getWindow(): BrowserWindow | null;
  getLocale(): string;
}) {
  const directory = join(deps.dataDir, "notification-sounds");
  const service = createNotificationSoundService({
    directory,
    player: createNotificationAudioPlayer(),
    async getSettings() {
      const host = deps.getHost();
      if (!host) throw new Error("host unavailable");
      // A stalled host cannot indefinitely delay an otherwise eligible banner.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          host.call<{ notificationSound?: unknown }>("settings.get"),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error("Notification settings timed out")), 1500);
          }),
        ]);
      } finally { clearTimeout(timeout); }
    },
  });
  let choosing = false;
  app.once("before-quit", service.dispose);
  return {
    ...service,
    async choose() {
      const window = deps.getWindow();
      if (!window || window.isDestroyed()) return null;
      if (choosing) throw new Error("Notification audio picker is already open");
      choosing = true;
      try {
        const locale = deps.getLocale();
        const labels = catalogs[isAppLocale(locale) ? locale : "en"].settings;
        const result = await dialog.showOpenDialog(window, {
          title: labels.notificationSoundChoose,
          properties: ["openFile"],
          filters: [{ name: labels.notificationSoundFiles, extensions: ["mp3", "wav", "ogg"] }],
        });
        if (result.canceled || !result.filePaths[0] || window.isDestroyed() || deps.getWindow() !== window) return null;
        return await importNotificationSound(result.filePaths[0], directory);
      } finally { choosing = false; }
    },
  };
}
