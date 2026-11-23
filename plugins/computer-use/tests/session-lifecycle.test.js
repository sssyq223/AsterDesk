"use strict";
// Fake EventEmitter children only. Never spawns cua-driver or injects input.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const sourcePath = path.join(__dirname, "..", "runtime.js");

function fixture() {
  const children = [];
  const initializers = [];
  const sandbox = {
    module: { exports: {} }, Buffer, console, setTimeout, clearTimeout, setInterval, clearInterval,
    __dirname: path.dirname(sourcePath), process: { platform: "win32", env: {} },
    require(name) {
      if (name === "./powershell") return { resolvePowerShell: () => "powershell.exe" };
      if (name === "node:child_process") return {
        spawn() {
          const child = new EventEmitter();
          child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
          child.stdout.setEncoding = child.stderr.setEncoding = () => {};
          child.stdin = { write() {}, end() {} };
          child.kill = () => { child.killed = true; };
          children.push(child);
          return child;
        },
        spawnSync() { throw new Error("Native calls forbidden in lifecycle tests"); },
      };
      if (name === "./overlay") return { ControlBanner: class {} };
      if (name === "./cua") return {};
      if (name === "./policy") return require("../policy");
      if (name === "./app-catalog") return require("../app-catalog");
      if (name === "./native-cache") return require("../native-cache");
      if (name === "./window-capture") return { ...require("../window-capture"), captureWindow: async () => ({ ok: false, source: "wgc", error: "fixture_unavailable" }) };
      if (name === "./route-protocol") return require("../route-protocol");
      if (name === "./tree-query") return require("../tree-query");
      if (name === "./cursor-theme") return require("../cursor-theme");
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(sourcePath, "utf8"), sandbox, { filename: sourcePath });
  const runtime = Object.create(sandbox.module.exports.ComputerUseRuntime.prototype);
  Object.assign(runtime, { targets: new Map(), pending: new Map(), settings: {}, info: {}, nextId: 1,
    status: "stopped", stoppedByUser: false, _starting: null, _nativeMenuContext: null,
    queue: Promise.resolve(), banner: { stop() {} } });
  runtime.binaryPath = () => ({ mcpCommand: "C:\\fake\\driver.exe", mcpArgs: [] });
  runtime._childEnv = () => ({});
  runtime._cua = async () => ({});
  runtime._configureCursorStyle = async () => {};
  runtime._rpcUnlocked = () => new Promise((resolve, reject) => initializers.push({ resolve, reject }));
  return { runtime, children, initializers };
}

test("startup uses the newest palette if appearance changes while compiling", async () => {
  const f = fixture(); let builds = 0;
  f.runtime.cursorTheme = { id: "old", async prepare() {
    builds++; const id = this.id; this.id = "new"; return id;
  } };
  const starting = f.runtime.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 2); assert.equal(f.runtime._cursorThemeId, "new");
  f.initializers[0].resolve({}); await starting;
  f.runtime.stop("test complete");
});

test("stopping during theme compilation prevents the pending driver spawn", async () => {
  const f = fixture(); let complete;
  f.runtime.cursorTheme = { id: "theme", prepare: () => new Promise(resolve => { complete = resolve; }) };
  const starting = f.runtime.start();
  f.runtime.stop("test stop"); complete("theme");
  await assert.rejects(starting, /cancelled/);
  assert.equal(f.children.length, 0);
});

test("old child stdout and stderr cannot reach a replacement session", async () => {
  const f = fixture();
  const first = f.runtime.start();
  f.initializers[0].resolve({}); await first;
  const old = f.children[0];
  f.runtime.stop("test stop");
  const second = f.runtime.start();
  f.initializers[1].resolve({}); await second;
  const received = [];
  f.runtime._onStdout = chunk => received.push(chunk);
  f.runtime.stderrTail = "current";
  old.stdout.emit("data", "old response");
  old.stderr.emit("data", "old error");
  f.children[1].stdout.emit("data", "new response");
  assert.deepEqual(received, ["new response"]);
  assert.equal(f.runtime.stderrTail, "current");
});

