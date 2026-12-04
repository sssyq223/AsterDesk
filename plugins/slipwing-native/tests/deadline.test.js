"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlugin } = require("../main");
const flush = () => new Promise(resolve => setImmediate(resolve));
const settings = { cliPath: "C:/fixture/workflow.js", nodePath: "C:/fixture/node.exe" };
async function setup(t, options = {}) {
  const calls = [], tools = new Map();
  const runner = options.runner || {
    invoke: async request => { calls.push(request); return { ok: true, result: {}, exitCode: 0 }; },
    stop: async () => {}
  };
  const plugin = createPlugin({
    plugin: { getDataPath: async () => "C:/fixture/state", getSettings: options.getSettings || (async () => settings) },
    commands: { register: async () => {}, unregister: async () => {} },
    agent: { registerTool: async tool => tools.set(tool.name, tool), unregisterTool: async () => {} },
    ui: { openPanel: options.openPanel || (async () => {}) }
  }, { runner, prepareState: options.prepareState || (async () => {}) });
  await plugin.onLoad();
  t.after(() => plugin.onUnload());
  return { calls, plugin, state: () => plugin.onPanelInvoke("slipwing.state"),
    run: request => tools.get("run").execute(request, { mode: "agent", sessionId: "A" }) };
}
function clock(t) { t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 }); }

test("legacy 90s requests are capped below the host dispatch deadline", async t => {
  const s = await setup(t);
  assert.equal((await s.run({ script: "return 0;", timeout_ms: 90000 })).ok, true);
  assert.ok(s.calls[0].timeoutMs <= 40000, "leave time for tree cleanup and host reply");
});
test("background execution also deducts private-state preparation", async t => {
  clock(t);
  const s = await setup(t, { prepareState: async () => t.mock.timers.tick(12000) });
  assert.equal((await s.run({ script: "return 0;", timeout_ms: 90000 })).ok, true);
  assert.equal(s.calls[0].timeoutMs, 28000);
});
test("late approval gets only the remaining whole-call budget", async t => {
  clock(t);
  const s = await setup(t, { prepareState: async () => t.mock.timers.tick(5000) });
  const running = s.run({ script: "return 0;", allow_input: true, timeout_ms: 90000 });
  await flush();
  const { approval } = await s.state();
  assert.equal(approval.expiresAt, 30100);
  t.mock.timers.tick(24000);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" });
  assert.equal((await running).ok, true);
  assert.equal(s.calls[0].timeoutMs, 11000);
});
test("unanswered approval expires before host timeout without panel traffic", async t => {
  clock(t);
  const s = await setup(t);
  const running = s.run({ script: "return 0;", allow_input: true, timeout_ms: 90000 });
  await flush();
  const { approval } = await s.state();
  t.mock.timers.tick(25001);
  await flush();
  assert.equal((await s.state()).approval, null);
  assert.equal((await running).code, "APPROVAL_EXPIRED");
  assert.equal(s.calls.length, 0);
  assert.equal((await s.state()).active, false);
  await assert.rejects(s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" }));
});
test("stalled settings end on budget; late completion never launches", async t => {
  clock(t);
  let release;
  const s = await setup(t, { getSettings: () => new Promise(resolve => { release = resolve; }) });
  const running = s.run({ script: "return 0;", timeout_ms: 90000 });
  await flush();
  t.mock.timers.tick(40000);
  await flush();
  assert.equal((await s.state()).active, false);
  assert.equal((await running).code, "TIMEOUT");
  release(settings); await flush();
  assert.equal(s.calls.length, 0);
  assert.equal((await s.state()).stopped, true);
});
test("deadline cancels preparation before any approval or process", async t => {
  clock(t);
  let cancelled = false;
  const s = await setup(t, { prepareState: (_dir, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { cancelled = true; reject(Object.assign(new Error("cancelled"), { code: "ABORTED" })); }, { once: true });
  }) });
  const running = s.run({ script: "return 0;", allow_input: true, timeout_ms: 90000 });
  await flush(); t.mock.timers.tick(40000);
  assert.equal((await running).code, "TIMEOUT");
  assert.equal(cancelled, true);
  assert.equal(s.calls.length, 0);
  assert.equal((await s.state()).approval, null);
});
test("deadline joins native cancellation before releasing the slot", async t => {
  clock(t);
  let finishCleanup, aborted = false;
  const runner = { stop: async () => {}, invoke: (_request, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      finishCleanup = () => reject(Object.assign(new Error("cancelled"), { code: "ABORTED", partialOutput: "native evidence" }));
    }, { once: true });
  }) };
  const s = await setup(t, { runner });
  const running = s.run({ script: "return 0;", timeout_ms: 90000 });
  await flush(); t.mock.timers.tick(40000); await flush();
  assert.equal(aborted, true);
  assert.equal((await s.state()).active, true);
  assert.equal((await s.run({ script: "return 0;" })).code, "BUSY");
  finishCleanup();
  const result = await running;
  assert.equal(result.code, "TIMEOUT");
  assert.equal(result.partialOutput, "native evidence");
  const state = await s.state();
  assert.equal(state.active, false); assert.equal(state.stopped, true); assert.equal(state.lastCode, "TIMEOUT");
});
test("timeout after approval cancels a stalled settings recheck", async t => {
  clock(t);
  let reads = 0, release;
  const s = await setup(t, { getSettings: async () => {
    if (++reads === 2) await new Promise(resolve => { release = resolve; });
    return settings;
  } });
  const running = s.run({ script: "return 0;", allow_input: true });
  await flush(); const { approval } = await s.state();
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" });
  await flush(); t.mock.timers.tick(40000); await flush();
  assert.equal((await s.state()).active, false);
  assert.equal((await running).code, "TIMEOUT");
  release(); await flush(); assert.equal(s.calls.length, 0);
});
test("native read failure leaves an idle error state", async t => {
  const runner = { stop: async () => {}, invoke: async () => ({ ok: false, result: { code: "PAGE_NOT_READY" }, exitCode: 1 }) };
  const s = await setup(t, { runner });
  assert.equal((await s.run({ script: "return 0;" })).ok, false);
  const state = await s.state();
  assert.equal(state.active, false); assert.equal(state.lastCode, "NATIVE_ERROR");
});

