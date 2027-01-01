import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IPC } from "@asterdesk/shared";
import ts from "typescript";
import * as scope from "../electron/main/plugin-view-scope.ts";
import * as gesture from "../electron/shared/plugin-user-gesture.ts";

// Execute both entry points without a live Electron window or global DOM mutations.
function load(file, modules, globals = {}) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", ...Object.keys(globals), code)(
    id => modules[id] ?? {}, exports, ...Object.values(globals),
  );
  return exports;
}

test("panel invoke and legacy send preserve explicit reveal null without changing other defaults", async () => {
  const exposed = {};
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld(name, api) { exposed[name] = api; } },
    ipcRenderer: {
      async invoke(...args) { calls.push(["invoke", ...args]); },
      sendSync(...args) { calls.push(["sendSync", ...args]); },
    },
  };
  load("../electron/preload/plugin-panel.ts", { electron, "../shared/plugin-user-gesture": gesture }, {
    window: { addEventListener() {} }, document: { readyState: "loading" },
  });
  for (const [method, transport, channel] of [
    ["invoke", "invoke", "pi-plugin-panel-invoke"],
    ["send", "sendSync", "pi-plugin-panel-bridge"],
  ]) {
    const bridge = exposed.pluginBridge;
    await bridge[method]("ui.revealView", null);
    await bridge[method]("ui.revealView");
    await bridge[method]("ui.revealView", { location: "item:7" });
    await bridge[method]("ui.openSettings", null);
    assert.deepEqual(calls.splice(0), [
      [transport, channel, "ui.revealView", null, { userGesture: false }],
      [transport, channel, "ui.revealView", {}, { userGesture: false }],
      [transport, channel, "ui.revealView", { location: "item:7" }, { userGesture: false }],
      [transport, channel, "ui.openSettings", {}, { userGesture: false }],
    ]);
  }
});

const { registerPluginUiIpc } = load("../electron/main/ipc/plugin-ui-ipc.ts", {
  "node:fs": { existsSync }, "node:path": { join }, "@asterdesk/shared": { IPC },
  "../plugin-view-scope": scope,
  "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser", BROWSER_VIEW_ID: "browser" },
});
const openRequestId = "a012bcde-1234-4a56-8901-123456789abc";
const target = { pluginId: "demo", viewId: "reader", sessionId: "local", tabId: "tab" };

function fixture({ host = null, scope: viewScope } = {}) {
  const handlers = new Map(), opened = [], remembered = [];
  const event = { senderFrame: {} };
  const views = [
    { id: "reader", scope: viewScope, placement: "workPanel", entry: "index.html" },
    { id: "page", placement: "sidebar", entry: "index.html" },
    { id: "browser", placement: "workPanel", entry: "index.html" },
  ];
  const loaded = new Map();
  registerPluginUiIpc({
    registrar: {
      handle() {},
      handleWithEvent(channel, handler) { handlers.set(channel, handler); },
      assertMainWindowSender(sender) { assert.equal(sender, event); },
    },
    plugins: { getLoaded: id => {
      if (!loaded.has(id)) loaded.set(id, {
        path: fileURLToPath(new URL("../", import.meta.url)),
        permissions: new Set(["ui.view"]), manifest: { id, contributes: { views } },
      });
      return loaded.get(id);
    } },
    getHost: () => host, sessionProjects: new Map(), currentWorkspacePath: () => null, pluginActiveInProject: () => true,
    getUpdaterLocale: () => "en", getPluginPanelTheme: () => "light",
    pluginViews: { open(input) { opened.push(input); } },
    browserHost: { setChromeSession() {}, rememberLocation(...args) { remembered.push(args); } },
  });
  const open = payload => handlers.get(IPC.invoke.pluginViewOpen)(event, { ...target, ...payload });
  return { open, opened, remembered };
}

test("superseded project reveal is not acknowledged and can retry the same request", async () => {
  const pending = Promise.withResolvers();
  let first = true;
  const host = { call: async (_method, { id }) => {
    if (id === target.sessionId && first) { first = false; return pending.promise; }
    return { session: { id, projectPath: "D:/demo" } };
  } };
  const { open, opened } = fixture({ host, scope: "project" });
  const cancelled = assert.rejects(open({ location: "item:A", openRequestId }), /CANCELLED:.*superseded/);
  await open({ sessionId: "other", location: "item:B", openRequestId: "b012bcde-1234-4a56-8901-123456789abc" });
  pending.resolve({ session: { id: target.sessionId, projectPath: "D:/demo" } });
  await cancelled;
  assert.equal(opened.length, 1);
  assert.equal(opened[0].location, "item:B");
  await open({ location: "item:A", openRequestId });
  assert.equal(opened.length, 2);
  assert.equal(opened[1].location, "item:A");
  assert.equal(opened[1].openRequestId, openRequestId);
});

test("pluginViewOpen forwards a work panel request ID only with a location", async () => {
  const { open, opened } = fixture();
  await open({ location: " item:7 ", openRequestId });
  await open({ location: "  ", openRequestId });
  assert.equal(opened[0].location, "item:7");
  assert.equal(opened[0].openRequestId, openRequestId);
  assert.ok(!Object.hasOwn(opened[1], "openRequestId"));
});

test("pluginViewOpen discards invalid request IDs without losing the location", async () => {
  const { open, opened } = fixture();
  for (const invalid of [null, 42, [openRequestId], "abcd", "z".repeat(36), "-".repeat(36), "a".repeat(36), openRequestId + "0"]) {
    await open({ location: "item:7", openRequestId: invalid });
    const view = opened.pop();
    assert.equal(view.location, "item:7");
    assert.ok(!Object.hasOwn(view, "openRequestId"));
  }
});

test("pluginViewOpen keeps reveal IDs out of browser chrome, tab history and sidebar pages", async () => {
  const { open, opened, remembered } = fixture();
  const location = "https://example.test/";
  await open({ pluginId: "pi.browser", viewId: "browser", location, openRequestId });
  assert.deepEqual(remembered, [[target.sessionId, location, target.tabId]]);
  assert.ok(!Object.hasOwn(opened[0], "location"));
  assert.ok(!Object.hasOwn(opened[0], "openRequestId"));
  await open({ viewId: "page", openRequestId });
  assert.ok(!Object.hasOwn(opened[1], "openRequestId"));
  await assert.rejects(open({ viewId: "page", location, openRequestId }), /INVALID_ARGUMENT:.*sidebar/);
  assert.equal(opened.length, 2);
});
