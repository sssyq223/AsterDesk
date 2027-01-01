import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transformWithEsbuild } from "vite";
import test from "node:test";
import * as shared from "@asterdesk/shared";

async function loadModule(path, dependencies) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const result = await transformWithEsbuild(source, path, { loader: "ts", format: "cjs", target: "node22" });
  const module = { exports: {} };
  const require = name => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  };
  new Function("require", "module", "exports", result.code)(require, module, module.exports);
  return module.exports;
}

const { readTaskProgressActivation } = await loadModule("../electron/main/task-progress-plugin.ts", { "@asterdesk/shared": shared });
const { registerPluginIpc } = await loadModule("../electron/main/ipc/plugin-ipc.ts", {
  "../runtime/expert-supervisor": { expertProcesses: {
    duringPluginRemoval: (_id, remove) => remove(),
    releasePlugin: async () => {},
  } },
  "@asterdesk/shared": shared,
  "../../shared/live-voice-plugin": await loadModule("../electron/shared/live-voice-plugin.ts", { "@asterdesk/shared": shared }),
  electron: { dialog: {} },
  "@asterdesk/plugin-sdk": await import("@asterdesk/plugin-sdk"),
  "@asterdesk/plugin-devkit": {},
  "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser" },
  "../plugin-runtime": {},
  "../plugin-composer-transforms": await loadModule("../electron/main/plugin-composer-transforms.ts", {
    "@asterdesk/plugin-sdk": await import("@asterdesk/plugin-sdk"),
    "./plugin-session-access": await loadModule("../electron/main/plugin-session-access.ts", {}),
  }),
  "../plugin-view-host": { PluginViewHost: class {} },
});
const plugin = () => ({ id: shared.TASK_PROGRESS_PLUGIN_ID, enabled: true, bundled: true, source: "builtin", permissions: [], path: "fixture/task-progress" });

test("the shipped task-progress entry uses no plugin permission or replacement tool", async () => {
  const root = "../resources/plugins/pi.task-progress/";
  const manifest = JSON.parse(readFileSync(new URL(`${root}manifest.json`, import.meta.url), "utf8"));
  assert.equal(manifest.id, shared.TASK_PROGRESS_PLUGIN_ID);
  assert.equal(manifest.enabledByDefault, true);
  assert.deepEqual(manifest.permissions, []);
  assert.equal(typeof manifest.i18n.en.name, "string");
  assert.equal(typeof manifest.i18n["zh-CN"].name, "string");
  const source = readFileSync(new URL(root + manifest.main, import.meta.url), "utf8");
  const entry = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  assert.equal(typeof entry.onLoad, "function");
  assert.equal(entry.onLoad(), undefined);
  assert.doesNotMatch(source, /registerTool|agent\.prompt/);
});

test("the host trusts the bundled builtin registry identity, never an ID alone", async () => {
  for (const entry of [undefined, { ...plugin(), bundled: false }, { ...plugin(), source: "dev" },
    { ...plugin(), source: "installed" }, { ...plugin(), enabled: false }]) {
    const host = { async call(method) { assert.equal(method, "plugins.list"); return { plugins: entry ? [entry] : [] }; } };
    assert.equal((await readTaskProgressActivation(host)).enabled, false);
  }
  assert.equal((await readTaskProgressActivation({ async call() { return { plugins: [plugin()] }; } })).enabled, true);
});

test("plugin page disable, re-enable and project scope refresh the runtime before publishing catalog changes", async () => {
  let record = plugin();
  const order = [];
  const activations = [];
  const handlers = new Map();
  const host = { async call(method, params) {
    if (method === "plugins.list") return { plugins: [record] };
    order.push(method);
    if (method === "plugins.disable") record = { ...record, enabled: false };
    else if (method === "plugins.enable") record = { ...record, enabled: true };
    else if (method === "plugins.setScope") record = { ...record, scope: params.scope };
    else throw new Error(`Unexpected host method: ${method}`);
    return { plugin: record };
  } };
  const scopes = new Map();
  registerPluginIpc({
    invalidateCardScope(id) { assert.equal(id, record.id); order.push("invalidate"); },
    registrar: { handle(channel, handler) { handlers.set(channel, handler); } },
    getHost: () => host,
    plugins: { async unload() { order.push("unload"); }, async loadFromPath() { order.push("load"); } },
    agentExtensions: {}, browserHost: {}, pluginViews: { closePlugin() {} },
    pluginScopes: scopes, rememberPluginScopes() {}, logger: { app() {} },
    async refreshTaskProgress() { const activation = await readTaskProgressActivation(host); activations.push(activation); order.push("runtime"); },
    sendToRenderer(channel) { assert.equal(channel, shared.IPC.event.pluginChanged); order.push("renderer"); },
  });
  const invoke = async (channel, value) => { const handler = handlers.get(channel); assert.ok(handler); return handler(value); };
  await invoke(shared.IPC.invoke.pluginDisable, record.id);
  assert.deepEqual(order, ["unload", "plugins.disable", "runtime", "renderer"]);
  assert.equal(activations.at(-1).enabled, false);
  order.length = 0;
  await invoke(shared.IPC.invoke.pluginEnable, record.id);
  assert.deepEqual(order, ["plugins.enable", "load", "runtime", "renderer"]);
  assert.equal(activations.at(-1).enabled, true);
  order.length = 0;
  const scope = { mode: "projects", projects: ["D:/selected"] };
  await invoke(shared.IPC.invoke.pluginSetScope, { id: record.id, scope });
  assert.deepEqual(order, ["plugins.setScope", "invalidate", "runtime", "renderer"]);
  assert.deepEqual(activations.at(-1).scope, scope);
  assert.deepEqual(scopes.get(record.id), scope);
});

