import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserExecutableCandidates, edgeExecutable, startEdge } from "./fixtures/mobile-connection-browser.mjs";

test("Linux browser discovery includes installed Chrome and Chromium locations", () => {
  const candidates = browserExecutableCandidates("linux", {});
  assert.ok(candidates.includes("/usr/bin/google-chrome"));
  assert.ok(candidates.includes("/usr/bin/chromium"));
  assert.ok(candidates.every(candidate => candidate.startsWith("/")));
  assert.ok(candidates.indexOf("/usr/bin/google-chrome") < candidates.indexOf("/usr/bin/microsoft-edge"));
});

test("Linux browser discovery honors the runner Chrome configuration first", () => {
  const executable = "/opt/ci/browser/chrome";
  assert.equal(browserExecutableCandidates("linux", { CHROME_BIN: executable })[0], executable);
});

test("Windows browser discovery preserves configured Edge installation roots", () => {
  const candidates = browserExecutableCandidates("win32", {
    "PROGRAMFILES(X86)": "C:\\Custom Apps (x86)",
    PROGRAMFILES: "D:\\Custom Apps",
  });
  assert.deepEqual(candidates, [
    "C:\\Custom Apps (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "D:\\Custom Apps\\Microsoft\\Edge\\Application\\msedge.exe",
  ]);
});

test("explicit browser paths remain authoritative and missing paths fail clearly", async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-browser-path-"));
  try {
    const executable = join(directory, "fixture browser");
    await writeFile(executable, "fixture");
    assert.equal(await edgeExecutable(executable), executable);
    await assert.rejects(edgeExecutable(join(directory, "missing")), /use --edge <browser-path>/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("browser launch failures include the executable and child diagnostics", async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-browser-launch-"));
  try {
    // Node rejects browser flags, providing a real isolated startup failure.
    await assert.rejects(startEdge(process.execPath, join(directory, "profile")), error => {
      assert.ok(error.message.includes(process.execPath));
      assert.match(error.message, /--headless/);
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
