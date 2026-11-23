const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const runtimePath = path.resolve(__dirname, "..", "runtime.js");
const source = fs.readFileSync(runtimePath, "utf8");

function runtime() {
  const calls = [];
  let actionResult = { content: [] };
  const sandbox = {
    module: { exports: {} }, exports: {}, Buffer, console, setTimeout, clearTimeout,
    __dirname: path.dirname(runtimePath), process: { platform: "win32", env: {} },
    require(name) {
      if (name === "./powershell") return { resolvePowerShell: () => "powershell.exe" };
      if (name === "node:child_process") return {
        spawn() { throw new Error("Unexpected spawn"); },
        spawnSync() { throw new Error("Unexpected native input"); },
      };
      if (name === "./overlay") return { ControlBanner: class {}, BANNER_TEXT: {} };
      if (name === "./cua") return { probe: () => ({}), doctor: () => ({}), installPreview: () => ({}) };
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
  vm.runInNewContext(source, sandbox, { filename: runtimePath });
  const instance = Object.create(sandbox.module.exports.ComputerUseRuntime.prototype);
  instance.targets = new Map();
  instance._sessionEpoch = 1;
  instance._invalidateTrees = () => {};
  instance._cua = async (name, payload) => {
    calls.push({ name, payload });
    if (name === "bring_to_front") return { content: [] };
    return actionResult;
  };
  return {
    calls,
    instance,
    setAction(next) { actionResult = next; },
    run: (name, args, opts) => instance._cuaAction(name, args, true, opts),
  };
}

const target = { pid: 42, window_id: 100 };
const backgroundUnavailable = {
  isError: true,
  structuredContent: { code: "background_unavailable" },
  content: [{ type: "text", text: "background occluded; foreground recommended" }],
};

test("a first background failure is not replayed", async () => {
  const r = runtime();
  r.setAction(backgroundUnavailable);
  await r.run("click", { ...target, x: 10, y: 10 });
  assert.equal(r.calls.filter((c) => c.name === "click").length, 1, "one delivery only");
  assert.equal(r.calls.filter((c) => c.name === "bring_to_front").length, 0, "no post-hoc promotion");
});

test("the failure promotes the next action on that window", async () => {
  const r = runtime();
  r.setAction(backgroundUnavailable);
  await r.run("click", { ...target, x: 10, y: 10 });
  r.setAction({ content: [] });
  await r.run("click", { ...target, x: 12, y: 10 });
  assert.deepEqual(r.calls.map((c) => c.name), ["click", "bring_to_front", "click"]);
  assert.equal(r.calls[2].payload.delivery_mode, "foreground");
});

test("promotion is scoped to the window that failed", async () => {
  const r = runtime();
  r.setAction(backgroundUnavailable);
  await r.run("click", { ...target, x: 10, y: 10 });
  r.setAction({ content: [] });
  await r.run("click", { pid: 42, window_id: 900, x: 10, y: 10 });
  assert.equal(r.calls.filter((c) => c.name === "bring_to_front").length, 0);
  assert.equal(r.calls.at(-1).payload.delivery_mode, "background");
});

test("a non-transport error does not promote anything", async () => {
  const r = runtime();
  r.setAction({ isError: true, content: [{ type: "text", text: "element not found" }] });
  await r.run("click", { ...target, x: 10, y: 10 });
  r.setAction({ content: [] });
  await r.run("click", { ...target, x: 10, y: 10 });
  assert.equal(r.calls.filter((c) => c.name === "bring_to_front").length, 0);
  assert.equal(r.calls.at(-1).payload.delivery_mode, "background");
});

test("an explicit foreground call keeps its own route reason", async () => {
  const r = runtime();
  r.setAction({ content: [] });
  const result = await r.run("click", { ...target, x: 1, y: 1 },
    { foreground: true, routeReason: "right_click_foreground" });
  assert.equal(result.structuredContent.route_reason, "right_click_foreground");
  assert.deepEqual(r.calls.map((c) => c.name), ["bring_to_front", "click"]);
});

test("a promoted call says so in its route reason", async () => {
  const r = runtime();
  r.setAction(backgroundUnavailable);
  await r.run("click", { ...target, x: 10, y: 10 });
  r.setAction({ content: [] });
  const result = await r.run("click", { ...target, x: 12, y: 10 });
  assert.equal(result.structuredContent.route_reason, "promoted_after_background_failure");
  assert.equal(result.structuredContent.delivery_mode, "foreground");
});

test("a stopped session never promotes or delivers", async () => {
  const r = runtime();
  r.setAction(backgroundUnavailable);
  await r.run("click", { ...target, x: 10, y: 10 });
  r.instance.stoppedByUser = true;
  const before = r.calls.length;
  const result = await r.run("click", { ...target, x: 12, y: 10 });
  assert.equal(r.calls.length, before, "nothing was sent");
  assert.equal(result.structuredContent.delivery, "not_sent");
});

test("routing a name never triggers the slow registry build", () => {
  const r = runtime();
  const seen = [];
  r.instance._catalog = (opts) => { seen.push(opts); return []; };
  r.instance.resolveLaunchTarget("网易云音乐");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].build, false);
  r.instance.resolveLaunchTarget("网易云音乐", { build: true });
  assert.equal(seen.at(-1).build, true);
  assert.ok(require("../app-catalog").peekCatalog, "peekCatalog is the non-blocking read");
});

test("window keys distinguish pid, window and app fallbacks", () => {
  const r = runtime();
  const key = (args) => r.instance._targetKey(args);
  assert.equal(key({ pid: 42, window_id: 100 }), "42:100");
  assert.equal(key({ pid: 42 }), "42:");
  assert.equal(key({ app: "Notepad" }), "app:notepad");
  assert.equal(key({}), "");
  assert.equal(key(null), "");
});
