"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { windowsPowerShellHosts } = require("./powershell-hosts");

test("WGC captures its own occluded window without activating it, and rejects wrong ownership/minimization", {
  skip: process.platform !== "win32" || process.env.COMPUTER_USE_WGC_TEST !== "1"
    ? "requires Windows and COMPUTER_USE_WGC_TEST=1; creates only isolated test windows" : false,
}, () => {
  for (const host of windowsPowerShellHosts) {
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      path.join(__dirname, "wgc-native-fixture.ps1"), "-CaptureHost", host.executable],
    { windowsHide: true, encoding: "utf8", timeout: 30000, maxBuffer: 64000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${host.name}: ${run.stderr}`);
    const result = JSON.parse(run.stdout);
    assert.equal(result.capture.ok, true, `${host.name}: ${JSON.stringify(result)}`);
    assert.equal(result.capture.source, "wgc");
    assert.deepEqual(result.center, [0, 255, 0], "the image must contain the green target, never its magenta occluder");
    assert.equal(result.wrong_owner, "target_mismatch");
    assert.equal(result.minimized, "window_minimized");
    assert.equal(result.foreground_unchanged, true);
  }
});
