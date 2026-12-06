import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const root = new URL("../../../", import.meta.url);
const moduleUrl = new URL("../electron/main/renderer-recovery.ts", import.meta.url);
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function clock() {
  let now = 0, next = 0;
  const tasks = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const id = ++next; tasks.set(id, { fn, due: now + ms }); return id; },
    clearTimeout(id) { tasks.delete(id); },
    tick(ms) {
      const end = now + ms;
      while (true) {
        const entry = [...tasks].sort((a, b) => a[1].due - b[1].due)[0];
        if (!entry || entry[1].due > end) break;
        now = entry[1].due; tasks.delete(entry[0]); entry[1].fn();
      }
      now = end;
    },
    get pending() { return tasks.size; },
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
class WebContents extends EventEmitter {
  destroyed = false; loading = false; reloads = []; failure = null;
  url = "file:///renderer/index.html#/session/existing";
  isDestroyed() { return this.destroyed; }
  isLoading() { return this.loading; }
  reload() { if (this.failure) throw this.failure; this.reloads.push(this.url); this.emit("did-start-loading"); }
  setWindowOpenHandler() {}
  send() {}
  load() { this.emit("did-finish-load"); }
  crash(reason = "crashed") { this.emit("render-process-gone", {}, { reason, exitCode: 1 }); }
}
class Window extends EventEmitter {
  webContents = new WebContents(); destroyed = false;
  constructor() { super(); }
  isDestroyed() { return this.destroyed; }
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
  getNormalBounds() { return this.getBounds(); }
  isMaximized() { return false; }
  isFullScreen() { return false; }
  isMinimized() { return false; }
  setMinimumSize() {}
  setIcon() {}
  hide() { this.hidden = true; }
  async loadFile() { this.webContents.load(); }
  close() {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.emit("close", event);
    if (!event.defaultPrevented) { this.destroyed = true; this.emit("closed"); }
  }
}
function harness() {
  const time = clock(), app = new EventEmitter(), logs = [], prompts = [], replies = [];
  app.getLocale = () => "en"; app.getAppPath = () => fileURLToPath(root);
  app.quit = () => { app.emit("will-quit"); };
  const electron = { app, BrowserWindow: Window, dialog: { showMessageBox(window, options) {
    prompts.push({ window, options }); return replies.shift()?.promise ?? Promise.resolve({ response: 1 });
  } }, nativeTheme: { shouldUseDarkColors: false }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
    screen: { getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) } };
  const cache = new Map();
  electron.screen = Object.assign(new EventEmitter(), electron.screen);
  electron.ipcMain = { handle() {} };
  const lazy = (url) => new Proxy({}, {
    get: (_, key) => load(url)[key],
    ownKeys: () => Reflect.ownKeys(load(url)),
    getOwnPropertyDescriptor: (_, key) => ({ enumerable: true, configurable: true, value: load(url)[key] }),
  });
  function load(url) {
    const path = fileURLToPath(url);
    if (cache.has(path)) return cache.get(path);
    const exports = {}; cache.set(path, exports);
    const nativeRequire = createRequire(url);
    vm.runInNewContext(ts.transpileModule(readFileSync(url, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText, { exports, __dirname: fileURLToPath(new URL(".", url)),
      process: { platform: "win32", env: {} }, console,
      setTimeout: time.setTimeout, clearTimeout: time.clearTimeout,
      setInterval() { throw new Error("Unexpected interval"); }, clearInterval() {},
      Date: class extends Date { static now() { return time.now(); } },
      require(id) {
        if (id === "electron") return electron;
        if (id === "@asterdesk/i18n") return lazy(new URL("packages/i18n/src/index.ts", root));
        if (id === "@asterdesk/shared") return lazy(new URL("packages/shared/src/index.ts", root));
        if (id === "@asterdesk/shared/protocol") return lazy(new URL("packages/shared/src/protocol.ts", root));
        if (id === "node:fs/promises") return { ...nativeRequire(id), readFile: async () => { throw new Error("No saved fixture bounds"); } };
        if (id === "node:fs") return { ...nativeRequire(id), mkdirSync() {}, writeFileSync() {} };
        if (id.startsWith(".")) {
          const target = new URL(id.endsWith(".ts") ? id : id.endsWith(".js") ? id.replace(/\.js$/, ".ts") : `${id}.ts`, url);
          return lazy(target);
        }
        return nativeRequire(id);
      },
    }, { filename: path });
    return exports;
  }
  const logger = { app: (...args) => logs.push(args) };
  function install(window = new Window(), locale = "en") {
    const state = { current: window, quitting: false, allowed: false };
    const recovery = load(moduleUrl).installRendererRecovery({ window, logger, getLocale: () => locale,
      isCurrent: () => state.current === window, isQuitting: () => state.quitting,
      isCloseAllowed: () => state.allowed });
    return { window, state, recovery };
  }
  return { time, app, logs, prompts, replies, load, install, logger };
}

test("UP-10 recovery seam exists (baseline repro)", () => assert.ok(existsSync(moduleUrl)));
test("unexpected crash reloads the existing URL after 2s; healthy running resets the budget", () => {
  const h = harness(), { window } = h.install();
  window.webContents.load(); window.webContents.crash();
  h.time.tick(1999); assert.equal(window.webContents.reloads.length, 0);
  h.time.tick(1); assert.deepEqual(window.webContents.reloads, [window.webContents.url]);
  for (let i = 0; i < 3; i++) { window.webContents.crash(); h.time.tick(2000); }
  window.webContents.load(); h.time.tick(60_000); window.webContents.crash(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 5); assert.equal(h.prompts.length, 0);
});
test("fifth rapid load-then-crash trips once; duplicate crashes cannot re-open dialog", async () => {
  const h = harness(), { window } = h.install();
  for (let i = 0; i < 5; i++) { window.webContents.load(); window.webContents.crash(); h.time.tick(2000); }
  await flush(); window.webContents.crash(); h.time.tick(60_000);
  assert.equal(window.webContents.reloads.length, 4); assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].options.message, "Something went wrong with the interface");
  assert.deepEqual(Array.from(h.prompts[0].options.buttons), ["Retry", "Cancel"]);
});
for (const mode of ["closed", "replaced", "quitting", "allowed", "destroyed"]) {
  test(`${mode} before timer prevents stale reload`, () => {
    const h = harness(), { window, state } = h.install(); window.webContents.crash();
    if (mode === "closed") window.close();
    if (mode === "replaced") state.current = new Window();
    if (mode === "quitting") state.quitting = true;
    if (mode === "allowed") state.allowed = true;
    if (mode === "destroyed") { window.webContents.destroyed = true; window.webContents.emit("destroyed"); }
    h.time.tick(2000); assert.equal(window.webContents.reloads.length, 0); assert.equal(h.time.pending, 0);
  });
  test(`${mode} before dialog resolution prevents manual retry`, async () => {
    const h = harness(), reply = deferred(); h.replies.push(reply);
    const { window, state } = h.install();
    for (let i = 0; i < 5; i++) { window.webContents.crash(); h.time.tick(2000); }
    if (mode === "closed") window.close();
    if (mode === "replaced") state.current = new Window();
    if (mode === "quitting") state.quitting = true;
    if (mode === "allowed") state.allowed = true;
    if (mode === "destroyed") { window.webContents.destroyed = true; window.webContents.emit("destroyed"); }
    reply.resolve({ response: 0 }); await flush(); h.time.tick(2000);
    assert.equal(window.webContents.reloads.length, 4);
  });
}
test("manual retry is one explicit attempt, not a fresh automatic budget", async () => {
  const h = harness(), reply = deferred(); h.replies.push(reply); const { window } = h.install();
  for (let i = 0; i < 5; i++) { window.webContents.crash(); h.time.tick(2000); }
  reply.resolve({ response: 0 }); await flush(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 5);
  window.webContents.load(); window.webContents.crash(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 5); assert.equal(h.prompts.length, 1);
});
test("normal exits and intentional teardown are ignored; independent windows do not share counters", () => {
  const h = harness(), a = h.install(), b = h.install();
  a.window.webContents.crash("clean-exit"); h.time.tick(2000);
  assert.equal(a.window.webContents.reloads.length, 0);
  for (let i = 0; i < 5; i++) { a.window.webContents.crash(); h.time.tick(2000); }
  b.window.webContents.crash("oom"); h.time.tick(2000);
  assert.equal(a.window.webContents.reloads.length, 4); assert.equal(b.window.webContents.reloads.length, 1);
});
test("reload failures and rejected prompts are observable and stop retrying", async () => {
  const h = harness(), reply = deferred(); h.replies.push(reply); const { window } = h.install();
  window.webContents.failure = new Error("reload failed"); window.webContents.crash(); h.time.tick(2000);
  reply.reject(new Error("dialog unavailable")); await flush(); h.time.tick(60_000);
  assert.equal(h.prompts.length, 1); assert.equal(h.logs.filter((row) => row[1] === "error").length, 2);
  assert.equal(h.time.pending, 0);
});
test("cleanup removes owned timers and listeners, and loading invalidates pending dialog", async () => {
  const h = harness(), a = h.install(); a.window.webContents.crash(); a.recovery.dispose();
  assert.equal(h.time.pending, 0); assert.equal(a.window.webContents.listenerCount("render-process-gone"), 0);
  assert.equal(h.app.listenerCount("will-quit"), 0);
  const reply = deferred(); h.replies.push(reply); const { window } = h.install();
  for (let i = 0; i < 5; i++) { window.webContents.crash(); h.time.tick(2000); }
  window.webContents.emit("did-start-loading"); window.webContents.load();
  reply.resolve({ response: 0 }); await flush(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 4);
});
test("createWindow lifecycle retains tray recovery and menu reset, but accepted close cancels recovery", async () => {
  const h = harness(); const state = { quitting: false, closeBehavior: "tray", tray: {}, mainWindow: null };
  const allowed = new WeakSet(); let resets = 0;
  await h.load(new URL("../electron/main/bootstrap/window.ts", import.meta.url)).createWindow({
    state, getLocale: () => "en", dataDir: "fixture-unused", windowMinWidth: 640, windowMinHeight: 480,
    windowBoundsSettleMs: 300, workPanelNativeResizeSettleMs: 300, windowsAllowedToClose: allowed,
    resetMenuRendererReady() { resets++; }, logger: h.logger, createTray() {},
    classifyDisplayTransition: () => "same-display",
    observedWorkPanelBaseBounds: (bounds) => bounds,
    askCloseBehavior: async () => null,
    browserPane: { setWindow() {} }, pluginViews: { setWindow() {} }, plugins: {},
  });
  const window = state.mainWindow;
  state.closeBehavior = "ask";
  window.close(); await flush(); assert.equal(window.destroyed, false);
  state.closeBehavior = "tray";
  window.close(); assert.equal(window.hidden, true); assert.equal(window.destroyed, false);
  window.webContents.crash(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 1); assert.ok(resets >= 3);
  window.webContents.crash(); allowed.add(window); window.close(); h.time.tick(2000);
  assert.equal(window.webContents.reloads.length, 1); assert.equal(h.time.pending, 0);
});

