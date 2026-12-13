#!/usr/bin/env node
// Offline React/preload/IPC/Rust/SQLite journey in a fresh profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const directory = await mkdtemp(join(tmpdir(), "asterdesk-fast-mode-"));
const hostBinary = resolve(process.env.ASTERDESK_HOST_BIN || join(
  process.env.CARGO_TARGET_DIR || join(root, "target"), "debug",
  `asterdesk-host-core${process.platform === "win32" ? ".exe" : ""}`,
));
await access(hostBinary);
const common = {
  bundle: true, absWorkingDir: desktop, logLevel: "silent",
  alias: {
    "@asterdesk/shared/protocol": join(root, "packages/shared/src/protocol.ts"),
    "@asterdesk/shared": join(root, "packages/shared/src/index.ts"),
    "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"),
  },
  nodePaths: [join(desktop, "node_modules"), join(root, "node_modules")],
};
await build({ ...common, entryPoints: [join(desktop, "test/fixtures/fast-mode-renderer.tsx")],
  outfile: join(directory, "renderer.js"), platform: "browser", format: "esm", jsx: "automatic" });
await build({ ...common, entryPoints: [join(desktop, "electron/preload/index.ts")],
  outfile: join(directory, "preload.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...common, entryPoints: [join(desktop, "test/fixtures/fast-mode-electron.mjs")],
  outfile: join(directory, "main.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await writeFile(join(directory, "index.html"), '<!doctype html><meta charset="UTF-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(resolveElectronBinary(root).electronBinary, [join(directory, "main.cjs"), directory, hostBinary],
  { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs = (logs + data).slice(-16000); });
const watchdog = setTimeout(() => child.kill(), 55000);
let code;
try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }); }
finally { clearTimeout(watchdog); await writeFile(join(directory, "electron.log"), logs); console.log(`Fast mode artifacts: ${directory}`); }
let report;
try { report = JSON.parse(await readFile(join(directory, "result.json"), "utf8")); }
catch { throw new Error(`Fast fixture produced no report (exit ${code}): ${logs}`); }
console.log(JSON.stringify(report, null, 2));
assert.equal(code, 0, report.error || logs);
assert.ok(report.checks.length >= 10);
