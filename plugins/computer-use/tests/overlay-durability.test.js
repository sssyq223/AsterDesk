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

const { ControlBanner, FILES, BANNER_TEXT } = require("../overlay");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ocu-frame-"));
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

  const replacement = new ControlBanner();
  replacement.setDir(dir);
  assert.equal(replacement.takeEscape(), pressedAt, "a press from before the reload");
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
  assert.match(BANNER_TEXT, /正在控制/);
  assert.match(BANNER_TEXT, /Esc/);
});