test("driver exit during an active task invalidates input but keeps the task indicator", async () => {
  const f = fixture();
  const r = f.runtime;
  r._controlDepth = 0;
  r._leaseSeq = 0;
  r.banner = { active: false, start() { this.active = true; }, stop() { this.active = false; } };
  const starting = r.start();
  f.initializers[0].resolve({});
  await starting;
  r.noteTurn({ sessionId: "s", turnId: "t" });
  r.beginControl("get_app_state");
  r.endControl();
  r.targets.set("test", { snapshot_actionable: true });
  try {
    f.children[0].emit("exit", 1);
    assert.equal(r.targets.size, 0);
    assert.equal(r.status, "error");
    assert.equal(r.banner.active, true);
    assert.equal(r._lease, null);
    r.banner.active = false;
    r._checkLease();
    assert.equal(r.banner.active, true, "indicator can recover while driver remains unavailable");
    r.handleTurnEnded({ sessionId: "s", turnId: "t", reason: "completed" });
    r._checkLease();
    assert.equal(r.banner.active, false);
    assert.equal(r._leaseTimer, null);
  } finally {
    r.stop("test cleanup", { source: "agent" });
  }
});

test("stop during startup allows immediate restart and old startup cannot kill the replacement", async () => {
  const f = fixture();
  const first = f.runtime.start();
  const firstRejected = assert.rejects(first, /cancelled or replaced/);
  f.runtime.stop("stop during startup");
  const second = f.runtime.start();
  assert.notEqual(first, second);
  assert.equal(f.children.length, 2);
  f.initializers[0].resolve({}); await firstRejected;
  assert.equal(f.runtime.child, f.children[1]);
  assert.equal(f.runtime._starting, second);
  assert.equal(f.runtime.stoppedByUser, false);
  assert.equal(f.children[1].killed, undefined);
  f.initializers[1].resolve({}); await second;
  assert.equal(f.runtime.status, "running");
  assert.equal(f.runtime._starting, null);
});

test("capture spanning teardown cannot repopulate a newer session's actionable tree", async () => {
  const f = fixture();
  f.runtime.targets.set("notepad", { app: "Notepad", pid: 42, window_id: 100 });
  let release;
  const started = new Promise(resolve => {
    f.runtime._cua = async () => { resolve(); return new Promise(done => { release = done; }); };
  });
  const capture = f.runtime._getAppState({ app: "Notepad", window_id: 100, include_screenshot: false });
  const rejected = assert.rejects(capture, error => error.code === "session_changed");
  await started;
  f.runtime._killChild();
  f.runtime._rememberTarget("Notepad", { app: "Notepad", pid: 43, window_id: 200, tree_actionable: true });
  f.runtime._nativeMenuContext = { pid: 43, window_id: 200 };
  release({ structuredContent: { snapshot_id: "stale", elements: [{ role: "Button", label: "Old", element_index: 1 }] } });
  await rejected;
  assert.equal(f.runtime.targets.get("notepad").window_id, 200);
  assert.equal(f.runtime.targets.get("notepad").tree_actionable, true);
  assert.equal(f.runtime._nativeMenuContext.window_id, 200);
});

test("driver session_ended refusal reopens the session once and retries the call", async () => {
  const f = fixture();
  delete f.runtime._cua; // expose the prototype's real _cua over the stubbed _rpcUnlocked
  const requests = [];
  f.runtime._rpcUnlocked = async (method, params) => {
    requests.push(params.name);
    if (requests.length === 1) return { isError: true, structuredContent: { status: "refused", refusal: { code: "session_ended", message: "ended" } } };
    if (params.name === "start_session") return { structuredContent: { ok: true } };
    return { structuredContent: { windows: [] } };
  };
  let invalidated = 0;
  f.runtime._invalidateTrees = () => { invalidated++; };
  const result = await f.runtime._cua("list_windows", {});
  assert.deepEqual(requests, ["list_windows", "start_session", "list_windows"]);
  assert.equal(result.structuredContent.session_recovered, true);
  assert.equal(invalidated, 1);
});

