import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test from "node:test";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerPluginContextCardsIpc } = await import("../electron/main/ipc/plugin-context-cards-ipc.ts");
const client = await import("../src/plugins/context-cards/api.ts");
const pluginId = "example.tasks";
const selection = { sessionId: "local-1", projectPath: "/one" };
const items = [{ id: "task", title: "Build", status: "running", onSelect: "inspect" }];

function setup(t, runtime) {
  const events = new EventEmitter();
  const frame = { url: "app://shell", send: (...args) => events.emit(...args) };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false });
  const event = { sender, senderFrame: frame };
  const handlers = new Map();
  const calls = [];
  const loaded = {
    manifest: { id: pluginId, contributes: { contextCards: [{ id: "work", title: { en: "Work", "zh-CN": "任务" }, onAction: "show" }] } },
    child: {}, ready: true, permissions: new Set(["ui.contextCards"]), runtimeId: "instance-a",
  };
  const state = { workspace: "/one", locale: "en", loaded, invoke: () => items };
  const plugins = runtime ?? {
    setServices(services) { state.refresh = services.refreshContextCard; },
    listLoaded: () => [state.loaded], getLoaded: id => id === pluginId ? state.loaded : undefined,
    callContextCard(plugin, input, signal) {
      assert.equal(plugin, state.loaded);
      calls.push(input);
      return state.invoke(input, signal);
    },
  };
  const invalidate = registerPluginContextCardsIpc({
    registrar: {
      handleWithEvent(channel, handler) { assert.ok(channel && !handlers.has(channel)); handlers.set(channel, handler); },
      assertMainWindowSender(e) { assert.equal(e.sender, sender); },
    }, plugins, currentWorkspacePath: () => state.workspace, getUpdaterLocale: () => state.locale,
    pluginActiveInProject: (id, root) => id === pluginId && root === "/one",
  });
  const invoke = (channel, request) => handlers.get(channel)(event, request);
  const old = globalThis.window;
  globalThis.window = { piDesktop: {
    invoke: async (...args) => ({ ok: true, data: await invoke(...args) }),
    on(channel, fn) { events.on(channel, fn); return () => events.off(channel, fn); },
  } };
  t.after(() => { sender.emit("destroyed"); globalThis.window = old; });
  return { state, calls, sender, event, invoke, invalidate };
}

test("shell publishes a local session; main chooses group and item actions, never the renderer", async t => {
  const { calls, invoke, event, sender } = setup(t);
  const id = selection.sessionId;
  assert.deepEqual(await client.readContextCards(id), []);
  await client.publishCardSelection(selection);
  assert.deepEqual(await client.readContextCards("other"), []);
  const [group] = await client.readContextCards(id);
  assert.equal(group.title, "Work");
  assert.deepEqual(group.items, items);
  const input = { id: "work", sessionId: id, locale: "en" };
  await client.runContextCardAction(id, { ...group, onAction: "fake" });
  await client.runContextCardAction(id, group, "task");
  assert.deepEqual(calls, [input, { ...input, action: "show" }, { ...input, action: "inspect", itemId: "task" }]);
  await assert.rejects(client.runContextCardAction(id, group, "missing"), { errorCode: "NOT_FOUND" });
  await assert.rejects(invoke(IPC.invoke.pluginContextCardAction, { ...group, sessionId: id, action: "show" }), { errorCode: "INVALID_ARGUMENT" });
  event.senderFrame = { ...sender.mainFrame };
  await assert.rejects(client.readContextCards(id), { errorCode: "PERMISSION_DENIED" });
  event.senderFrame = sender.mainFrame;
  sender.emit("did-navigate");
  assert.equal(sender.listenerCount("destroyed"), 0);
  assert.deepEqual(await client.readContextCards(id), []);
  await assert.rejects(client.publishCardSelection({ ...selection, sessionId: "remote:1" }), { errorCode: "INVALID_ARGUMENT" });
  assert.equal(calls.length, 3);
});

