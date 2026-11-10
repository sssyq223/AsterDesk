"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { windowsPowerShellHosts } = require("./powershell-hosts");

test("native editing chords reach an owned editor once and preserve its selection", {
  skip: process.platform !== "win32" || process.env.COMPUTER_USE_NATIVE_EDIT_TEST !== "1"
    ? "requires Windows and COMPUTER_USE_NATIVE_EDIT_TEST=1; creates only its own test window" : false,
}, () => {
  for (const host of windowsPowerShellHosts) {
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      path.join(__dirname, "editing-native-fixture.ps1"), "-KeyHost", host.executable], {
      windowsHide: true, encoding: "utf8", timeout: 60000, maxBuffer: 64000,
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, `${host.name}: ${run.stderr}`);
    assert.deepEqual(JSON.parse(run.stdout), { saves: 1, selection: "three", text: "one\r\ntwo\r\nthree" });
  }
});