test("a second session_ended refusal is not retried again", async () => {
  const f = fixture();
  const refused = { isError: true, structuredContent: { status: "refused", refusal: { code: "session_ended" } } };
  delete f.runtime._cua;
  const requests = [];
  f.runtime._rpcUnlocked = async (method, params) => { requests.push(params.name); return refused; };
  f.runtime._invalidateTrees = () => {};
  const result = await f.runtime._cua("get_window_state", {});
  assert.deepEqual(requests, ["get_window_state", "start_session", "get_window_state"]);
  assert.equal(result.structuredContent.session_recovered, undefined);
});

test("structured tree schema compatibility retries only the refused read", async () => {
  const f = fixture();
  delete f.runtime._cua;
  const requests = [];
  f.runtime._rpcUnlocked = async (_method, params) => {
    requests.push(params);
    return params.arguments.tree_format
      ? { isError: true, content: [{ type: "text", text: "unknown field tree_format" }] }
      : { structuredContent: { snapshot_id: "s00000001", elements: [] } };
  };
  await f.runtime._cua("get_window_state", { pid: 42, window_id: 100 });
  await f.runtime._cua("get_window_state", { pid: 42, window_id: 100 });
  assert.equal(requests.length, 3);
  assert.equal(requests[0].arguments.tree_format, "elements");
  assert.equal(requests[1].arguments.tree_format, undefined);
  assert.equal(requests[2].arguments.tree_format, undefined);
});

test("structured tree adapter does not replay timeout or mutate screenshot-only reads", async () => {
  const f = fixture();
  delete f.runtime._cua;
  const requests = [];
  f.runtime._rpcUnlocked = async (_method, params) => {
    requests.push(params);
    return { isError: true, content: [{ type: "text", text: "UIA timeout" }] };
  };
  await f.runtime._cua("get_window_state", { pid: 42, window_id: 100 });
  await f.runtime._cua("get_window_state", { pid: 42, window_id: 100, include_accessibility_tree: false });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].arguments.tree_format, undefined);
});

test("recovered driver sessions clear pixel/tree state and do not replay input", async () => {
  const f = fixture();
  delete f.runtime._cua;
  f.runtime.targets.set("music", { snapshot_id: "s00000001", _driverImage: { width: 1280, height: 900 } });
  const names = [];
  f.runtime._rpcUnlocked = async (_method, params) => {
    names.push(params.name);
    return params.name === "start_session" ? {} : { isError: true, structuredContent: { refusal: { code: "session_ended" } } };
  };
  const result = await f.runtime._cua("click", { pid: 42, window_id: 100, x: 10, y: 10 });
  assert.equal(result.structuredContent.code, "observation_required");
  assert.equal(result.structuredContent.delivery, "not_sent");
  assert.deepEqual(names, ["click", "start_session"]);
  assert.equal(f.runtime.targets.size, 0);
});

test("token addressed input omits plugin-only legacy index and snapshot arguments", async () => {
  const f = fixture();
  delete f.runtime._cua;
  const sent = [];
  f.runtime._rpcUnlocked = async (_method, params) => { sent.push(params); return {}; };
  await f.runtime._cua("set_value", { pid: 42, window_id: 100, element_index: 29, snapshot_id: "s00000001", element_token: "s00000001:29", value: "search" });
  assert.equal(sent[0].arguments.element_token, "s00000001:29");
  assert.equal(sent[0].arguments.element_index, undefined);
  assert.equal(sent[0].arguments.snapshot_id, undefined);
  assert.equal(sent[0].arguments.value, "search");
});

test("session recovery never replays start_session itself or runs while stopped", async () => {
  const f = fixture();
  const refused = { isError: true, structuredContent: { status: "refused", refusal: { code: "session_ended" } } };
  delete f.runtime._cua;
  const requests = [];
  f.runtime._rpcUnlocked = async (method, params) => { requests.push(params.name); return refused; };
  f.runtime._invalidateTrees = () => {};
  const direct = await f.runtime._cua("start_session", {});
  assert.deepEqual(requests, ["start_session"]);
  assert.equal(direct.structuredContent.refusal.code, "session_ended");
  f.runtime.stoppedByUser = true;
  requests.length = 0;
  await f.runtime._cua("list_windows", {});
  assert.deepEqual(requests, ["list_windows"]);
});
