import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [dirname(require.resolve("vite"))] }));

test("sandboxed isolated preload accepts real input, not requestSubmit or synthetic events", {
  timeout: 60_000,
  skip: process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async () => {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "panel-gesture-electron-"));
  try {
    await build({ entryPoints: [fileURLToPath(new URL("../electron/preload/plugin-panel.ts", import.meta.url))],
      outfile: join(directory, "preload.cjs"), bundle: true, platform: "node", format: "cjs", external: ["electron"] });
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    execFileSync(require("electron"), [fileURLToPath(new URL("./fixtures/plugin-user-gesture-electron.cjs", import.meta.url)), directory],
      { env, timeout: 45_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const report = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
    assert.equal(report.error, undefined, JSON.stringify(report));
    assert.equal(report.checks.length, 8);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
