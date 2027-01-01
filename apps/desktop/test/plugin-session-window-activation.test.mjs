import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire, register } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createMcpControlController, mcpControlRendererEvent } = await import("../electron/main/mcp-control.ts");
const { deliverControlRendererEvent } = await import("../electron/main/session-open-activation.ts");
const { PluginUserGestures, PLUGIN_USER_GESTURE_TTL_MS, MAX_PLUGIN_USER_GESTURES } = await import("../electron/main/plugin-user-gestures.ts");
const gestureModule = await import("../electron/shared/plugin-user-gesture.ts");
const chrome = await import("../electron/shared/plugin-panel-chrome.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const require = createRequire(import.meta.url);

// Electron/DOM are external edges; execute the actual preload and Main bridge.
function load(file, modules, globals = {}) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", ...Object.keys(globals), code)(
    id => modules[id] ?? (id.startsWith("node:") ? require(id) : {}), exports, ...Object.values(globals));
  return exports;
}

function panelFixture(runtime, id) {
  const handlers = new Map(), listeners = new Map(), dom = new Map(), resets = [], pending = [], errors = [];
  const frame = {}, sender = { id: 7, mainFrame: frame };
  let senderFrame = frame;
  const event = () => ({ sender, senderFrame });
  const { PluginPanelHost } = load("../electron/main/plugin-panel-host.ts", {
    electron: { ipcMain: { handle: (name, handler) => handlers.set(name, handler), on: (name, handler) => listeners.set(name, handler) } },
    "../shared/plugin-user-gesture": gestureModule,
    "../shared/plugin-panel-chrome": chrome,
  });
  const host = new PluginPanelHost((...args) => {
    const promise = runtime.invokePanelBridge(...args);
    pending.push(promise);
    return promise;
  }, undefined, (_id, _channel, error) => errors.push(error));
  host.addSenderResolver(senderId => senderId === 7 ? id : null);
  let bridge;
  load("../electron/preload/plugin-panel.ts", {
    electron: {
      contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } },
      ipcRenderer: {
        invoke: (name, ...args) => handlers.get(name)(event(), ...args),
        sendSync: (name, ...args) => { const e = event(); listeners.get(name)(e, ...args); return e.returnValue; },
      },
    },
    "../shared/plugin-user-gesture": gestureModule,
    "../shared/plugin-panel-chrome": chrome,
  }, {
    window: { addEventListener: (type, handler) => dom.set(type, handler) }, document: { readyState: "loading" },
    setTimeout: reset => { resets.push(reset); },
  });
  return { bridge, errors,
    gesture: (isTrusted = true, type = "click") => dom.get(type)?.({ type, isTrusted }),
    nextTask: () => { for (const reset of resets.splice(0)) reset(); },
    subframe: () => { senderFrame = {}; },
    unknownSender: () => { sender.id = 99; },
    settle: () => Promise.all(pending.splice(0)),
  };
}

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR, "session-activation-"));
  const id = "demo.activation";
  const permissions = ["desktop.control", "agent.tool.register"];
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ schemaVersion: 1, id, name: id,
    version: "0.0.1", main: "main.cjs", permissions }));
  writeFileSync(join(directory, "main.cjs"), `module.exports = {
    onLoad: async () => pi.agent.registerTool({ name: "open", description: "Open", schema: { type: "object" },
      execute: () => pi.desktop.invoke({ operation: "session/open", args: ["s"], userGesture: true }) }),
    onPanelInvoke: async (channel, payload) => {
      if (channel === "capabilities") return pi.app.getCapabilities();
      if (channel === "timer") { setTimeout(() => pi.desktop.invoke({ operation: "session/open", args: ["s"] }), 0); return {}; }
      if (channel === "hold") await pi.desktop.invoke({ operation: "session/create", args: [] });
      await Promise.resolve();
      return pi.desktop.invoke({ operation: "session/open", args: ["s"], userGesture: true, ...payload });
    },
  };`);
  const calls = [], completions = [], navigation = [], errors = [], wire = [];
  let nextCompletion;
  const controller = createMcpControlController({ channels: { sessionOpen: "session/open", sessionCreate: "session/create" },
    invoke: options.invoke ?? (async () => ({ session: { id: "resolved", projectPath: "/project" } })),
    onOperationComplete: async (operation, result, args, source, userGesture, isUserGestureActive) => {
      completions.push({ event: mcpControlRendererEvent(operation, result, args, source), source, userGesture });
      await deliverControlRendererEvent({ operationId: operation.id, source, userGesture, isUserGestureActive, event: completions.at(-1).event,
        revealMainWindow: async () => { navigation.push("reveal"); await options.reveal?.(); },
        send: event => navigation.push(event), onRevealError: error => errors.push(error) });
      nextCompletion?.();
    },
  });
  const runtime = new PluginRuntime({ hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return { postMessage: message => { wire.push(message); if (child.connected) child.send(message); },
        onMessage: handler => child.on("message", message => { options.modifyChildMessage?.(message); wire.push(message); handler(message); }),
        onExit: handler => child.on("exit", handler), kill: () => child.kill() };
    },
    desktopControl: { operations: controller.operations, invoke: input => { calls.push(input); return controller.invoke(input); } },
  });
  t.after(async () => { await runtime.unload(id); rmSync(directory, { recursive: true, force: true }); });
  await runtime.loadFromPath(directory, permissions);
  return { runtime, id, calls, completions, controller, navigation, errors, wire,
    reload: () => runtime.loadFromPath(directory, permissions),
    completion: () => new Promise(resolve => { nextCompletion = resolve; }), panel: panelFixture(runtime, id) };
}

