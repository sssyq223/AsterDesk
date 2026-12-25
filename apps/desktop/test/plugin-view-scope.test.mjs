import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const shared = await import("@asterdesk/shared");
const sdk = await import("@asterdesk/plugin-sdk");
const scope = await import("../electron/main/plugin-view-scope.ts");
const location = await import("../electron/main/plugin-view-location.ts");
const guests = await import("../electron/shared/work-panel-guests.ts");
const { invoke } = shared.IPC;
const here = fileURLToPath(new URL(".", import.meta.url));

// Exercise the real IPC, scope, cache and location code without a running Electron app.
function load(file, modules) {
  const source = readFileSync(new URL(`../electron/main/${file}.ts`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", "__dirname", code)(id => modules[id] ?? {}, exports, here);
  return exports;
}

function fixture() {
  const surfaces = [], events = [], handlers = new Map(), sessions = new Map(), sessionProjects = new Map();
  const workPanelSurfaces = {
    setWindow() {},
    create() {
      const wc = { id: surfaces.length + 1, isDestroyed: () => surface.destroyed, setWindowOpenHandler() {},
        once() {}, async loadURL(url) { surface.url = url; } };
      const surface = { webContents: wc, ready: Promise.resolve(wc), destroyed: false, visible: false,
        setVisible(value) { this.visible = value; }, setBounds() {}, destroy() { this.destroyed = true; } };
      surfaces.push(surface);
      return surface;
    },
  };
  const modules = {
    "@asterdesk/shared": shared, "@asterdesk/plugin-sdk": sdk,
    "node:fs": { existsSync: () => true }, "node:path": { join: resolve, resolve },
    electron: { session: { fromPartition: () => ({}) } },
    "../shared/work-panel-guests": guests, "./work-panel-surface": { workPanelSurfaces },
    "./plugin-panel-host": { pluginSessionPartition: id => id, applyPluginEgressPolicy() {} },
    "./plugin-view-location": location, "./plugin-view-scope": scope, "../plugin-view-scope": scope,
    "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser", BROWSER_VIEW_ID: "browser" },
    "../git-watch": { GitProjectWatcher: class {} }, "../session-link-recovery": { createSessionLinkRecovery() {} },
  };
  const viewHost = load("plugin-view-host", modules);
  const pluginViews = new viewHost.PluginViewHost();
  pluginViews.setWindow({ isDestroyed: () => false });
  pluginViews.onSurface = event => events.push(event);
  modules["../plugin-view-host"] = viewHost;
  const loaded = { path: here, permissions: new Set(["ui.view"]), manifest: {
    id: "demo", name: "Demo", contributes: { views: ["global", "project", "session"].map(id =>
      ({ id, title: id, entry: "page.html", ...(id === "global" ? {} : { scope: id }) })) },
  } };
  const host = { async call(method, input) {
    if (method === "session.get") {
      assert.deepEqual(input, { id: input.id, summaryOnly: true });
      return { session: await sessions.get(input.id) };
    }
    if (method === "session.delete") return { ok: sessions.delete(input.id) };
    if (method === "session.moveProject") {
      const session = { id: input.sessionId, projectPath: input.projectPath };
      sessions.set(session.id, session);
      return { session };
    }
    if (method === "projects.remove") return { removed: true };
    if (method === "workspace.clear") return {};
    assert.fail(method);
  } };
  const main = {}, registrar = {
    handle: (name, fn) => handlers.set(name, fn),
    handleWithEvent: (name, fn) => handlers.set(name, (payload, event = main) => fn(event, payload)),
    assertMainWindowSender(event) { if (event !== main) throw new Error("wrong sender"); },
  };
  const deps = {
    registrar, pluginViews, getHost: () => host, getSidecar: () => null, sessionProjects,
    plugins: { listLoaded: () => [loaded], getLoaded: () => loaded },
    getUpdaterLocale: () => "en", getPluginPanelTheme: () => "light", pluginActiveInProject: (_, path) => path !== "denied",
    currentWorkspacePath: () => deps.workspace, setCurrentWorkspacePath: path => { deps.workspace = path; }, workspace: null,
    persistenceOutbox: { async assertRecoveryReady() {}, async dropSession() {} }, logger: { app() {} },
    activeTurns: new Map(), acquireSessionOperation: async () => () => {}, sessionCapabilityContext: async () => ({}),
    enrichSession: s => s,
  };
  const release = load("ipc/plugin-ui-ipc", modules).registerPluginUiIpc(deps);
  load("ipc/session-ipc", modules).registerSessionIpc({ ...deps, releasePluginSession: sessionId => release({ sessionId }) });
  load("ipc/workspace-ipc", modules).registerWorkspaceIpc({ ...deps, releasePluginProject: projectPath => release({ projectPath }) });
  const call = (name, ...args) => handlers.get(invoke[name])(...args);
  const request = (viewId, sessionId) => ({ pluginId: "demo", viewId, sessionId, tabId: "tab", projectPath: "forged" });
  const open = (view, id) => call("pluginViewOpen", request(view, id));
  const show = (view, id, visible = true) => call("pluginViewSetVisible", { ...request(view, id), visible });
  const close = (view, id) => call("pluginViewClose", request(view, id));
  return { call, open, show, close, deps, loaded, sessions, surfaces, events, pluginViews };
}

const p = resolve(here, "one"), q = resolve(here, "two");
test("the catalog stays stable; global is one page and scoped pages use host summaries, not renderer paths", async () => {
  const f = fixture();
  const catalog = await f.call("pluginViews");
  assert.deepEqual(catalog.map(v => [v.ref, v.scope]), [["demo/global", "global"], ["demo/project", "project"], ["demo/session", "session"]]);
  f.sessions.set("a", { id: "a", projectPath: p });
  f.sessions.set("b", { id: "b", projectPath: p + "/" });
  f.sessions.set("c", { id: "c", projectPath: q });
  for (const id of ["a", "b"]) await f.open("global", id);
  assert.equal(f.surfaces.length, 1);
  for (const id of ["a", "b", "c"]) await f.open("project", id);
  assert.equal(f.surfaces.length, 3);
  await f.show("project", "a");
  await f.show("project", "b");
  await f.show("project", "a", false);
  assert.ok(f.surfaces[1].visible);
  await f.show("project", "c");
  await f.show("project", "b", false);
  await f.close("project", "b");
  assert.ok(f.surfaces[1].destroyed);
  assert.ok(f.surfaces[2].visible);
  assert.equal(f.events.at(-1).viewId, "project");
  assert.equal(new URL(f.surfaces[2].url).search, "");
  await f.open("session", "a");
  await f.open("session", "b");
  await f.show("session", "a");
  await f.show("session", "b");
  await f.show("session", "a", false);
  await f.close("session", "a");
  assert.ok(f.pluginViews.has("demo", "session", "session:b"));
  assert.ok(!f.pluginViews.has("demo", "session", "session:a"));
  assert.ok(f.pluginViews.isVisibleViewSender(5, "demo", "session", "session:b"));
  assert.ok(!f.pluginViews.isVisibleViewSender(5, "demo", "session", "session:a"));
  assert.equal(new URL(f.surfaces[4].url).search, "");
});

test("scoped opens fail closed, including missing, foreign and inactive sessions", async () => {
  const f = fixture();
  await assert.rejects(f.open("project"), /open project/);
  f.deps.workspace = p;
  await f.open("project");
  await assert.rejects(f.open("session"), /local conversation/);
  f.sessions.set("a", { id: "a", projectPath: null });
  f.sessions.set("b", { id: "b", source: "remote", projectPath: p });
  f.sessions.set("c", { id: "other", projectPath: p });
  f.sessions.set("d", { id: "d", projectPath: "denied" });
  for (const id of ["missing", "remote:r", "native-pi:n", "b", "c"]) await assert.rejects(f.open("session", id), /local conversation/);
  await assert.rejects(f.open("project", "a"), /open project/);
  await assert.rejects(f.open("project", "d"), /not active/);
  await f.open("session", "a");
  f.loaded.permissions.clear();
  await assert.rejects(f.open("session", "a"), /ui.view/);
  await assert.rejects(f.show("session", "a"), /ui.view/);
  for (const name of ["pluginViewOpen", "pluginViewSetVisible", "pluginViewSetBounds", "pluginViewClose"]) {
    await assert.rejects(f.call(name, {}, {}), /wrong sender/);
  }
  assert.equal(f.surfaces.length, 2);
});

test("session move/delete and project removal discard only their pages, including pending reads", async () => {
  const f = fixture();
  f.sessions.set("a", { id: "a", projectPath: p });
  await f.open("global");
  await f.open("project", "a");
  await f.open("session", "a");
  await f.call("sessionMoveProject", { sessionId: "a", projectPath: q });
  assert.deepEqual(f.surfaces.map(s => s.destroyed), [false, false, true]);
  await f.open("session", "a");
  await f.call("sessionDelete", "a");
  assert.ok(f.surfaces[3].destroyed);
  f.sessions.set("b", { id: "b", projectPath: p });
  await f.open("session", "b");
  const gate = Promise.withResolvers();
  f.sessions.set("c", gate.promise);
  const opening = f.open("session", "c");
  await f.call("projectRemove", { path: p });
  gate.resolve({ id: "c", projectPath: p });
  await opening;
  assert.deepEqual(f.surfaces.map(s => s.destroyed), [false, true, true, true, true]);
});

test("a slow show cannot reclaim the surface; four live pages share one LRU", async () => {
  const f = fixture();
  for (const id of ["a", "b", "c", "d", "e"]) f.sessions.set(id, { id, projectPath: p });
  await f.open("session", "a");
  await f.open("session", "b");
  const gate = Promise.withResolvers();
  f.sessions.set("b", gate.promise);
  const late = f.show("session", "b");
  await f.show("session", "a");
  gate.resolve({ id: "b", projectPath: p });
  await late;
  assert.ok(f.surfaces[0].visible);
  for (const id of ["c", "d", "e"]) await f.open("session", id);
  assert.deepEqual(f.surfaces.map(s => s.destroyed), [false, true, false, false, false]);
});

test("a previous chat closing its tab cannot destroy a shared page now shown elsewhere", async () => {
  const f = fixture();
  for (const id of ["a", "b"]) f.sessions.set(id, { id, projectPath: p });
  await f.open("project", "a");
  await f.show("project", "a");
  await f.show("project", "b");
  await f.close("project", "a");
  assert.ok(f.surfaces[0].visible && !f.surfaces[0].destroyed);
  await f.close("project", "b");
  assert.ok(f.surfaces[0].destroyed);
});

test("a late open cannot change the new location of the same project tab", async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  f.sessions.set("a", gate.promise);
  f.sessions.set("b", { id: "b", projectPath: p });
  const openAt = (sessionId, location) => f.call("pluginViewOpen", {
    pluginId: "demo", viewId: "project", tabId: "tab", sessionId, location,
  });
  const late = openAt("a", "old.txt");
  await openAt("b", "new.txt");
  gate.resolve({ id: "a", projectPath: p });
  await late;
  assert.equal(new URL(f.surfaces[0].url).searchParams.get("piViewOpen"), "new.txt");
});
