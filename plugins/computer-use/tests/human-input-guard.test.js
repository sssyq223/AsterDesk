"use strict";
// Behaviour guards borrowed from the Codex CUA overlay contract:
//  1. human input invalidates the cached element tree,
//  2. a stop tells the model to stand down instead of retrying.
// No driver, no native process, no desktop input: the idle timer and dispatch
// are stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ComputerUseRuntime } = require("../runtime");

const ACTION_RESULT = {
  isError: false,
  content: [{ type: "text", text: "clicked" }],
  structuredContent: { ok: true, delivery: "sent" },
};

function makeRuntime(overrides = {}) {
  const runtime = Object.create(ComputerUseRuntime.prototype);
  Object.assign(runtime, {
    child: null,
    pending: new Map(),
    targets: new Map(),
    queue: Promise.resolve(),
    status: "stopped",
    lastError: "",
    stderrTail: "",
    info: { version: null, exe: null },
    settings: {},
    stoppedByUser: false,
    lastFrame: null,
    _controlDepth: 0,
    _bannerHideTimer: null,
    _sessionEpoch: 0,
    _imageVersion: 0,
    _treeVersion: 0,
    _observationId: 0,
    _observationRevision: 0,
    _lastActionAt: 0,
    _lastUserInputAt: 0,
    lastInterrupt: null,
    _idleProbe: undefined,
    banner: { active: false, stop() {} },
  });
  // Keep snapshot() off the real driver discovery path.
  runtime._probeDriver = () => ({ installed: false, path: null, version: null, mcpCommand: null, mcpArgs: [] });
  runtime._probeInstall = () => null;
  runtime.ensureRunning = async () => {};
  runtime.beginControl = () => {};
  runtime.endControl = () => {};
  runtime._rememberFrame = () => {};
  runtime._killChild = () => {};
  Object.assign(runtime, overrides);
  return runtime;
}

test("human input after an action invalidates the cached element index", () => {
  // Two seconds since the OS last saw input, while our own action was 20s ago:
  // the newest input is newer than the action, so the tree cannot be trusted.
  const idle = 2;
  const runtime = makeRuntime({
    _systemIdleMs: () => idle * 1000,
    _lastActionAt: Date.now() - 20_000,
  });
  assert.equal(runtime._userInputSinceAction(), true);

  const result = runtime._noteUserInput("Notepad");
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "stale_tree");
  assert.equal(result.structuredContent.delivery, "not_sent");
  assert.equal(result.structuredContent.user_input_detected, true);
  assert.match(String(result.content[0].text), /user input was detected/);
  // The guard re-arms only after a fresh observation.
  assert.equal(runtime._lastActionAt, 0);
});

test("our own injected input inside the grace window is not treated as human input", () => {
  const runtime = makeRuntime({
    _systemIdleMs: () => 0,
    _lastActionAt: Date.now() - 200,
  });
  assert.equal(runtime._userInputSinceAction(), false);
});

test("an idle machine after our action is not treated as human input", () => {
  const runtime = makeRuntime({
    _systemIdleMs: () => 120_000,
    _lastActionAt: Date.now() - 5_000,
  });
  assert.equal(runtime._userInputSinceAction(), false);
});

test("no recorded action means the guard stays quiet", () => {
  const runtime = makeRuntime({ _systemIdleMs: () => 0 });
  assert.equal(runtime._userInputSinceAction(), false);
});

test("a missing idle timer disables the guard instead of blocking actions", () => {
  const runtime = makeRuntime({ _systemIdleMs: () => null, _lastActionAt: Date.now() - 60_000 });
  assert.equal(runtime._userInputSinceAction(), false);
  assert.equal(runtime.snapshot().userInputGuard, "unavailable");
});

test("stop records the interruption and returns a stand-down directive", async () => {
  const runtime = makeRuntime({ _systemIdleMs: () => 600_000 });
  runtime.stop("interrupted by escape");

  assert.equal(runtime.stoppedByUser, true);
  assert.equal(runtime.status, "stopped");
  assert.equal(runtime.lastInterrupt.source, "escape");

  const result = await runtime.callTool("click", { app: "Notepad", x: 10, y: 10 });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, "stopped_by_user");
  assert.equal(result.structuredContent.do_not_retry, true);
  assert.equal(result.structuredContent.retry_safe, false);
  assert.match(String(result.content[0].text), /不要再调用/);
  assert.deepEqual(result.structuredContent.interruption, runtime.lastInterrupt);
});

test("a panel stop is recorded separately from the physical escape key", () => {
  const runtime = makeRuntime();
  runtime.stop("closed from panel");
  assert.equal(runtime.lastInterrupt.source, "panel");
});

test("starting again after a stop clears the stand-down directive", async () => {
  const runtime = makeRuntime();
  runtime.stop("closed from panel");
  // The fixture stubs ensureRunning out; this case exercises the real one.
  runtime.ensureRunning = ComputerUseRuntime.prototype.ensureRunning;
  runtime.start = async () => { runtime.status = "running"; };
  runtime.stoppedByUser = false;
  await runtime.ensureRunning();
  assert.equal(runtime.status, "running");
});

test("a wait interrupted by stop reports a cancelled wait, not a driver error", async () => {
  const runtime = makeRuntime({ _systemIdleMs: () => 600_000 });
  runtime.stop("interrupted by escape");
  const result = await runtime.callTool("get_app_state", {
    app: "Notepad",
    wait_for: { kind: "text_present", text: "Save" },
  });
  assert.equal(result.structuredContent.code, "stopped_by_user");
  assert.equal(result.structuredContent.wait.status, "cancelled");
});

test("snapshot exposes the guard state for the panel", () => {
  const runtime = makeRuntime({ _systemIdleMs: () => 5_000 });
  runtime.lastInterrupt = { at: "now", source: "escape", reason: "esc" };
  runtime._lastUserInputAt = 1_234;
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.userInputGuard, "active");
  assert.equal(snapshot.lastUserInputAt, 1_234);
  assert.deepEqual(snapshot.interruption, runtime.lastInterrupt);
});