test("runtime advertises session-open activation", async t => {
  const { runtime, id } = await fixture(t);
  assert.equal((await runtime.invokePanelBridge(id, "capabilities")).sessionOpenActivatesWindow, true);
});

for (const method of ["invoke", "send"]) test(`trusted panel ${method} -> child -> controller reveals before navigation`, async t => {
  const f = await fixture(t);
  f.panel.gesture();
  await f.panel.bridge[method]("open", { userGesture: false });
  await f.panel.settle();
  assert.equal(f.calls[0].userGesture, true);
  assert.equal(f.completions[0].userGesture, true);
  assert.deepEqual(f.navigation, ["reveal", { reason: "plugin.session.open", selectSessionId: "resolved", projectPath: "/project" }]);
  const token = f.wire.find(message => message.method === "panel.invoke").userGestureToken;
  assert.equal(typeof token, "string");
  assert.equal(f.wire.find(message => message.api === "desktop.invoke").userGestureToken, token);
});

test("direct desktop.invoke uses the permission gateway without requiring a child callback", async t => {
  const f = await fixture(t);
  f.panel.gesture(true, "keydown");
  await f.panel.bridge.invoke("desktop.invoke", { operation: "session/open", args: ["s"] });
  assert.equal(f.calls[0].userGesture, true);
  assert.equal(f.navigation[0], "reveal");
  assert.equal(f.wire.some(message => message.method === "panel.invoke"), false);
  f.runtime.getLoaded(f.id).permissions.delete("desktop.control");
  await assert.rejects(f.panel.bridge.invoke("desktop.invoke", { operation: "session/open" }), { code: "PERMISSION_DENIED" });
  assert.equal(f.calls.length, 1);
});

test("background, fake events, expired task, subframes and payload metadata never activate", async t => {
  const f = await fixture(t);
  await f.panel.bridge.invoke("open", { userGesture: true });
  f.panel.gesture(false);
  await f.panel.bridge.invoke("open", { userGesture: true });
  f.panel.gesture(); f.panel.nextTask();
  await f.panel.bridge.invoke("open");
  f.panel.gesture(); f.panel.subframe();
  await f.panel.bridge.invoke("open");
  assert.equal(f.calls.length, 4);
  assert.ok(f.calls.every(call => call.userGesture !== true));
  assert.ok(f.navigation.every(item => item !== "reveal"));
  f.panel.unknownSender();
  await assert.rejects(f.panel.bridge.invoke("open"), /invalid panel invoker/);
});

test("MCP and real tool invocation remain focus-neutral with plugin-supplied gesture fields", async t => {
  const f = await fixture(t);
  await f.controller.invoke({ operation: "session/open", source: "mcp", userGesture: true, args: [{ userGesture: true }] });
  await f.runtime.getTools().find(tool => tool.name === "open").execute({}, { sessionId: "tool-session", turnId: "turn" });
  assert.equal(f.calls[0].pluginContext.sessionId, "tool-session");
  assert.equal(typeof f.calls[0].pluginContext.invocationId, "string");
  assert.ok(f.calls[0].signal instanceof AbortSignal);
  assert.notEqual(f.calls[0].userGesture, true);
  assert.ok(f.completions.every(call => call.userGesture !== true));
  assert.ok(f.navigation.every(item => item !== "reveal"));
});

test("plugin-created detached timers lose panel gesture authority", async t => {
  const f = await fixture(t);
  const completed = f.completion();
  f.panel.gesture();
  await f.panel.bridge.invoke("timer");
  await completed;
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.calls[0].userGesture, true);
  assert.ok(f.navigation.every(item => item !== "reveal"));
});

