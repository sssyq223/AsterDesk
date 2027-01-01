import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const electronURL = new URL("./helpers/plugin-view-electron.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { shortCircuit: true, url: electronURL } : next(specifier, context);
  },
  load(url, context, next) {
    const result = next(url, context);
    return url.endsWith(".ts") ? { ...result, format: "module", source: stripTypeScriptTypes(typeof result.source === "string" ? result.source : Buffer.from(result.source).toString(), { mode: "transform" }) } : result;
  },
});
globalThis.__dirname = fileURLToPath(new URL("../electron/main", import.meta.url));
const { BrowserWindow, WebContentsView, Contents, handlers } = await import(electronURL);
const { PluginViewHost } = await import("../electron/main/plugin-view-host.ts");
const { PluginPanelHost } = await import("../electron/main/plugin-panel-host.ts");
const { createPluginViewBridge } = await import("../electron/main/plugin-view-bridge.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const { workPanelSurfaces } = await import("../electron/main/work-panel-surface.ts");
const pluginId = "acme.editor";
const owner = { sessionId: "local", tabId: "tab" };
const region = { x: 1, y: 2, width: 30, height: 20 };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

async function fixture(t) {
  const pluginViews = new PluginViewHost();
  const main = new BrowserWindow();
  pluginViews.setWindow(main);
  pluginViews.setBounds({ x: 10, y: 20, width: 700, height: 500 });
  const loaded = { path: join(process.env.PI_SCRATCH_DIR, "plugin-view-fixture"), runtimeId: "runtime", permissions: new Set(["ui.view", "ui.panel"]), manifest: { contributes: { views: [] } } };
  const state = { loaded, active: true, host: { async call(_method, { id }) { return { session: { id, projectPath: "/project", source: "desktop" } }; } } };
  const visibleSession = createVisibleSession(() => state.host, () => state.active);
  visibleSession.set({ sessionId: "local" });
  const layouts = [];
  const panels = new PluginPanelHost(() => { throw new Error("view API escaped to plugin handler"); });
  panels.addSenderResolver(id => pluginViews.pluginIdForSender(id));
  t.after(() => panels.closeAll());
  panels.setViewBridge(createPluginViewBridge({ plugins: { getLoaded: id => id === pluginId ? state.loaded : null }, pluginViews, pluginPanels: panels,
    visibleSession, getHost: () => state.host, currentWorkspacePath: () => "/project", pluginActiveInProject: () => state.active,
    layout: value => layouts.push(value) }));
  async function open(viewId = "editor", layout = "focus", extra = {}) {
    const contribution = { id: viewId, entry: `${viewId}.html`, scope: "global", ...(layout ? { layout } : {}) };
    loaded.manifest.contributes.views.push(contribution);
    pluginViews.open({ pluginId, viewId, runtimeId: "runtime", htmlPath: join(loaded.path, contribution.entry), layout,
      context: { scope: "global" }, locale: "en", theme: "dark", ...extra });
    await Promise.resolve(); await Promise.resolve();
    const native = WebContentsView.all.at(-1);
    pluginViews.setVisible(pluginId, viewId, true, owner, extra.instance);
    return native;
  }
  const invoke = (wc, channel, input, metadata) => handlers.get("pi-plugin-panel-invoke")({ sender: wc, senderFrame: wc.mainFrame }, channel, input, metadata);
  t.after(() => { pluginViews.dispose(); workPanelSurfaces.setWindow(null); main.destroy(); });
  return { pluginViews, panels, main, loaded, state, visibleSession, layouts, open, invoke };
}

test("real async IPC detaches/redocks the same document and partition, preserving unsaved state", async t => {
  const f = await fixture(t); const view = await f.open(); const wc = view.webContents;
  wc.unsaved = "draft"; const partition = wc.session; const loads = [...wc.loads];
  await f.invoke(wc, "view.setLayout", { mode: "edit", width: 520 });
  assert.deepEqual(f.layouts, [{ ref: `${pluginId}/editor`, sessionId: "local", mode: "edit", width: 520 }]);
  await f.invoke(wc, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const detached = BrowserWindow.all.at(-1);
  assert.deepEqual(detached.contentView.children, [view]); assert.ok(!f.main.contentView.children.includes(view));
  assert.equal(f.pluginViews.visibleViewForSender(wc.id, true).placement, "detached");
  await f.invoke(wc, "view.setPlacement", { placement: "docked" }, { userGesture: true });
  assert.equal(detached.destroyed, true); assert.ok(f.main.contentView.children.includes(view));
  assert.equal(wc.unsaved, "draft"); assert.equal(wc.session, partition); assert.deepEqual(wc.loads, loads); assert.equal(wc.destroyed, false);
  assert.deepEqual(wc.events.filter(([name]) => name.endsWith("view:placement")).map(([, data]) => data.placement), ["detached", "docked"]);
});

test("failed detached container restores the same docked document and releases its window", async t => {
  const f = await fixture(t); const view = await f.open(); const wc = view.webContents;
  wc.unsaved = "draft"; const loads = [...wc.loads];
  const show = BrowserWindow.prototype.show;
  BrowserWindow.prototype.show = () => { throw new Error("container show failed"); };
  try {
    await assert.rejects(f.invoke(wc, "view.setPlacement", { placement: "detached" }, { userGesture: true }), /container show failed/);
  } finally { BrowserWindow.prototype.show = show; }
  assert.equal(BrowserWindow.all.at(-1).destroyed, true);
  assert.ok(f.main.contentView.children.includes(view));
  assert.equal(f.pluginViews.visibleViewForSender(wc.id).placement, "docked");
  assert.equal(wc.unsaved, "draft"); assert.deepEqual(wc.loads, loads); assert.equal(wc.destroyed, false);
});

test("one detached view per plugin; closing it never steals a newer dock; context/unload/crash clean up", async t => {
  const f = await fixture(t); const first = await f.open();
  await f.invoke(first.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const detached = BrowserWindow.all.at(-1);
  const second = await f.open("other");
  await assert.rejects(f.invoke(second.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true }), /already has/);
  detached.close();
  assert.ok(f.main.contentView.children.includes(second)); assert.ok(!f.main.contentView.children.includes(first));
  assert.equal(first.webContents.destroyed, false); assert.equal(detached.destroyed, true);
  f.pluginViews.setVisible(pluginId, "editor", true, owner);
  await f.invoke(first.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const again = BrowserWindow.all.at(-1);
  f.pluginViews.closeContext({ sessionId: "local" });
  assert.equal(first.webContents.destroyed, true); assert.equal(again.destroyed, true);
  const crashed = await f.open("crashed");
  await f.invoke(crashed.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const crashWindow = BrowserWindow.all.at(-1); crashed.webContents.close();
  assert.equal(crashWindow.destroyed, true);
  const unloaded = await f.open("unloaded");
  await f.invoke(unloaded.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const unloadWindow = BrowserWindow.all.at(-1); f.pluginViews.closePlugin(pluginId);
  assert.equal(unloaded.webContents.destroyed, true); assert.equal(unloadWindow.destroyed, true);
});

test("selecting a detached tab hides an older dock surface without moving either document", async t => {
  const f = await fixture(t); const first = await f.open();
  await f.invoke(first.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  const detached = BrowserWindow.all.at(-1); const second = await f.open("second");
  assert.ok(f.main.contentView.children.includes(second));
  f.pluginViews.setVisible(pluginId, "editor", true, owner);
  assert.ok(!f.main.contentView.children.includes(second));
  assert.ok(detached.contentView.children.includes(first));
  detached.close();
  assert.ok(f.main.contentView.children.includes(first));
  assert.ok(!f.main.contentView.children.includes(second));
});

test("detached documents stay outside the ordinary four-entry LRU", async t => {
  const f = await fixture(t); const first = await f.open();
  await f.invoke(first.webContents, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  for (let index = 0; index < 8; index++) await f.open(`view${index}`);
  assert.equal(first.webContents.destroyed, false);
  assert.equal(f.pluginViews.visibleViewForSender(first.webContents.id, true).placement, "detached");
  assert.equal(f.pluginViews.has(pluginId, "view0"), false);
});

test("ordinary contributions retain webview backend; only explicit focus opts into native", async t => {
  const f = await fixture(t); const count = WebContentsView.all.length;
  await f.open("ordinary", undefined);
  // Passing undefined uses the fixture default; open an ordinary page explicitly.
  f.pluginViews.open({ pluginId, viewId: "plain", htmlPath: join(f.loaded.path, "plain.html"), locale: "en", theme: "dark" });
  const snapshots = workPanelSurfaces.snapshot().guests;
  assert.equal(snapshots.length, 1); assert.equal(WebContentsView.all.length, count + 1);
  const descriptor = snapshots[0];
  const preferences = {};
  assert.equal(workPanelSurfaces.authorize(f.main.webContents, preferences, { src: descriptor.src, partition: descriptor.partition }), true);
  assert.equal(preferences.sandbox, true); assert.equal(preferences.nodeIntegration, false);
});

test("IPC rejects child frames, legacy sync, missing gestures/grants, stale Host selection and hidden entries", async t => {
  const f = await fixture(t); const view = await f.open(); const wc = view.webContents;
  const handler = handlers.get("pi-plugin-panel-invoke");
  await assert.rejects(handler({ sender: wc, senderFrame: {} }, "view.setLayout", { mode: "focus" }), /main frame/);
  await assert.rejects(f.invoke(wc, "view.setPlacement", { placement: "detached", userGesture: true }), /gesture/);
  f.loaded.permissions.delete("ui.panel");
  await assert.rejects(f.invoke(wc, "view.setPlacement", { placement: "detached" }, { userGesture: true }), /ui.panel/);
  f.loaded.permissions.add("ui.panel");
  const sync = { sender: wc, senderFrame: wc.mainFrame };
  handlers.get("pi-plugin-panel-bridge")(sync, "view.captureRegion", region, { userGesture: true });
  assert.equal(sync.returnValue.error.code, "PERMISSION_DENIED");
  const pending = deferred(); f.state.host.call = () => pending.promise;
  const request = f.invoke(wc, "view.setLayout", { mode: "focus" });
  f.visibleSession.set({ sessionId: "other" }); f.visibleSession.set({ sessionId: "local" });
  pending.resolve({ session: { id: "local", projectPath: "/project" } });
  await assert.rejects(request, /context changed/); assert.deepEqual(f.layouts, []);
  f.pluginViews.setVisible(pluginId, "editor", false, owner);
  await assert.rejects(f.invoke(wc, "view.captureRegion", region), /live view/);
});

test("actual capture helper uses the current surface, including detached viewport; async grant/selection/visibility changes discard pixels", async t => {
  const f = await fixture(t); const view = await f.open(); const wc = view.webContents;
  const result = await f.invoke(wc, "view.captureRegion", region);
  assert.deepEqual(result, { dataUrl: "data:image/png;base64,cG5n", width: 30, height: 20, source: "live" });
  assert.deepEqual(wc.captures, [region]);
  await f.invoke(wc, "view.setPlacement", { placement: "detached" }, { userGesture: true });
  assert.deepEqual(f.pluginViews.captureSurfaceForSender(wc.id), { width: 1100, height: 760 });
  for (const mutation of [() => f.loaded.permissions.clear(), () => f.visibleSession.set({ sessionId: "other" }), () => { f.main.visible = false; }]) {
    f.loaded.permissions = new Set(["ui.view", "ui.panel"]); f.visibleSession.set({ sessionId: "local" }); f.main.visible = true;
    const current = await f.open(`capture${WebContentsView.all.length}`); const guest = current.webContents;
    const wait = deferred(); const started = deferred(); guest.captureWait = wait.promise;
    const original = guest.capturePage.bind(guest); guest.capturePage = rect => { started.resolve(); return original(rect); };
    const pending = f.invoke(guest, "view.captureRegion", region); await started.promise;
    mutation(); wait.resolve(); await assert.rejects(pending, /invalid capture sender|surface not visible/);
  }
});

test("ordinary panels capture through real IPC and helper; widgets, settings, changed entries and hidden windows are rejected", async t => {
  const f = await fixture(t);
  async function panel(shape = "panel", surface) {
    await f.panels.closeAll();
    f.loaded.manifest.ui = { panel: "panel.html", shape };
    await f.panels.open({ pluginId, htmlPath: join(f.loaded.path, "panel.html"), title: "Panel", locale: "en", theme: "dark", width: 800, height: 600, shape, surface });
    return BrowserWindow.all.at(-1);
  }
  let win = await panel();
  assert.equal((await f.invoke(win.webContents, "view.captureRegion", region)).source, "live");
  win.visible = false; await assert.rejects(f.invoke(win.webContents, "view.captureRegion", region), /live view/); win.visible = true;
  f.loaded.manifest.ui.panel = "replaced.html";
  await assert.rejects(f.invoke(win.webContents, "view.captureRegion", region), /live view/);
  win = await panel("widget"); await assert.rejects(f.invoke(win.webContents, "view.captureRegion", region), /live view/);
  win = await panel("panel", "settings"); await assert.rejects(f.invoke(win.webContents, "view.captureRegion", region), /live view/);
  win = await panel();
  const pending = deferred(), started = deferred(); win.webContents.captureWait = pending.promise;
  const original = win.webContents.capturePage.bind(win.webContents);
  win.webContents.capturePage = rect => { started.resolve(); return original(rect); };
  const capture = f.invoke(win.webContents, "view.captureRegion", region); await started.promise;
  f.loaded.permissions.delete("ui.panel"); pending.resolve();
  await assert.rejects(capture, /invalid capture sender/);
});
