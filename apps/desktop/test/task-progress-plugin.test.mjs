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
  "@asterdesk/shared": shared,
  electron: { dialog: {} },
  "@asterdesk/plugin-devkit": {},
  "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser" },
  "../plugin-runtime": {},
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
  assert.deepEqual(order, ["plugins.setScope", "runtime", "renderer"]);
  assert.deepEqual(activations.at(-1).scope, scope);
  assert.deepEqual(scopes.get(record.id), scope);
});