test("window reveal is awaited and a reveal failure is logged without losing navigation", async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture(t, { reveal: () => { started.resolve(); return gate.promise; } });
  f.panel.gesture();
  const pending = f.panel.bridge.invoke("open");
  await started.promise;
  assert.deepEqual(f.navigation, ["reveal"]);
  gate.reject(new Error("OS focus failed"));
  await pending;
  assert.equal(f.errors[0].message, "OS focus failed");
  assert.equal(f.navigation.length, 2);
  assert.equal(f.navigation[1].selectSessionId, "resolved");
});

for (const result of [null, {}, { session: null }, { session: { id: 42 } }, { session: { id: "  " } }]) {
  test(`malformed resolved session does not activate: ${JSON.stringify(result)}`, async t => {
    const f = await fixture(t, { invoke: async () => result });
    f.panel.gesture();
    assert.deepEqual(await f.panel.bridge.invoke("open"), result);
    assert.deepEqual(f.navigation, []);
  });
}

test("failed session/open and session/create never reveal", async t => {
  const failure = new Error("session missing");
  const f = await fixture(t, { invoke: async () => { throw failure; } });
  f.panel.gesture();
  await assert.rejects(f.panel.bridge.invoke("open"), /session missing/);
  assert.deepEqual(f.navigation, []);
  await deliverControlRendererEvent({ operationId: "session/create", source: "plugin", userGesture: true,
    event: { reason: "plugin.session" }, revealMainWindow: () => assert.fail("must not reveal"),
    onRevealError: () => assert.fail("must not fail"), send: event => f.navigation.push(event) });
  assert.deepEqual(f.navigation, [{ reason: "plugin.session" }]);
});

test("gesture tokens are host-issued, instance-bound, single activation and bounded without timers", async () => {
  let now = 0;
  const registry = new PluginUserGestures(() => now);
  const owner = {}, replacement = {};
  const token = registry.begin(owner);
  for (const invalid of [undefined, null, {}, "spoof"]) {
    assert.equal(registry.run(owner, invalid, () => registry.consume(owner)), false);
  }
  assert.equal(registry.run(replacement, token, () => registry.consume(replacement)), false);
  await registry.run(owner, token, async () => {
    await Promise.resolve();
    assert.equal(registry.current(owner), token);
    assert.equal(registry.consume(owner), true);
    assert.equal(registry.consume(owner), false);
  });
  const expired = registry.begin(owner);
  now += PLUGIN_USER_GESTURE_TTL_MS;
  assert.equal(registry.run(owner, expired, () => registry.consume(owner)), false);
  const ended = registry.begin(owner); registry.end(ended);
  assert.equal(registry.run(owner, ended, () => registry.consume(owner)), false);
  const revoked = registry.begin(owner); registry.revoke(owner);
  assert.equal(registry.run(owner, revoked, () => registry.consume(owner)), false);
  const disposed = registry.begin(owner); owner.disposing = true;
  assert.equal(registry.run(owner, disposed, () => registry.consume(owner)), false);
  assert.equal(registry.begin(owner), undefined);
  const oldest = registry.begin(replacement);
  for (let i = 0; i < MAX_PLUGIN_USER_GESTURES; i++) registry.begin(replacement);
  assert.equal(registry.run(replacement, oldest, () => registry.consume(replacement)), false);
});

test("a real tool cannot borrow a live panel token while both callbacks are pending", async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let f;
  f = await fixture(t, {
    invoke: async channel => {
      if (channel === "session/create") { started.resolve(); await gate.promise; }
      return { session: { id: "resolved" } };
    },
    modifyChildMessage: message => {
      if (message.t === "call" && message.invocationId) {
        message.userGestureToken = f.wire.find(item => item.method === "panel.invoke").userGestureToken;
      }
    },
  });
  f.panel.gesture();
  const panel = f.panel.bridge.invoke("hold");
  await started.promise;
  await f.runtime.getTools().find(tool => tool.name === "open").execute({}, { sessionId: "tool", turnId: "turn" });
  assert.notEqual(f.calls[1].userGesture, true);
  assert.equal(f.calls[1].pluginContext.sessionId, "tool");
  assert.ok(f.wire.find(message => message.api === "desktop.invoke" && message.invocationId).userGestureToken);
  gate.resolve();
  await panel;
  assert.equal(f.calls[2].userGesture, true, "the tool cannot consume the panel's activation");
  assert.equal(f.navigation.filter(item => item === "reveal").length, 1);
});

