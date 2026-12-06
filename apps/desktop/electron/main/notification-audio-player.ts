import { BrowserWindow } from "electron";
import type { NotificationAudioPlayer } from "./notification-sound";

const PLAYER_PAGE = "data:text/html;charset=utf-8," + encodeURIComponent(
  '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src data:; connect-src \'none\'"></head><body></body></html>',
);

/** One short-lived sandboxed player; replacing audio also releases the old decoder. */
export function createNotificationAudioPlayer(): NotificationAudioPlayer {
  let cancel: (() => void) | undefined;
  return {
    stop() { cancel?.(); },
    play(dataUrl: string): Promise<void> {
      cancel?.();
      return new Promise<void>((resolve, reject) => {
        const window = new BrowserWindow({
          show: false, skipTaskbar: true,
          webPreferences: {
            nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
            backgroundThrottling: false, autoplayPolicy: "no-user-gesture-required",
            partition: "notification-audio",
          },
        });
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          if (cancel === stop) cancel = undefined;
          if (!window.isDestroyed()) window.destroy();
          if (error) reject(error); else resolve();
        };
        const stop = () => finish();
        cancel = stop;
        // Long tracks and unresponsive decoders cannot outlive a short notification.
        const timeout = setTimeout(stop, 10_000);
        window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        window.webContents.on("will-navigate", event => event.preventDefault());
        window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        window.webContents.session.setPermissionCheckHandler(() => false);
        window.webContents.once("render-process-gone", () => finish(new Error("Notification audio renderer stopped")));
        window.once("closed", () => finish());
        void window.loadURL(PLAYER_PAGE).then(async () => {
          if (settled || window.isDestroyed()) return;
          await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
            const audio = new Audio(${JSON.stringify(dataUrl)});
            audio.onended = () => resolve(true);
            audio.onerror = () => reject(new Error("Notification audio cannot be decoded"));
            audio.play().catch(reject);
          })`, true);
          finish();
        }).catch(() => finish(new Error("Notification audio playback failed")));
      });
    },
  };
}
