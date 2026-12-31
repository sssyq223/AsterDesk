import { shell, type BrowserWindow, type WebContents } from "electron";
import { isAllowedHttpUrl, parseAllowedExternalUrl } from "./safe-open-external";

const ACTIVATION_MS = 5_000;
const ACTIVATIONS = new Set(["mouseDown", "mouseUp", "keyDown", "rawKeyDown", "touchStart", "touchEnd", "pointerDown", "pointerUp"]);

/** One login window per presented browser guest. Never installed on plugin views. */
export function bindLoginPopup(page: WebContents, presented: () => BrowserWindow | null): () => void {
  let popup: BrowserWindow | undefined;
  let owner: BrowserWindow | undefined;
  let expires = 0;
  let opening: string | undefined;

  function revoke(): void {
    expires = 0;
    opening = undefined;
    owner?.off("hide", revoke);
    owner?.off("minimize", revoke);
    owner?.off("closed", revoke);
    owner = undefined;
    const child = popup;
    popup = undefined;
    if (child && !child.isDestroyed()) child.destroy();
  }

  function parent(): BrowserWindow | null {
    const win = presented();
    return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() &&
      !page.isDestroyed() && isAllowedHttpUrl(page.getURL()) ? win : null;
  }

  page.on("input-event", (_event, input) => {
    if (popup || !ACTIVATIONS.has(input.type)) return;
    // A cancelled creation may never emit did-create-window.
    if (opening && performance.now() <= expires) return;
    opening = undefined;
    const win = parent();
    if (!win) return;
    if (win !== owner) {
      revoke();
      owner = win;
      win.on("hide", revoke);
      win.on("minimize", revoke);
      win.on("closed", revoke);
    }
    expires = performance.now() + ACTIVATION_MS;
  });
  page.on("did-start-navigation", event => {
    if (event.isMainFrame && !event.isSameDocument) revoke();
  });
  page.on("did-navigate", revoke);
  page.on("render-process-gone", revoke);
  page.once("destroyed", revoke);

  page.setWindowOpenHandler(({ url, disposition, features }) => {
    if (disposition !== "new-window" || !features.trim() || !isAllowedHttpUrl(url) ||
        !owner || popup || opening || performance.now() > expires || parent() !== owner) {
      const external = parseAllowedExternalUrl(url);
      if (external) void shell.openExternal(external);
      return { action: "deny" };
    }
    opening = url;
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        show: false, parent: owner, autoHideMenuBar: true,
        webPreferences: {
          session: page.session, sandbox: true, contextIsolation: true, webSecurity: true,
          nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
          webviewTag: false, allowRunningInsecureContent: false,
        },
      },
    };
  });
  page.on("did-create-window", (child, details) => {
    if (!owner || popup || !opening || details.url !== opening || parent() !== owner || performance.now() > expires) {
      child.destroy();
      return;
    }
    opening = undefined;
    expires = 0;
    popup = child;
    child.once("closed", () => {
      if (popup === child) {
        popup = undefined;
        revoke();
      }
    });
    const blockUnsafe = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
      if ((event.isMainFrame || /^file:/i.test(event.url)) && !isAllowedHttpUrl(event.url)) event.preventDefault();
    };
    child.webContents.on("will-frame-navigate", blockUnsafe);
    child.webContents.on("will-redirect", blockUnsafe);
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    child.show();
  });
  return revoke;
}
