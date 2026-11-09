// Is this channel general, or built for one app?
//
// The honest answer needs two facts to be checked rather than asserted: that the
// detection works on real installs of several different Chromium hosts, and that it
// says "no" to apps that can never answer, so the router never waits on them.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classify, debugArgs, restartPolicy } = require("../chromium-app");

function fakeInstall(files, exeName = "app.exe") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocu-app-"));
  const exe = path.join(dir, exeName);
  fs.writeFileSync(exe, "");
  for (const file of files) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  return exe;
}

test("a CEF app is recognised by libcef.dll", () => {
  const exe = fakeInstall(["libcef.dll", "chrome_elf.dll", "icudtl.dat"]);
  const info = classify(exe);
  assert.equal(info.chromium, true);
  assert.equal(info.engine, "cef", "specific engines win over the generic Chromium marker");
  assert.equal(info.arg, "--remote-debugging-port");
  assert.equal(info.env, null);
});

test("an Electron app is recognised by its app.asar", () => {
  const exe = fakeInstall([path.join("resources", "app.asar"), "chrome_elf.dll"]);
  assert.equal(classify(exe).engine, "electron");
});

test("a WebView2 host is recognised and told the right variable", () => {
  const exe = fakeInstall(["msedgewebview2.exe"]);
  const info = classify(exe);
  assert.equal(info.engine, "webview2");
  assert.equal(info.env, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "a WebView2 host reads its browser arguments from the environment, not argv");
});

test("a plain Chromium browser is recognised by chrome_elf.dll alone", () => {
  const exe = fakeInstall(["chrome_elf.dll", "chrome_100_percent.pak"]);
  assert.equal(classify(exe).engine, "chromebased");
});

test("a native application is refused instead of guessed at", () => {
  const exe = fakeInstall(["app.dll"]);
  const info = classify(exe);
  assert.equal(info.chromium, false);
  assert.equal(info.reason, "no_chromium_marker");
});

test("a missing executable is refused without throwing", () => {
  assert.deepEqual(classify("C:\\does\\not\\exist\\app.exe"), { chromium: false, engine: null, reason: "exe_missing" });
  assert.deepEqual(classify(""), { chromium: false, engine: null, reason: "no_exe_path" });
  assert.deepEqual(classify(null), { chromium: false, engine: null, reason: "no_exe_path" });
});

test("debugArgs builds the port argument per engine", () => {
  const cef = debugArgs(fakeInstall(["libcef.dll"]), 9333);
  assert.deepEqual(cef, { ok: true, engine: "cef", env: null, arg: "--remote-debugging-port=9333" });

  const webview = debugArgs(fakeInstall(["msedgewebview2.exe"]), 9333);
  assert.equal(webview.ok, true);
  assert.equal(webview.env, "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");

  const native = debugArgs(fakeInstall(["nothing.dll"]), 9333);
  assert.equal(native.ok, false);
  assert.equal(native.code, "not_chromium");
});

test("every launch hint mentions the port placeholder, so nothing silently drops it", () => {
  for (const files of [["libcef.dll"], [path.join("resources", "app.asar")], ["msedgewebview2.exe"], ["chrome_elf.dll"]]) {
    const info = classify(fakeInstall(files));
    assert.match(info.launchHint, /<port>/);
  }

// Restarting to enable the channel is destructive exactly where unsaved work lives,
// so the decision is made per app and never as a blanket policy.

test("a music player may be restarted without asking", () => {
  const policy = restartPolicy(fakeInstall(["libcef.dll"], "cloudmusic.exe"));
  assert.equal(policy.action, "restart");
  assert.equal(policy.reason, "nothing_to_lose");
});

test("an editor is asked about, because a restart can lose open buffers", () => {
  for (const exe of ["Code.exe", "devenv.exe", "notepad++.exe", "WINWORD.exe"]) {
    const policy = restartPolicy(fakeInstall([path.join("resources", "app.asar")], exe));
    assert.equal(policy.action, "ask", `${exe} must not be restarted silently`);
    assert.equal(policy.reason, "unsaved_state");
  }
});

test("a browser is asked about, because a restart drops typed form state", () => {
  assert.equal(restartPolicy(fakeInstall(["chrome_elf.dll"], "chrome.exe")).action, "ask");
  assert.equal(restartPolicy(fakeInstall(["msedge_elf.dll"], "msedge.exe")).action, "ask");
});

test("a native app is never restarted for a channel it cannot have", () => {
  assert.equal(restartPolicy(fakeInstall(["user32.dll"], "notepad.exe")).action, "not_applicable");
});

test("the restart policy tolerates junk instead of throwing", () => {
  assert.equal(restartPolicy("").action, "not_applicable");
  assert.equal(restartPolicy(null).action, "not_applicable");
  assert.equal(restartPolicy("C:\\nope\\nope.exe").action, "not_applicable");
});
});
