import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "rv-host-fixture-"));
process.env.ASTERDESK_DATA_DIR = join(root, "data");
test.after(() => rmSync(root, { recursive: true, force: true }));
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createVisibleSession } = await import("../electron/main/services/visible-session.ts");
const { invalidatePluginSessionScope } = await import("../electron/main/plugin-session-access.ts");

const pluginId = "demo.reveal";
const sessionId = "current";
const view = { id: "reader", title: "Reader", entry: "reader.html", scope: "session" };
const sidebar = { ...view, id: "sidebar", placement: "sidebar", scope: "global" };
const request = { pluginId, sessionId, viewId: view.id };

async function fixture(t, views = [view, sidebar]) {
  const dir = mkdtempSync(join(root, "plugin-"));
  const permissions = ["agent.tool.register", "ui.view"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: pluginId, name: "Reveal",
    version: "1.0.0", main: "main.js", permissions, contributes: { views } }));
  writeFileSync(join(dir, "reader.html"), "<body></body>");
  writeFileSync(join(dir, "main.js"), `module.exports = { async onLoad() {
    await pi.agent.registerTool({ name: 'reveal', description: 'Reveal view', schema: { type: 'object' }, risk: 'low',
      async execute(args) {
        if ('input' in args) await pi.ui.revealView(args.input);
        else await pi.ui.revealView();
        return { ok: true };
      } });
  }};`);
  const state = { active: true, summary: { id: sessionId, projectPath: dir } };
  const host = { async call(method, input) {
    assert.equal(method, "session.get");
    assert.deepEqual(input, { id: sessionId, summaryOnly: true });
    return { session: await state.summary };
  } };
  const visibleSession = createVisibleSession(() => host, (id, path) => id === pluginId && path !== "denied");
  visibleSession.set({ sessionId });
  const events = [];
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: ({ entry }) => {
      const child = fork(entry, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: cb => child.on("message", cb),
        onExit: cb => child.on("exit", code => cb(code ?? 0)), kill: () => child.kill() };
    },
    getWorkspacePath: () => dir,
    isPluginActiveInProject: id => id === pluginId && state.active,
    visibleSession,
    canRevealView: (id, _runtime, session, sender) => id === pluginId && session === sessionId &&
      (sender === undefined || sender === state.sender),
    revealView: event => events.push(event),
  });
  t.after(() => runtime.unload(pluginId));
  await runtime.loadFromPath(dir, permissions);
  const tool = runtime.getTools().find(tool => tool.name === "reveal");
  return { events, state, visibleSession, runtime, loaded: runtime.getLoaded(pluginId),
    execute: (args, id = sessionId) => tool.execute(args, { sessionId: id }),
    panel: (input, context) => runtime.invokePanelBridge(pluginId, "ui.revealView", input, context) };
}

test("a real plugin tool and panel reveal only the caller's work panel view in the current session", async t => {
  const { execute, panel, events } = await fixture(t);
  assert.deepEqual(await execute({}), { ok: true });
  await execute({ input: { sessionId, location: "  a?b#c  " } });
  assert.deepEqual(await panel({ viewId: " reader ", location: "  " }), { ok: true });
  const location = "a".repeat(8192);
  await panel({ location: " " + location });
  assert.deepEqual(events, [request, { ...request, location: "a?b#c" }, request, { ...request, location }]);
});

test("reject invalid shapes, unowned views, wrong sessions and background tools without dispatch", async t => {
  const { execute, panel, events, visibleSession } = await fixture(t);
  for (const input of [null, [], new Date(), "reader", { pluginId: "other" }, { extra: 1 }, { viewId: 1 }, { viewId: " " },
    { sessionId: false }, { sessionId: "" }, { location: null }, { location: [] }, { location: "a".repeat(8193) }]) {
    await assert.rejects(panel(input), { code: "INVALID_ARGUMENT" });
  }
  for (const viewId of ["sidebar", "other/reader", "missing"]) await assert.rejects(panel({ viewId }), { code: "NOT_FOUND" });
  await assert.rejects(execute({ input: null }), /invalid/i);
  await assert.rejects(execute({}, "other"), /active/i);
  await assert.rejects(execute({ input: { sessionId } }, "other"), /active/i);
  await assert.rejects(panel({ sessionId: "other" }), { code: "INVALID_ARGUMENT" });
  for (const target of [null, { sessionId: "remote:x" }, { sessionId: "native-pi:x" }]) {
    visibleSession.set(target);
    await assert.rejects(panel(), { code: "INVALID_ARGUMENT" });
  }
  assert.deepEqual(events, []);
});