test("scope, locale, load identity and permission changes retire old actions", async t => {
  const { state, invalidate } = setup(t);
  const id = selection.sessionId;
  await client.publishCardSelection(selection);
  for (const change of [() => invalidate(pluginId), () => { state.locale = "zh-CN"; },
    () => { state.loaded = { ...state.loaded, runtimeId: "instance-b" }; },
    () => { state.workspace = "/elsewhere"; }, () => state.loaded.permissions.clear()]) {
    const [group] = await client.readContextCards(id);
    change();
    await assert.rejects(client.runContextCardAction(id, group), { errorCode: "NOT_FOUND" });
    state.workspace = "/one";
  }
  assert.deepEqual(await client.readContextCards(id), []);
  assert.throws(() => state.refresh(state.loaded, "work", id), { errorCode: "PERMISSION_DENIED" });
});

test("a late read cannot survive switching away and back, and navigation cancels queued refreshes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state } = setup(t);
  const id = selection.sessionId;
  await client.publishCardSelection(selection);
  const result = Promise.withResolvers();
  let signal;
  state.invoke = (_, abort) => { signal = abort; return result.promise; };
  const pending = client.readContextCards(id);
  const notices = [];
  const off = client.onContextCardsChanged(payload => notices.push(payload));
  const refresh = () => state.refresh(state.loaded, "work", id);
  refresh();
  await client.publishCardSelection(null);
  assert.equal(signal.aborted, true);
  await client.publishCardSelection(selection);
  result.resolve(items);
  assert.deepEqual(await pending, []);
  t.mock.timers.tick(350);
  assert.deepEqual(notices, []);
  refresh(); refresh();
  t.mock.timers.tick(350);
  assert.deepEqual(notices, [{ sessionId: id, cards: [{ pluginId, id: "work" }] }]);
  off();
  refresh(); t.mock.timers.tick(350);
  assert.equal(notices.length, 1);
});

test("bad groups do not displace valid siblings and duplicate clicks cannot race", async t => {
  const { state, calls } = setup(t);
  state.loaded.manifest.contributes.contextCards.push({ id: "broken", title: "Broken" });
  state.invoke = input => input.id === "broken" ? [{ id: "unsafe", title: "X", html: "X" }] : items;
  await client.publishCardSelection(selection);
  const id = selection.sessionId;
  const groups = await client.readContextCards(id);
  assert.deepEqual(groups.map(row => row.id), ["work"]);
  const result = Promise.withResolvers();
  state.invoke = () => result.promise;
  const click = () => client.runContextCardAction(id, groups[0]);
  const first = click();
  await assert.rejects(click(), { errorCode: "NOT_FOUND" });
  result.reject(new Error("private plugin internals"));
  await assert.rejects(first, { errorCode: "PLUGIN_ACTION_FAILED", message: "Context card action failed" });
  assert.equal(calls.filter(input => input.action).length, 1);
});

test("the guide's plugin round-trips through a real child and refreshes only the selected session", { timeout: 15000 }, async t => {
  const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
  const guide = readFileSync(new URL("../../../docs/plugin-development.md", import.meta.url), "utf8");
  const sample = guide.split("### Show a session context card")[1].split("### ")[0];
  const snippet = tag => sample.split("```" + tag + "\n")[1].split("```")[0];
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "card-example-"));
  const manifest = { schemaVersion: 1, id: pluginId, name: "Tasks", version: "1.0.0", main: "main.cjs", ...JSON.parse(snippet("json")) };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, manifest.main), snippet("js"));
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: fn => child.on("message", fn), onExit: fn => child.on("exit", fn), kill: () => child.kill(),
      };
    },
  });
  t.after(async () => { await runtime.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  setup(t, runtime);
  await runtime.loadFromPath(dir, manifest.permissions);
  await client.publishCardSelection(selection);
  const [group] = await client.readContextCards(selection.sessionId);
  assert.equal(group.items[0].status, "running");
  const notice = Promise.withResolvers();
  const off = client.onContextCardsChanged(notice.resolve);
  t.after(off);
  await client.runContextCardAction(selection.sessionId, group, "build");
  assert.deepEqual(await notice.promise, { sessionId: selection.sessionId, cards: [{ pluginId, id: "tasks" }] });
  const [updated] = await client.readContextCards(selection.sessionId);
  assert.equal(updated.items[0].status, "completed");
  await client.publishCardSelection({ ...selection, sessionId: "local-2" });
  assert.equal((await client.readContextCards("local-2"))[0].items[0].status, "running");
  await assert.rejects(client.runContextCardAction(selection.sessionId, updated, "build"), { errorCode: "NOT_FOUND" });
});