test("late approval without five seconds for execution dispatches nothing", async t => {
  clock(t);
  const s = await setup(t, { prepareState: async () => t.mock.timers.tick(12000) });
  const running = s.run({ script: "return 0;", allow_input: true });
  await flush(); const { approval } = await s.state();
  t.mock.timers.tick(24500);
  await s.plugin.onPanelInvoke("slipwing.grant", { id: approval.id, kind: "input" });
  assert.equal((await running).code, "APPROVAL_EXPIRED"); assert.equal(s.calls.length, 0);
});
test("timeout during error cleanup preserves root cause and kill evidence", async t => {
  clock(t);
  const runner = { stop: async () => {}, invoke: async () => {
    t.mock.timers.tick(40000);
    throw Object.assign(new Error("output pipe failed"), { code: "IO_ERROR", details: { cleanup: "TREE_KILL_UNCONFIRMED", cleanupReason: "ETIMEDOUT" } });
  } };
  const s = await setup(t, { runner });
  const result = await s.run({ script: "return 0;" });
  assert.equal(result.code, "IO_ERROR");assert.equal(result.deadlineExpired, true);
  assert.equal(result.cleanup, "TREE_KILL_UNCONFIRMED");assert.equal((await s.state()).stopped, true);
});
test("completed native output remains available when temporary cleanup fails", async t => {
  const runner = { stop: async () => {}, invoke: async () => {
    runner.lastCleanupError = new Error("temporary cleanup failed");
    return { ok: true, exitCode: 0, result: { delivered: true } };
  } };
  const s = await setup(t, { runner });
  const result = await s.run({ script: "return 0;" });
  assert.equal(result.code, "CLEANUP_FAILED");assert.equal(result.nativeResult.result.delivered, true);
  assert.match(result.cleanupError, /temporary/);assert.equal((await s.state()).stopped, true);
});
test("caller abort also retains the slot until native cleanup finishes", async t => {
  let finishCleanup;
  const controller = new AbortController();
  const runner = { stop: async () => {}, invoke: (_r, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { finishCleanup = () => reject(Object.assign(new Error("cancelled"), { code: "ABORTED" })); }, { once: true });
  }) };
  const s = await setup(t, { runner });
  const running = s.plugin.execute("run", { script: "return 0;" }, { mode: "agent", signal: controller.signal });
  await flush(); controller.abort(); await flush();
  assert.equal((await s.state()).active, true);finishCleanup();await running;
  assert.equal((await s.state()).active, false);assert.equal((await s.state()).stopped, true);
});

test("stalled approval window opening cannot exceed the call deadline", async t => {
  clock(t);
  let release;
  const s = await setup(t, { openPanel: () => new Promise(resolve => { release = resolve; }) });
  const running = s.run({ script: "return 0;", allow_input: true });
  await flush(); t.mock.timers.tick(25001); await flush();
  assert.equal((await running).code, "APPROVAL_EXPIRED");
  const state = await s.state(); assert.equal(state.active, false); assert.equal(state.approval, null);
  release(); await flush(); assert.equal(s.calls.length, 0);
});
