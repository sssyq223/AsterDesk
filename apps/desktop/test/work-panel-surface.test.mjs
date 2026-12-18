import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import ts from "typescript";

const nativeRequire = createRequire(import.meta.url);
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const guestContract = await import("../electron/shared/work-panel-guests.ts");
const code = ts.transpileModule(readFileSync("electron/main/work-panel-surface.ts", "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
function fixture(backend = "webview") {
  const handlers = new Map(), sessions = new Map(), timers = new Set();
  const session = { fromPartition: key => {
    if (!sessions.has(key)) sessions.set(key, {});
    return sessions.get(key);
  } };
  function contents(partition = "", url = "about:blank") {
    const wc = new EventEmitter(); let closed = false;
    Object.assign(wc, { mainFrame: {}, session: session.fromPartition(partition),
      getURL: () => url, isDestroyed: () => closed, send() {},
      close() { if (!closed) { closed = true; wc.emit("destroyed"); } },
    });
    return wc;
  }
  function window() {
    const win = new EventEmitter(); const children = [];
    Object.assign(win, { webContents: contents(), isDestroyed: () => false,
      contentView: { children, addChildView: v => children.push(v),
        removeChildView: v => { const i = children.indexOf(v); if (i >= 0) children.splice(i, 1); } },
    }); return win;
  }
  const electron = { session, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    WebContentsView: class { constructor({webPreferences}) { this.webContents = contents(webPreferences.partition); this.background = null; } setBounds() {} setBackgroundColor(color) { this.background = color; } },
  };
  const mod = { exports: {} };
  const context = vm.createContext({ module: mod, exports: mod.exports, queueMicrotask,
    process: { env: { ASTERDESK_WORK_PANEL_BACKEND: backend } },
    setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn),
    require: name => name === "../shared/work-panel-guests" ? guestContract : name === "electron" ? electron : name === "@asterdesk/shared/protocol" ? { IPC: { invoke: { workPanelGuestsGet: "get" }, event: { workPanelGuestsChanged: "changed" } } } : name === "@asterdesk/shared" ? { builtinWindowBackground: scheme => scheme === "dark" ? "#1f1f1f" : "#ffffff" } : name === "./main-state" ? { state: { pluginPanelTheme: "light" } } : nativeRequire(name),
  });
  new vm.Script(code).runInContext(context);
  const registry = mod.exports.workPanelSurfaces, win = window(); registry.setWindow(win);
  const create = () => registry.create({ partition: "persist:fixture", preload: "/trusted/preload.js", additionalArguments: ["--trusted"] }, "plugin");
  const params = surface => ({ src: "about:blank#asterdesk-guest-" + surface.id, partition: surface.preferences.partition });
  return { registry, win, window, contents, handlers, timers, create, params };
}

test("presentation ownership is published without replacing a live surface", () => {
  const f = fixture(), s = f.create();
  const owner = { sessionId: "A", tabId: "tab-A" };
  const revision = f.registry.snapshot().revision;
  s.owner = owner;
  owner.sessionId = "changed";
  const snapshot = f.registry.snapshot();
  assert.equal(snapshot.guests[0].id, s.id);
  assert.equal(snapshot.guests[0].owner.sessionId, "A");
  assert.equal(snapshot.guests[0].owner.tabId, "tab-A");
  assert.ok(snapshot.revision > revision);
  s.owner = { sessionId: "A", tabId: "tab-A" };
  assert.equal(f.registry.snapshot().revision, snapshot.revision);
  s.owner = undefined;
  assert.equal(f.registry.snapshot().guests[0].owner, undefined);
  s.destroy();
});

test("only the owning window may attach an issued identity with its exact partition", () => {
  const f = fixture(), s = f.create(), p = f.params(s);
  assert.equal(f.registry.authorize(f.window().webContents, {}, p), false);
  assert.equal(f.registry.authorize(f.win.webContents, {}, {...p, partition: "persist:other"}), false);
  assert.equal(f.registry.authorize(f.win.webContents, {}, {...p, src: "https://example.com"}), false);
  assert.equal(f.registry.authorize(f.win.webContents, {}, {...p, src: p.src + "stale"}), false);
  assert.equal(s.attaching, false);
  s.destroy();
});

test("renderer preferences are replaced, never merged, and attach capability is single use", () => {
  const f = fixture(), s = f.create(), p = f.params(s);
  const prefs = { preload: "/evil.js", nodeIntegration: true, sandbox: false, webSecurity: false,
    webviewTag: true, allowRunningInsecureContent: true, session: {}, experimentalFeatures: true, additionalArguments: ["--evil"] };
  assert.equal(f.registry.authorize(f.win.webContents, prefs, p), true);
  for (const name of ["nodeIntegration", "nodeIntegrationInWorker", "nodeIntegrationInSubFrames", "webviewTag", "allowRunningInsecureContent", "navigateOnDragDrop"]) assert.equal(prefs[name], false);
  for (const name of ["sandbox", "contextIsolation", "webSecurity"]) assert.equal(prefs[name], true);
  assert.equal(prefs.preload, "/trusted/preload.js");
  assert.equal(prefs.partition, "persist:fixture");
  assert.equal(prefs.session, undefined); assert.equal(prefs.experimentalFeatures, undefined);
  assert.deepEqual([...prefs.additionalArguments], ["--trusted", "--asterdesk-work-panel-guest=" + s.id]);
  assert.equal(f.registry.authorize(f.win.webContents, {}, p), false);
  s.destroy();
});

test("ready binds only the authorized inert document and exact Electron session", async () => {
  const f = fixture(), s = f.create(), p = f.params(s);
  f.registry.authorize(f.win.webContents, {}, p);
  const bad = f.contents("persist:other", p.src);
  f.win.webContents.emit("did-attach-webview", {}, bad); bad.emit("did-finish-load");
  assert.equal(bad.isDestroyed(), true); assert.equal(s.webContents, null);
  const good = f.contents(p.partition, p.src);
  f.win.webContents.emit("did-attach-webview", {}, good); good.emit("dom-ready");
  assert.equal(s.webContents, null, "the bootstrap load must finish before a target can navigate");
  good.emit("did-finish-load");
  assert.equal(await s.ready, good); assert.equal(f.timers.size, 0);
  s.destroy(); assert.equal(good.isDestroyed(), true);
});

test("pending close and attach timeout reject readiness and remove descriptors", async () => {
  const f = fixture(), closed = f.create(), timed = f.create();
  closed.destroy(); await assert.rejects(closed.ready, /closed before attachment/);
  for (const run of [...f.timers]) run();
  await assert.rejects(timed.ready, /attachment timed out/);
  assert.equal(f.registry.snapshot().guests.length, 0);
  assert.equal(f.registry.authorize(f.win.webContents, {}, f.params(closed)), false);
});

test("owner replacement rejects late attaches from the prior window", async () => {
  const f = fixture(), s = f.create(), p = f.params(s);
  f.registry.authorize(f.win.webContents, {}, p); f.registry.setWindow(f.window());
  await assert.rejects(s.ready);
  const guest = f.contents(p.partition, p.src);
  f.win.webContents.emit("did-attach-webview", {}, guest); guest.emit("did-finish-load");
  assert.equal(guest.isDestroyed(), true); assert.equal(f.registry.snapshot().guests.length, 0);
});

test("guest crash and owner renderer loss remove surfaces instead of retaining dead pages", async () => {
  const f = fixture(), s = f.create(), guest = f.contents(); s.accept(guest); await s.ready;
  guest.emit("render-process-gone", {}, {reason: "crashed"});
  assert.equal(s.destroyed, true); assert.equal(f.registry.snapshot().guests.length, 0);
  const pending = f.create(); f.win.webContents.emit("render-process-gone");
  await assert.rejects(pending.ready); assert.equal(f.registry.snapshot().guests.length, 0);
});

test("snapshot IPC is restricted to the main frame of the current owner", () => {
  const f = fixture(), get = [...f.handlers.values()][0], sender = f.win.webContents;
  assert.throws(() => get({sender: f.window().webContents, senderFrame: sender.mainFrame}), /restricted/);
  assert.throws(() => get({sender, senderFrame: {}}), /restricted/);
  assert.equal(get({sender, senderFrame: sender.mainFrame}).ok, true);
});

test("explicit native fallback creates no DOM descriptors and denies all webview attaches", async () => {
  const f = fixture("native"), s = f.create();
  assert.equal(await s.ready, s.webContents); assert.equal(f.registry.snapshot().guests.length, 0);
  assert.equal(f.registry.authorize(f.win.webContents, {}, f.params(s)), false);
  s.setVisible(true); assert.equal(f.win.contentView.children.length, 1);
  s.setVisible(false); assert.equal(f.win.contentView.children.length, 0);
  s.destroy(); assert.equal(s.webContents.isDestroyed(), true);
});