test("plugin list resolves only live granted provider text and discards stale metadata", async () => {
  const row = { id: "demo.provider", enabled: true, status: "ready", providerCatalog: [{ category: "stale" }] };
  const baseUrl = "https://example.org/v1";
  const providers = [
    { id: "legacy", baseUrl },
    { id: "demo", baseUrl, category: { en: "Cloud", "zh-CN": "云端" }, description: { en: "Example", "zh-CN": "示例" } },
    { id: "extra", baseUrl, description: "Extra" },
  ];
  const loaded = { ready: true, permissions: new Set(["provider.register"]),
    manifest: { id: row.id, name: "Demo", contributes: { providers } } };
  const handlers = new Map();
  const host = { async call(method) { assert.equal(method, "plugins.list"); return { plugins: [row] }; } };
  let locale = "en";
  registerPluginIpc({
    registrar: { handle(channel, handler) { handlers.set(channel, handler); } },
    getHost: () => host, getUpdaterLocale: () => locale,
    plugins: { getAgentExtensions: () => [], getLoaded: () => loaded },
    pluginScopes: new Map(), rememberPluginScopes() {}, liveVoice: { async setVoicePlugin() {} },
  });
  const list = async () => (await handlers.get(shared.IPC.invoke.pluginList)()).plugins[0].providerCatalog;
  const owner = { pluginId: row.id, pluginName: "Demo" };
  assert.deepEqual(await list(), [
    { ...owner, providerId: "plugin:demo.provider:demo", category: "Cloud", description: "Example" },
    { ...owner, providerId: "plugin:demo.provider:extra", category: "Demo", description: "Extra" },
  ]);
  locale = "zh-CN";
  assert.deepEqual((await list()).find(item => item.providerId.endsWith(":demo")),
    { ...owner, providerId: "plugin:demo.provider:demo", category: "云端", description: "示例" });
  loaded.permissions.clear();
  assert.equal(await list(), undefined);
  loaded.permissions.add("provider.register");
  loaded.disposing = true;
  assert.equal(await list(), undefined);
  loaded.disposing = false;
  loaded.ready = false;
  assert.equal(await list(), undefined);
  loaded.ready = true;
  row.enabled = false;
  assert.equal(await list(), undefined);
});

test("plugin strategy catalog rejects stale runtime declarations and revoked grants", async () => {
  const strategy = { id: "rolling", name: "Rolling", apiVersion: 1 };
  const row = { id: "demo.context", enabled: true, status: "ready", contextStrategies: [strategy, { ...strategy, id: "stale" }] };
  const loaded = { ready: true, runtimeId: "current", permissions: new Set(["agent.extension"]), manifest: { id: row.id } };
  const extension = { pluginId: row.id, pluginRuntimeId: "current", contextStrategies: [strategy] };
  const handlers = new Map();
  registerPluginIpc({
    registrar: { handle(channel, handler) { handlers.set(channel, handler); } },
    getHost: () => ({ async call(method) { assert.equal(method, "plugins.list"); return { plugins: [row] }; } }),
    getUpdaterLocale: () => "en", plugins: { getAgentExtensions: () => [extension], getLoaded: () => loaded },
    agentExtensions: { statusForPlugin: () => ({ state: "enabled", toolNames: [], commandNames: [], agentNames: [], diagnostics: [] }) },
    pluginScopes: new Map(), rememberPluginScopes() {}, liveVoice: { async setVoicePlugin() {} },
  });
  const list = async () => (await handlers.get(shared.IPC.invoke.pluginList)()).plugins[0].contextStrategies;
  assert.deepEqual(await list(), [strategy]);
  extension.pluginRuntimeId = "previous";
  assert.deepEqual(await list(), []);
  extension.pluginRuntimeId = "current";
  extension.pluginId = "another.plugin";
  assert.deepEqual(await list(), []);
  extension.pluginId = row.id;
  loaded.permissions.clear();
  assert.equal(await list(), undefined);
  loaded.permissions.add("agent.extension");
  loaded.disposing = true;
  assert.equal(await list(), undefined);
  loaded.disposing = false;
  loaded.ready = false;
  assert.equal(await list(), undefined);
  loaded.ready = true;
  row.enabled = false;
  assert.equal(await list(), undefined);
  assert.equal(row.contextStrategies.length, 2, "listing does not rewrite persisted Host metadata");
});

