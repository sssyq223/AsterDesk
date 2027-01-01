import { EventEmitter } from "node:events";
export const windows = [];
export const controls = { load: undefined, execute: undefined, capture: undefined };
export const app = { getLocale: () => "en" };
export const net = {};
export const session = {};
export class BrowserWindow extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.destroyed = false; this.shown = false;
    const contents = new EventEmitter();
    contents.session = {
      setPermissionRequestHandler: handler => this.permissionRequest = handler,
      setPermissionCheckHandler: handler => this.permissionCheck = handler,
      webRequest: { onBeforeRequest: handler => this.request = handler },
    };
    contents.setWindowOpenHandler = handler => this.popup = handler;
    contents.executeJavaScript = async code => {
      this.code = code;
      this.input = JSON.parse(code.slice(code.lastIndexOf('})(') + 3, -1));
      return controls.execute ? controls.execute(this) : { ok: true, scene: this.input.scene, components: [] };
    };
    contents.capturePage = async () => controls.capture ? controls.capture(this) : { isEmpty: () => false, toDataURL: () => "data:image/png;base64,fixture" };
    this.webContents = contents; windows.push(this);
  }
  loadURL(url) { this.url = url; return controls.load ? controls.load(this) : Promise.resolve(); }
  isDestroyed() { return this.destroyed; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("closed"); } }
  show() { this.shown = true; }
  setContentSize(width, height) { this.size = [width, height]; }
}
export function navigate(window, url) {
  let prevented = false;
  window.webContents.emit("will-navigate", { url, preventDefault: () => prevented = true }, url);
  return prevented;
}
export function reset() {
  for (const window of windows.splice(0)) window.destroy();
  controls.load = controls.execute = controls.capture = undefined;
}
