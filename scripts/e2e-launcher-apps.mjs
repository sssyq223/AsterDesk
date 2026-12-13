#!/usr/bin/env node
// Isolated Electron renderer/API/IPC/catalog journey. OS reads and launches are
// fixtures; this never attaches to a running Desktop or opens a real application.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const artifacts = await mkdtemp(join(tmpdir(), "asterdesk-launcher-apps-"));
const common = {
  bundle: true, absWorkingDir: desktop, logLevel: "silent",
  alias: {
    "@asterdesk/shared/protocol": join(root, "packages/shared/src/protocol.ts"),
    "@asterdesk/shared": join(root, "packages/shared/src/index.ts"),
    "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"),
  },
  nodePaths: [join(desktop, "node_modules"), join(root, "node_modules")],
};
await build({
  ...common, entryPoints: [join(desktop, "test/fixtures/launcher-apps-renderer.tsx")],
  outfile: join(artifacts, "renderer.js"), platform: "browser", format: "esm", jsx: "automatic",
});
await build({
  ...common, entryPoints: [join(desktop, "electron/preload/index.ts")],
  outfile: join(artifacts, "preload.cjs"), platform: "node", format: "cjs", external: ["electron"],
});
await build({
  ...common, entryPoints: [join(desktop, "test/fixtures/launcher-apps-electron.ts")],
  outfile: join(artifacts, "main.cjs"), platform: "node", format: "cjs", external: ["electron"],
});
await writeFile(join(artifacts, "index.html"), '<!doctype html><meta charset="UTF-8"><title>Isolated launcher acceptance</title><link rel="stylesheet" href="renderer.css"><div id="root"></div><script type="module" src="renderer.js"></script>');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electronBinary, [join(artifacts, "main.cjs"), artifacts], {
  env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
});
let logs = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", data => { logs = (logs + data).slice(-16000); });
}
const watchdog = setTimeout(() => child.kill(), 55000);
let code;
try {
  code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
} finally {
  clearTimeout(watchdog);
  await writeFile(join(artifacts, "electron.log"), logs);
  console.log(`Launcher E2E artifacts: ${artifacts}`);
}
let report;
try { report = JSON.parse(await readFile(join(artifacts, "result.json"), "utf8")); }
catch { throw new Error(`Launcher fixture produced no report (exit ${code}): ${logs}`); }
console.log(JSON.stringify(report, null, 2));
assert.equal(code, 0, report.error || logs);
assert.ok(report.checks.length >= 17, "all launcher acceptance checks ran");