test("unresponsive or still-loading runs cannot replenish the crash budget", () => {
  for (const mode of ["unresponsive", "loading"]) {
    const h = harness(), { window } = h.install();
    for (let i = 0; i < 4; i++) { window.webContents.crash(); h.time.tick(2000); }
    window.webContents.load();
    if (mode === "unresponsive") window.webContents.emit("unresponsive");
    else window.webContents.loading = true;
    h.time.tick(60_000); window.webContents.crash(); h.time.tick(2000);
    assert.equal(window.webContents.reloads.length, 4);
    assert.equal(h.prompts.length, 1);
  }
});
test("quit disposes timers immediately; manual retry timer rechecks lifecycle", async () => {
  const h = harness(), a = h.install(); a.window.webContents.crash(); h.app.emit("will-quit");
  assert.equal(h.time.pending, 0); assert.equal(a.window.webContents.listenerCount("render-process-gone"), 0);
  const reply = deferred(); h.replies.push(reply); const b = h.install();
  for (let i = 0; i < 5; i++) { b.window.webContents.crash(); h.time.tick(2000); }
  reply.resolve({ response: 0 }); await flush(); b.state.quitting = true; h.time.tick(2000);
  assert.equal(b.window.webContents.reloads.length, 4);
});
test("intentional teardown is ignored even if the renderer crashes before closed", () => {
  for (const mode of ["quitting", "allowed"]) {
    const h = harness(), { window, state } = h.install(); state[mode] = true;
    window.webContents.crash("killed"); h.time.tick(2000);
    assert.equal(window.webContents.reloads.length, 0); assert.equal(h.prompts.length, 0);
  }
});
test("native recovery dialog uses actual catalog strings for every shipped locale and locale fallback", async () => {
  const h = harness();
  const { catalogs, resolveLocale, supportedLocales } = h.load(new URL("packages/i18n/src/index.ts", root));
  for (const locale of [...supportedLocales.map(({ id }) => id), "zh-HK", "unsupported"]) {
    const { window } = h.install(undefined, locale);
    for (let i = 0; i < 5; i++) { window.webContents.crash(); h.time.tick(2000); }
    await flush();
    const labels = catalogs[resolveLocale(locale)], { options } = h.prompts.at(-1);
    assert.equal(options.title, labels.app.shellName);
    assert.equal(options.message, labels.app.uiCrashed);
    assert.deepEqual(Array.from(options.buttons), [labels.common.retry, labels.common.cancel]);
    if (locale !== "en" && locale !== "unsupported") {
      assert.notEqual(options.message, catalogs.en.app.uiCrashed);
    }
    window.close();
  }
});
test("all unexpected Electron exit reasons recover; clean exit cancels a pending recovery", () => {
  const h = harness();
  for (const reason of ["abnormal-exit", "killed", "crashed", "oom", "launch-failed", "integrity-failure", "memory-eviction"]) {
    const { window } = h.install(); window.webContents.crash(reason); h.time.tick(2000);
    assert.equal(window.webContents.reloads.length, 1, reason); window.close();
  }
  const { window } = h.install(); window.webContents.crash(); window.webContents.crash("clean-exit");
  h.time.tick(2000); assert.equal(window.webContents.reloads.length, 0);
  assert.equal(h.prompts.length, 0);
});