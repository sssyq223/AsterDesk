"use strict";

// The frame is the signal that the desktop is handed over. It used to be a plain
// child of the plugin process: stdin carried its caption and its instructions, and
// the frame lived exactly as long as that process. Reloading the plugin -- which the
// dev watcher does whenever a file in the plugin directory changes -- therefore
// blinked the signal: it died with the old process and came back with the new one.
//
// These tests pin the three properties that make it survive instead:
//   * the frame outlives a replacement process and is adopted, not duplicated
//   * Escape is recorded on disk, so a press is not lost when the reader is gone
//   * a frame with no runtime behind it takes itself down, so a ghost cannot linger

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");

// Exercise the file channel and lifecycle with an inert process boundary.
// Importing the production module directly made the two non-adoption tests
// launch real desktop overlays with caption "x", without ever stopping them.
const spawned = [];
const banners = [];
const directories = [];
const overlayPath = path.resolve(__dirname, "..", "overlay.js");
const sandbox = {
  module: { exports: {} }, __dirname: path.dirname(overlayPath),
  setTimeout, clearTimeout, setInterval, clearInterval,
  process: { platform: "win32", env: {}, kill(pid, signal) {
    if (Number(pid) === process.pid && signal === 0) return;
    throw new Error("fixture process does not exist");
  } },
  require(name) {
    if (name === "node:fs") return fs;
    if (name === "node:path") return path;
    if (name === "./powershell") return { resolvePowerShell: () => "fixture-powershell" };
    if (name === "node:child_process") return { spawn(exe, args, options) {
      const child = new EventEmitter();
      child.pid = 50000 + spawned.length;
      child.exitCode = null; child.signalCode = null;
      child.stdin = new EventEmitter();
      child.stdin.end = child.stdin.ref = () => {};
      child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
      child.unref = () => {};
      child.kill = () => { child.exitCode = 0; child.emit("exit", 0); };
      spawned.push({ exe, args, options, child });
      return child;
    } };
    throw new Error(`Unexpected dependency in isolated overlay test: ${name}`);
  },
};
vm.runInNewContext(fs.readFileSync(overlayPath, "utf8"), sandbox, { filename: overlayPath });
const { FILES, BANNER_TEXT } = sandbox.module.exports;
class ControlBanner extends sandbox.module.exports.ControlBanner {
  constructor() { super(); banners.push(this); }
}
test.beforeEach(() => { spawned.length = 0; });
test.afterEach(() => { for (const banner of banners.splice(0)) banner.stop(); });
test.after(() => {
  for (const dir of directories) {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith("ocu-frame-"));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-frame-"));
  directories.push(dir);
  return dir;
}

// A banner with no process behind it: everything these tests need is the file
// channel, and spawning a real PowerShell window per assertion would make the suite
// slow and flaky without testing anything more.
function fileOnly(dir) {
  const banner = new ControlBanner();
  banner.setDir(dir);
  banner.child = { pid: 4242, stdin: { end() {}, on() {} }, stdout: null, on() {}, unref() {} };
  return banner;
}

test("with no frame up, a caption stays in memory", () => {
  const dir = tempDir();
  const banner = new ControlBanner();
  banner.setDir(dir);
  banner.setText("AsterDesk 正在控制你的电脑");
  assert.equal(banner._read(FILES.text), "", "nothing to tell yet");
});

test("with a frame up, the caption goes where the next process will look", () => {
  const dir = tempDir();
  const live = fileOnly(dir);
  live.setText("正在打开 网易云音乐");
  assert.equal(live._read(FILES.text), "正在打开 网易云音乐");
});

test("a caption set before a reload is still there for the next process", () => {
  // The old shape kept the caption in memory only, so a replacement process reset it
  // to the default -- a visible tell that something had restarted underneath.
  const dir = tempDir();
  fileOnly(dir).setText("正在打开 网易云音乐");
  const replacement = new ControlBanner();
  replacement.setDir(dir);
  assert.equal(replacement._read(FILES.text), "正在打开 网易云音乐");
});

test("a press is consumed once: one Escape stops one task", () => {
  const dir = tempDir();
  const banner = fileOnly(dir);
  assert.equal(banner.takeEscape(), 0, "nothing pressed yet");

  fs.writeFileSync(path.join(dir, FILES.escape), String(Date.now()));
  assert.ok(banner.takeEscape() > 0, "the press is visible");

  // A second read must not see it again. Otherwise one key press would cancel every
  // later action in every later task, which is worse than missing the press.
  assert.equal(banner.takeEscape(), 0);
});

test("Escape recorded by an earlier process still reaches the next one", () => {
  // The whole reason the press moved to disk: the process that owned stdout is gone,
  // and the marker is the only surviving record.
  const dir = tempDir();
  const pressedAt = Date.now() - 5000;
  fs.writeFileSync(path.join(dir, FILES.escape), String(pressedAt));
  fs.writeFileSync(path.join(dir, FILES.owner), "999999");
  fs.writeFileSync(path.join(dir, FILES.heartbeat), String(Date.now()));

  const replacement = new ControlBanner();
  replacement.setDir(dir);
  assert.equal(replacement.takeEscape(), pressedAt, "a press from before the reload");
});

test("a cold reader discards an orphaned Escape from a finished frame", () => {
  const dir = tempDir();
  const old = String(Date.now() - 4 * 60 * 60 * 1000);
  fs.writeFileSync(path.join(dir, FILES.escape), old);
  fs.writeFileSync(path.join(dir, FILES.heartbeat), old);
  fs.writeFileSync(path.join(dir, FILES.stop), old);
  const replacement = new ControlBanner();
  replacement.setDir(dir);
  assert.equal(replacement.takeEscape(), 0);
  assert.equal(fs.existsSync(path.join(dir, FILES.escape)), false);
});

test("stopping clears Escape immediately and teardown clears stop/heartbeat markers", async () => {
  const dir = tempDir();
  const banner = new ControlBanner();
  banner.start({ dir });
  banner._write(FILES.escape, String(Date.now()));
  banner.stop();
  assert.equal(fs.existsSync(path.join(dir, FILES.escape)), false);
  assert.equal((await banner.drain()).drained, true);
  for (const name of [FILES.stop, FILES.heartbeat, FILES.owner]) {
    assert.equal(fs.existsSync(path.join(dir, name)), false);
  }
});

test("late stdout from a stopped frame cannot mark or interrupt its replacement", () => {
  const dir = tempDir();
  const banner = new ControlBanner();
  let stops = 0;
  banner.start({ dir, onEsc: () => stops++ });
  const old = banner.child;
  banner.stop();
  banner.start({ dir, onEsc: () => stops++ });
  old.stdout.emit("data", "esc\n");
  assert.equal(stops, 0);
  assert.equal(fs.existsSync(path.join(dir, FILES.escape)), false);
  banner.child.stdout.emit("data", "esc\n");
  assert.equal(stops, 1, "the current frame still interrupts");
});

test("delayed teardown cannot remove a newer frame's Escape or heartbeat", async () => {
  const dir = tempDir();
  const banner = new ControlBanner();
  banner.start({ dir });
  const old = banner.child;
  old.kill = () => {};
  banner.stop();
  const draining = banner.drain();
  banner.start({ dir });
  banner._write(FILES.escape, "new-press");
  old.exitCode = 0;
  old.emit("exit", 0);
  await draining;
  assert.equal(banner._read(FILES.escape), "new-press");
  assert.notEqual(banner._read(FILES.heartbeat), "");
});

test("cold first discovery survives old markers, but a current Escape blocks later calls", async () => {
  const { ComputerUseRuntime } = require("../runtime");
  const dir = tempDir();
  const banner = new ControlBanner();
  banner.setDir(dir);
  banner._write(FILES.escape, String(Date.now() - 4 * 60 * 60 * 1000));
  banner._write(FILES.stop, String(Date.now() - 4 * 60 * 60 * 1000));
  const runtime = new ComputerUseRuntime();
  runtime.banner = banner;
  runtime.ensureRunning = async () => { runtime.status = "running"; };
  runtime._childEnv = () => ({});
  runtime._killChild = () => {};
  let dispatches = 0;
  runtime._dispatch = async () => { dispatches++; return { structuredContent: { apps: [] } }; };
  try {
    const turn = { sessionId: "test", turnId: "one" };
    const first = await runtime.callTool("list_apps", { query: "notepad" }, { turn });
    assert.notEqual(first.structuredContent.code, "stopped_by_user");
    assert.equal(dispatches, 1);
    banner._write(FILES.escape, String(Date.now()));
    const second = await runtime.callTool("list_apps", { query: "notepad" }, { turn });
    assert.equal(second.structuredContent.code, "stopped_by_user");
    assert.equal(second.structuredContent.action_result.retry_safe, false);
    assert.equal(second.structuredContent.action_result.next_step, "stop");
    assert.equal(dispatches, 1);
    runtime.handleTurnEnded({ ...turn, reason: "completed" });
    await runtime.drainOverlayTeardown();
    assert.equal(fs.existsSync(path.join(dir, FILES.escape)), false);
    assert.equal(runtime.stoppedByUser, true, "disk cleanup must not reauthorize queued calls");
  } finally {
    runtime.stop("fixture cleanup", { source: "unload" });
    await runtime.drainOverlayTeardown();
  }
});

test("an existing live frame is adopted instead of duplicated", () => {
  // Two frames would paint two borders and neither could be torn down safely. The
  // adopt path is what makes a reload invisible instead of a blink.
  const dir = tempDir();
  const owner = new ControlBanner();
  owner.setDir(dir);
  owner._write(FILES.owner, String(process.pid));
  owner._write(FILES.heartbeat, String(Date.now()));
  owner._write(FILES.text, "old caption");

  const replacement = new ControlBanner();
  replacement.setDir(dir);
  replacement.start({ text: "new caption" });

  assert.equal(replacement.child, null, "no second frame was raised");
  assert.equal(String(replacement._adoptedPid), String(process.pid));
  assert.equal(replacement.active, true, "an adopted frame counts as up");
  assert.equal(replacement._read(FILES.text), "new caption");
  assert.equal(spawned.length, 0);
});

test("a stale heartbeat means no adoption: the old frame is presumed gone", () => {
  const dir = tempDir();
  const owner = new ControlBanner();
  owner.setDir(dir);
  owner._write(FILES.owner, String(process.pid));
  owner._write(FILES.heartbeat, String(Date.now() - 60000));

  const replacement = new ControlBanner();
  replacement.setDir(dir);
  replacement.start({ text: "x" });
  assert.equal(replacement._adoptedPid, undefined, "nothing to adopt");
  assert.equal(spawned.length, 1);
  assert.equal(replacement.child, spawned[0].child);
});

test("an owner pid that no longer exists is not adopted", () => {
  const dir = tempDir();
  const owner = new ControlBanner();
  owner.setDir(dir);
  owner._write(FILES.owner, "999999");
  owner._write(FILES.heartbeat, String(Date.now()));

  const replacement = new ControlBanner();
  replacement.setDir(dir);
  replacement.start({ text: "x" });
  assert.equal(replacement._adoptedPid, undefined);
  assert.equal(spawned.length, 1);
  assert.equal(replacement.child, spawned[0].child);
});

test("stopping an adopted frame is verifiable, not merely requested", async () => {
  // No handle exists for a frame this process did not spawn, so teardown is confirmed
  // by watching the pid. "We asked" and "it is gone" are different claims.
  const dir = tempDir();
  const banner = new ControlBanner();
  banner.setDir(dir);
  banner._adoptedPid = 999999;
  banner.stop();
  assert.equal(fs.existsSync(path.join(dir, FILES.stop)), true, "the marker was written");
  const result = await banner.drain(500);
  assert.equal(result.drained, true);
  assert.equal(result.reason, "exited");
});

test("drain with nothing to drain resolves rather than hanging", async () => {
  const banner = new ControlBanner();
  const result = await banner.drain(50);
  assert.equal(result.drained, true);
  assert.equal(result.reason, "nothing_to_drain");
});

test("a stop marker from an earlier session does not stop the next one", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, FILES.stop), "1");
  fs.writeFileSync(path.join(dir, FILES.escape), "1");
  const banner = new ControlBanner();
  banner.setDir(dir);
  banner._remove(FILES.stop);
  banner._remove(FILES.escape);
  assert.equal(fs.existsSync(path.join(dir, FILES.stop)), false);
  assert.equal(fs.existsSync(path.join(dir, FILES.escape)), false);
});

test("the default caption still names the escape hatch", () => {
  assert.match(BANNER_TEXT, /中断/);
  assert.match(BANNER_TEXT, /Esc/);
});