test("only a current main-frame panel or matching view may request focus", async t => {
  const { state, panel, events } = await fixture(t);
  state.sender = 1;
  const context = { senderId: 1, senderIsMainFrame: true };
  await panel(undefined, context);
  await assert.rejects(panel({}, { ...context, senderIsMainFrame: false }), { code: "PERMISSION_DENIED" });
  await assert.rejects(panel({}, { ...context, senderId: 2 }), { code: "PERMISSION_DENIED" });
  const pending = Promise.withResolvers();
  state.summary = pending.promise;
  const result = panel({}, context);
  state.sender = 2;
  pending.resolve({ id: sessionId });
  await assert.rejects(result, { code: "PERMISSION_DENIED" });
  assert.deepEqual(events, [request]);
});

test("multiple docked views require a local id; a project-scoped view requires a project", async t => {
  const { panel, events, state } = await fixture(t, [view, { ...view, id: "project", scope: "project" }]);
  await assert.rejects(panel(), { code: "INVALID_ARGUMENT" });
  await panel({ viewId: "project" });
  state.summary = { id: sessionId, projectPath: null };
  await assert.rejects(panel({ viewId: "project" }));
  assert.deepEqual(events, [{ ...request, viewId: "project" }]);
});

test("even global views require ui.view, current project activation and a local in-scope host summary", async t => {
  const { loaded, state, panel, events } = await fixture(t, [{ ...view, scope: "global" }]);
  loaded.permissions.delete("ui.view");
  await assert.rejects(panel(), { code: "PERMISSION_DENIED" });
  loaded.permissions.add("ui.view");
  state.active = false;
  await assert.rejects(panel(), { code: "PERMISSION_DENIED" });
  state.active = true;
  for (const summary of [null, { id: "different" }, { id: sessionId, projectPath: "denied" },
    { id: sessionId, source: "imported" }, { id: sessionId, remote: true }, { id: sessionId, projectPath: "remote-project:x" }]) {
    state.summary = summary;
    await assert.rejects(panel());
  }
  assert.deepEqual(events, []);
});

test("pending host reads cannot outlive selection, grant, activation scope or plugin instance", async t => {
  const { state, visibleSession, runtime, loaded, panel, events } = await fixture(t);
  for (const change of [
    () => { visibleSession.set(null); visibleSession.set({ sessionId }); },
    () => loaded.permissions.delete("ui.view"),
    () => { state.active = false; },
    () => invalidatePluginSessionScope(loaded),
    () => runtime.unload(pluginId),
  ]) {
    loaded.permissions.add("ui.view");
    state.active = true;
    const pending = Promise.withResolvers();
    state.summary = pending.promise;
    const result = panel();
    await change();
    pending.resolve({ id: sessionId });
    await assert.rejects(result);
  }
  assert.deepEqual(events, []);
});

test("panel IPC preserves omission but rejects primitive requests before defaulting them", async t => {
  const { runtime, state, events } = await fixture(t);
  const electron = "data:text/javascript," + encodeURIComponent(`
    export const handlers = new Map();
    const bind = (channel, handler) => handlers.set(channel, handler);
    export const ipcMain = { on: bind, handle: bind };
    export const BrowserWindow = {}, Menu = {}, protocol = {}, session = {}, systemPreferences = {};
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "electron" ? { shortCircuit: true, url: electron } : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { handlers } = await import(electron);
  const { PluginPanelHost } = await import("../electron/main/plugin-panel-host.ts");
  let delivery;
  const host = new PluginPanelHost((...args) => {
    delivery = runtime.invokePanelBridge(...args);
    return delivery;
  });
  state.sender = 7;
  host.addSenderResolver(sender => sender === state.sender ? pluginId : null);
  const mainFrame = {};
  const event = { sender: { id: state.sender, mainFrame }, senderFrame: mainFrame };
  const invoke = handlers.get("pi-plugin-panel-invoke");
  const legacy = handlers.get("pi-plugin-panel-bridge");
  for (const input of [null, false, "reader", 0]) {
    await assert.rejects(invoke(event, "ui.revealView", input), /INVALID_ARGUMENT/);
    legacy(event, "ui.revealView", input);
    assert.equal(event.returnValue.error.code, "INVALID_ARGUMENT");
  }
  assert.equal(delivery, undefined);
  await invoke(event, "ui.revealView");
  legacy(event, "ui.revealView", { location: "legacy" });
  await delivery;
  assert.deepEqual(events, [request, { ...request, location: "legacy" }]);
});
