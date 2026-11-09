// Routing: which of the three routes serves an action.
//
// The order is a claim ("protocol is more reliable than pixels") and a claim can be
// wrong, so these tests pin the *declines* as hard as the acceptances. A decline is
// cheap; a wrong reroute silently changes what the caller asked for.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const route = require("../route-protocol");

function fakeInstall(files, exeName = "app.exe") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-route-"));
  const exe = path.join(dir, exeName);
  fs.writeFileSync(exe, "");
  for (const file of files) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  return exe;
}

const cef = () => fakeInstall(["libcef.dll"], "cloudmusic.exe");
const native = () => fakeInstall(["user32.dll"], "notepad.exe");

test.beforeEach(() => route._resetPortCache());

test("the channel can be switched off entirely", async () => {
  const decision = await route.plan("click", { element_name: "播放" }, { executable_path: cef() }, { env: { OCU_CDP: "0" } });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "channel_disabled");
});

test("actions the channel cannot express are declined, not attempted", async () => {
  for (const action of ["scroll", "drag", "get_app_state", "list_windows", "launch_app"]) {
    const decision = await route.plan(action, {}, { executable_path: cef() }, { env: {} });
    assert.equal(decision.route, "fallback");
    assert.match(decision.reason, /not_protocol_action/);
  }
});

test("an explicit coordinate is never reinterpreted as an element", async () => {
  const decision = await route.plan("click", { x: 100, y: 200 }, { executable_path: cef() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "explicit_coordinates");
});

test("a right click keeps its pixel behaviour", async () => {
  const decision = await route.plan("click", { element_name: "播放", mouse_button: "right" }, { executable_path: cef() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "right_click");
});

test("a non-Chromium app is declined immediately, with no probing", async () => {
  const decision = await route.plan("click", { element_name: "OK" }, { executable_path: native() }, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.match(decision.reason, /not_chromium/);
  assert.equal(decision.port, undefined, "no port was even computed");
});

test("an unknown executable path is declined rather than guessed", async () => {
  const decision = await route.plan("click", { element_name: "OK" }, {}, { env: {} });
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "unknown_executable");
});

test("a Chromium app with a closed port declines and explains how to open it", async () => {
  const decision = await route.plan("click", { element_name: "播放" }, { executable_path: cef() },
    { env: { OCU_CDP_PORT: "1" } }); // nothing listens on port 1
  assert.equal(decision.route, "fallback");
  assert.equal(decision.reason, "port_closed");
  assert.equal(decision.engine, "cef");
  assert.match(decision.hint, /<port>/);
  assert.equal(decision.restart, "restart", "a music player may be restarted without asking");
});

test("exeOf reads whichever field the runtime filled in", () => {
  assert.equal(route.exeOf({ executable_path: "C:\\a\\app.exe" }), "C:\\a\\app.exe");
  assert.equal(route.exeOf({ process_path: "C:\\b\\app.exe" }), "C:\\b\\app.exe");
  assert.equal(route.exeOf({ path: "C:\\c\\app.exe" }), "C:\\c\\app.exe");
  assert.equal(route.exeOf({ executable_path: "cloudmusic" }), "", "a bare process name is not a path");
  assert.equal(route.exeOf(null), "");
});

test("the port probe is cached so a closed port is not re-probed per action", async () => {
  const exe = cef();
  const first = await route.portFor(exe, { env: {}, now: 1000 });
  const second = await route.portFor(exe, { env: {}, now: 1000 + route.PROBE_CACHE_MS - 1 });
  assert.equal(first.port, route.DEFAULT_PORT);
  assert.deepEqual(second, first);

  const after = await route.portFor(exe, { env: {}, now: 1000 + route.PROBE_CACHE_MS + 1 });
  assert.equal(after.port, route.DEFAULT_PORT);
});

test("an explicit port override wins over the default", async () => {
  const result = await route.portFor(cef(), { env: { OCU_CDP_PORT: "9333" } });
  assert.deepEqual(result, { port: 9333, source: "env" });
});

test("perform never throws, even when the session cannot be opened", async () => {
  const result = await route.perform("click", { element_name: "x" }, {
    page: { webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/x" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.route, "protocol");
  assert.ok(result.code, "a failure always carries a reason the caller can log");
});

test("perform refuses an action it does not implement instead of pretending", async () => {
  const result = await route.perform("drag", {}, { page: { webSocketDebuggerUrl: "ws://127.0.0.1:1/x" } });
  assert.equal(result.ok, false);
  assert.equal(result.code, "unsupported_action");
});

test("the enabled flag treats only an explicit 0 as off", () => {
  assert.equal(route.enabled({ OCU_CDP: "0" }), false);
  assert.equal(route.enabled({ OCU_CDP: "false" }), true, "only 0 disables it");
  assert.equal(route.enabled({}), true);
});
