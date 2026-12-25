import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const uiIpcSource = read("../electron/main/ipc/plugin-ui-ipc.ts");
const pluginIpcSource = read("../electron/main/ipc/plugin-ipc.ts");
const registerSource = read("../electron/main/ipc/register.ts");
const { matchLauncherTrigger } = await import("@asterdesk/shared");
const apiSource = read("../src/lib/api.ts");
const launcherSource = read("../src/components/PluginLauncher.tsx");

function load(source, mocks) {
  const exports = {};
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  new Function("require", "exports", code)((id) => mocks[id] ?? {}, exports);
  return exports;
}

function ipcProxy() {
  return new Proxy({}, { get: (_target, key) => String(key) });
}

test("launcher trigger search stays on the existing launcher path and sends the trigger payload", () => {
  assert.match(launcherSource, /event\.nativeEvent\.isComposing/);
  assert.match(launcherSource, /api\.openPluginPanel\(item\.trigger/);
  assert.match(launcherSource, /pluginId: plugin\.id, \.\.\.item\.trigger/);
  assert.match(apiSource, /openPluginPanel: \(id: string \| \{ pluginId: string; triggerId\?: string; payload\?: string \}\)/);
});

test("plugin catalog only advertises trigger metadata for ready ui.panel plugins", () => {
  assert.match(pluginIpcSource, /loaded\?\.ready && !loaded\.disposing/);
  assert.match(pluginIpcSource, /loaded\.permissions\.has\("ui\.panel"\)/);
  assert.match(pluginIpcSource, /launcherTriggers/);
  assert.match(registerSource, /getPluginLauncherWindow,/);
});

test("plugin panel IPC accepts payloads only from the launcher main frame and rechecks the manifest trigger", async () => {
  const handlers = new Map();
  const frame = { id: 17 };
  const launcher = {
    isDestroyed: () => false,
    webContents: { id: 7, mainFrame: frame },
  };
  const loaded = {
    path: "C:/plugin",
    ready: true,
    disposing: false,
    permissions: new Set(["ui.panel"]),
    manifest: {
      id: "fixture",
      name: "Fixture",
      ui: { panel: "dist/panel.html" },
      contributes: { launcherTriggers: [{ id: "run", pattern: "run\\s+.+" }] },
    },
  };
  const opened = [];
  const { registerPluginUiIpc } = load(read("../electron/main/ipc/plugin-ui-ipc.ts"), {
    "@asterdesk/shared": {
      IPC: { invoke: ipcProxy() },
      matchLauncherTrigger,
    },
    "@asterdesk/plugin-sdk": {
      normalizeThemeAssetPath: (value) => value,
      pluginThemeId: (pluginId, themeId) => `${pluginId}:${themeId}`,
      resolvePluginLocalizedString: (_value, _locale, fallback) => fallback,
      themeAssetUrl: () => "",
    },
    "../plugin-view-scope": {
      isLocalViewSession: () => true,
      pluginViewContextGone: () => false,
      pluginViewScope: () => "global",
      resolvePluginViewInstance: () => ({ error: "unused" }),
    },
    "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser", BROWSER_VIEW_ID: "browser" },
    "../plugin-runtime": { resolveInsidePlugin: () => "C:/plugin/dist/panel.html" },
    "../plugin-view-host": { PluginViewHost: class {}, pluginViewKey: () => "fixture/panel" },
    "../plugin-panel-host": { PluginPanelHost: class {} },
    "../../shared/plugin-panel-chrome": {},
  });
  registerPluginUiIpc({
    registrar: {
      handle: (channel, fn) => handlers.set(channel, fn),
      handleWithEvent: (channel, fn) => handlers.set(channel, fn),
      assertMainWindowSender() {},
    },
    getHost: () => null,
    getPluginLauncherWindow: () => launcher,
    sessionProjects: new Map(),
    shellSelection: () => null,
    plugins: {
      getLoaded: (id) => id === "fixture" ? loaded : null,
      listLoaded: () => [],
    },
    browserHost: {},
    pluginViews: {},
    pluginPanels: { open: async (request) => opened.push(request) },
    pluginActiveInProject: () => true,
    currentWorkspacePath: () => null,
    getUpdaterLocale: () => "en",
    getPluginPanelTheme: () => ({}),
  });

  const open = handlers.get("pluginOpenPanel");
  assert.ok(open);
  const event = { sender: { id: 7 }, senderFrame: frame };
  await open(event, { pluginId: "fixture", triggerId: "run", payload: "run now" });
  assert.deepEqual(opened.at(-1).launcherPayload, { triggerId: "run", payload: "run now" });

  await assert.rejects(
    open({ sender: { id: 8 }, senderFrame: frame }, { pluginId: "fixture", triggerId: "run", payload: "run now" }),
    (error) => error?.errorCode === "PERMISSION_DENIED",
  );
  const valid = { pluginId: "fixture", triggerId: "run", payload: "run now" };
  await assert.rejects(open({ ...event, senderFrame: {} }, valid), { errorCode: "PERMISSION_DENIED" });
  for (const override of [{ triggerId: "missing" }, { payload: "other" }, { payload: "" },
    { payload: 42 }, { payload: "run " + "x".repeat(253) }, { payload: "run " + "x".repeat(509) }]) {
    await assert.rejects(open(event, { ...valid, ...override }), { errorCode: "INVALID_ARGUMENT" });
  }
  loaded.disposing = true;
  await assert.rejects(open(event, valid));
  loaded.disposing = false;
  loaded.permissions.clear();
  await assert.rejects(open(event, valid), /PERMISSION_DENIED/);
  loaded.permissions.add("ui.panel");
  assert.equal(opened.length, 1);
  await open(event, { ...valid, payload: "  run again  " });
  assert.deepEqual(opened.at(-1).launcherPayload, { triggerId: "run", payload: "run again" });
  await open(event, "fixture");
  assert.equal(opened.at(-1).launcherPayload, undefined);
});