for (const type of ["submit", "input", "change"]) test(`trusted ${type} without input cannot mint panel activation`, async t => {
  const state = gestureModule.createPluginUserGestureState(() => assert.fail("must not schedule activation"));
  state.observe({ type, isTrusted: true });
  assert.equal(state.active(), false);
  const f = await fixture(t);
  f.panel.gesture(true, type);
  await f.panel.bridge.invoke("open");
  assert.ok(f.navigation.every(item => item !== "reveal"));
});

for (const reload of [false, true]) for (const channel of ["desktop.invoke", "open"]) {
  test(`pending ${channel} survives ${reload ? "reload" : "unload"} for navigation but cannot reveal`, async t => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    const f = await fixture(t, { invoke: async () => { started.resolve(); await gate.promise; return { session: { id: "resolved" } }; } });
    const completed = f.completion();
    f.panel.gesture();
    const pending = Promise.allSettled([f.panel.bridge.invoke(channel, { operation: "session/open", args: ["s"] })]);
    await started.promise;
    await f.runtime.unload(f.id);
    if (reload) await f.reload();
    gate.resolve();
    await completed;
    await pending;
    assert.deepEqual(f.navigation, [{ reason: "plugin.session.open", selectSessionId: "resolved", projectPath: null }]);
  });
}

test("window creation cannot outlive the activation authority", async () => {
  const gate = Promise.withResolvers(), actions = [];
  let active = true;
  const { createApplicationLifecycle } = load("../electron/main/bootstrap/app-lifecycle.ts", {
    "../tray-sessions": await import("../electron/main/tray-sessions.ts"),
  });
  const lifecycle = createApplicationLifecycle({
    state: { mainWindow: { isDestroyed: () => false, isMinimized: () => true,
      restore: () => actions.push("restore"), show: () => actions.push("show"), focus: () => actions.push("focus") } },
    appState: { windowCreationPromise: gate.promise }, getHost: () => null, getRunningSessionIds: () => [], logger: { app() {} },
  });
  const event = { reason: "plugin.session.open", selectSessionId: "resolved" };
  const pending = deliverControlRendererEvent({ operationId: "session/open", source: "plugin", userGesture: true,
    isUserGestureActive: () => active, event, revealMainWindow: lifecycle.revealMainWindow,
    onRevealError: error => assert.fail(String(error)), send: value => actions.push(value) });
  active = false;
  gate.resolve();
  await pending;
  assert.deepEqual(actions, [event]);
  await lifecycle.revealMainWindow();
  assert.deepEqual(actions.slice(1), ["restore", "show", "focus"], "ordinary tray restore keeps its behavior");
});

test("reserved authority remains single-use and revocable through completion", () => {
  for (const reason of ["expiry", "settlement", "revocation", "disposal", "capacity"]) {
    let now = 0;
    const registry = new PluginUserGestures(() => now), owner = {};
    const token = registry.begin(owner);
    const active = registry.run(owner, token, () => {
      const check = registry.claim(owner);
      assert.equal(typeof check, "function");
      assert.equal(registry.claim(owner), undefined, "reserved token cannot be replayed");
      return check;
    });
    assert.equal(active(), true);
    now = PLUGIN_USER_GESTURE_TTL_MS - 1;
    assert.equal(active(), true);
    if (reason === "expiry") now++;
    if (reason === "settlement") registry.end(token);
    if (reason === "revocation") registry.revoke(owner);
    if (reason === "disposal") owner.disposing = true;
    if (reason === "capacity") for (let i = 0; i < MAX_PLUGIN_USER_GESTURES; i++) registry.begin({});
    assert.equal(active(), false, reason);
  }
});

test("event policy limits pointer and keyboard activation without trusting resulting form events", () => {
  for (const [event, expected] of [
    [{ type: "click" }, true], [{ type: "keydown", key: "Enter" }, true],
    [{ type: "keydown", key: "Escape" }, false], [{ type: "keyup", key: "Enter" }, false],
    [{ type: "mousedown" }, true], [{ type: "pointerdown", pointerType: "mouse" }, true],
    [{ type: "pointerdown", pointerType: "touch" }, false], [{ type: "pointerup", pointerType: "mouse" }, false],
    [{ type: "pointerup", pointerType: "touch" }, true], [{ type: "pointerup", pointerType: "pen" }, true],
    [{ type: "touchstart" }, false], [{ type: "touchend" }, true], [{ type: "focus" }, false],
  ]) {
    const state = gestureModule.createPluginUserGestureState(() => {});
    state.observe({ isTrusted: true, ...event });
    assert.equal(state.active(), expected, JSON.stringify(event));
  }
});
