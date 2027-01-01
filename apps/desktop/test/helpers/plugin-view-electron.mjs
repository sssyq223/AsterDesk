import { EventEmitter } from "node:events";

export const handlers = new Map();
export const ipcMain = { on: (name, fn) => handlers.set(name, fn), handle: (name, fn) => handlers.set(name, fn) };
const partitions = new Map();
export const session = { fromPartition(partition) {
  if (!partitions.has(partition)) partitions.set(partition, {
    webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    protocol: { isProtocolHandled: async () => true },
  });
  return partitions.get(partition);
} };
let nextId = 0;
export class Contents extends EventEmitter {
  id = ++nextId;
  destroyed = false;
  url = "";
  loads = [];
  events = [];
  zoom = 1;
  captures = [];
  mainFrame = { url: "", detached: false, framesInSubtree: [] };
  navigationHistory = { getEntryAtIndex: () => ({ url: this.loads[0] }) };
  constructor(preferences = {}) { super(); this.session = session.fromPartition(preferences.partition); }
  isDestroyed() { return this.destroyed; }
  isLoadingMainFrame() { return false; }
  getURL() { return this.url; }
  getZoomFactor() { return this.zoom; }
  setWindowOpenHandler(fn) { this.openHandler = fn; }
  async loadURL(url) {
    this.loads.push(url); this.url = url; this.mainFrame.url = url;
    this.emit("did-finish-load");
  }
  send(...args) { this.events.push(args); }
  close() { if (this.destroyed) return; this.destroyed = true; this.emit("destroyed"); }
  async capturePage(rect) {
    this.captures.push(rect);
    if (this.captureWait) await this.captureWait;
    return { isEmpty: () => false, getSize: () => ({ width: rect.width, height: rect.height }), toPNG: () => Buffer.from("png") };
  }
}
export class WebContentsView {
  static all = [];
  constructor({ webPreferences }) {
    this.preferences = webPreferences; this.webContents = new Contents(webPreferences);
    WebContentsView.all.push(this);
  }
  setBackgroundColor() {}
  setBounds(rect) { this.bounds = { ...rect }; }
}
export class BrowserWindow extends EventEmitter {
  static all = [];
  destroyed = false;
  minimized = false;
  contentView = {
    children: [],
    addChildView: child => { this.contentView.children.push(child); },
    removeChildView: child => { this.contentView.children = this.contentView.children.filter(item => item !== child); },
  };
  constructor(options = {}) {
    super(); this.options = options; this.visible = options.show !== false;
    this.webContents = new Contents(options.webPreferences);
    BrowserWindow.all.push(this);
  }
  setMenu() {}
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  isMaximized() { return false; }
  loadURL(url) { return this.webContents.loadURL(url); }
  focus() {}
  showInactive() { this.visible = true; }
  getContentBounds() { return { x: 0, y: 0, width: this.options.width ?? 1200, height: this.options.height ?? 800 }; }
  show() { this.visible = true; }
  close() {
    let prevented = false; this.emit("close", { preventDefault() { prevented = true; } });
    if (!prevented) this.destroy();
  }
  destroy() {
    if (this.destroyed) return;
    for (const child of [...this.contentView.children]) child.webContents.close();
    this.destroyed = true; this.webContents.close(); this.emit("closed");
  }
}
export const Menu = {}, systemPreferences = {}, protocol = {}, shell = { openExternal: async () => {} };
export const app = Object.assign(new EventEmitter(), {
  isPackaged: false, getPath: () => process.env.PI_SCRATCH_DIR, getAppPath: () => process.env.PI_SCRATCH_DIR,
});
export const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
export const Tray = class {};
export const screen = {}, clipboard = {}, dialog = {}, nativeImage = {}, Notification = class {};
export const globalShortcut = {}, powerMonitor = {}, utilityProcess = {}, net = {}, webContents = {}, crashReporter = {};
export const autoUpdater = {}, safeStorage = {}, ipcRenderer = {}, contextBridge = {};