test("voice plugin activation follows catalog, scope and disable even with an older list in flight", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../../../plugins/pi.live-voice/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, "pi.live-voice");
  assert.deepEqual(manifest.permissions, []);
  assert.equal(manifest.enabledByDefault, true);
  const row = { ...manifest, bundled: true, source: "builtin", status: "ready", enabled: true };
  const handlers = new Map();
  let current;
  let pendingList;
  const host = { async call(method, params) {
    if (method === "plugins.list") return pendingList ?? { plugins: [row] };
    if (method === "plugins.setScope") return { plugin: { ...row, scope: params.scope } };
    if (method === "plugins.disable") return { plugin: { ...row, enabled: false } };
    if (method === "plugins.enable") return { plugin: row };
    throw new Error(method);
  } };
  registerPluginIpc({
    registrar: { handle(channel, handler) { handlers.set(channel, handler); } },
    invalidateCardScope(id) { assert.equal(id, row.id); },
    getHost: () => host, plugins: { getAgentExtensions: () => [], getLoaded: () => undefined, async unload() {} },
    pluginViews: { closePlugin() {} }, pluginScopes: new Map(), rememberPluginScopes() {},
    logger: { app() {} }, sendToRenderer() {},
    liveVoice: { async setVoicePlugin(plugin) { current = plugin; } },
  });
  const invoke = (name, payload) => handlers.get(shared.IPC.invoke[name])(payload);
  await invoke("pluginList");
  assert.equal(current.id, row.id);
  const scope = { mode: "projects", projects: ["D:/work"] };
  await invoke("pluginSetScope", { id: row.id, scope });
  assert.deepEqual(current.scope, scope);
  let complete;
  pendingList = new Promise(resolve => { complete = resolve; });
  const stale = invoke("pluginList");
  await invoke("pluginDisable", row.id);
  assert.equal(current, undefined);
  complete({ plugins: [row] });
  await stale;
  assert.equal(current, undefined);
  await invoke("pluginEnable", row.id);
  assert.equal(current.enabled, true);
});

test("a late plugin list cannot restore card access after a project scope change", async () => {
  const handlers = new Map();
  const scopes = new Map();
  const row = { id: "example.tasks", enabled: true, status: "ready", scope: { mode: "global" } };
  const scope = { mode: "projects", projects: ["D:/allowed"] };
  const result = Promise.withResolvers();
  const host = { call: method => method === "plugins.list" ? result.promise : Promise.resolve({ plugin: { ...row, scope } }) };
  const loaded = {
    ready: true, child: {}, runtimeId: "live", permissions: new Set(["ui.contextCards", "composer.transform"]),
    manifest: { id: row.id, contributes: {
      contextCards: [{ id: "tasks", title: "Tasks" }],
      composerTransforms: [{ id: "trim", title: { en: "Trim", "zh-CN": "精简" } }],
    } },
  };
  registerPluginIpc({
    registrar: { handle(channel, handler) { handlers.set(channel, handler); } },
    getUpdaterLocale: () => "zh-CN",
    getHost: () => host, plugins: { getAgentExtensions: () => [], getLoaded: () => loaded },
    pluginScopes: scopes, rememberPluginScopes(rows) { for (const entry of rows) scopes.set(entry.id, entry.scope); },
    invalidateCardScope(id) { assert.equal(id, row.id); }, logger: { app() {} }, sendToRenderer() {},
    liveVoice: { async setVoicePlugin() {} },
  });
  const list = handlers.get(shared.IPC.invoke.pluginList)();
  await handlers.get(shared.IPC.invoke.pluginSetScope)({ id: row.id, scope });
  result.resolve({ plugins: [row] });
  const catalog = await list;
  assert.deepEqual(scopes.get(row.id), scope);
  assert.deepEqual(catalog.plugins[0].scope, scope);
  assert.equal(catalog.plugins[0].hasContextCards, true);
  assert.deepEqual(catalog.plugins[0].composerTransforms, [
    { id: "trim", pluginId: row.id, runtimeId: "live", title: "精简" },
  ]);
  loaded.permissions.clear();
  const refreshed = await handlers.get(shared.IPC.invoke.pluginList)();
  assert.equal(refreshed.plugins[0].hasContextCards, undefined);
  assert.equal(refreshed.plugins[0].composerTransforms, undefined);
});
