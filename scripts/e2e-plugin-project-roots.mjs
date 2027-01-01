import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Exercise the real runtime and utilityProcess transport without desktop bootstrap.
const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const { build } = createRequire(new URL("../packages/agent-runtime/package.json", import.meta.url))("esbuild");
const electron = process.env.ASTERDESK_TEST_ELECTRON_BINARY || require("electron");
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "project-roots-electron-"));
await symlink(fileURLToPath(new URL("../apps/desktop/node_modules", import.meta.url)), join(directory, "node_modules"), process.platform === "win32" ? "junction" : "dir");
const bundle = join(directory, "runtime.mjs");
await build({
  entryPoints: [fileURLToPath(new URL("../apps/desktop/electron/main/plugin-runtime.ts", import.meta.url))],
  outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external", target: "node24",
});
const fixture = join(directory, "fixture.cjs");
await copyFile(new URL("../apps/desktop/test/fixtures/plugin-project-roots-electron.cjs", import.meta.url), fixture);
const entry = fileURLToPath(new URL("../apps/desktop/electron/main/plugin-host-process.mjs", import.meta.url));
const env = { ...process.env, ASTERDESK_DATA_DIR: join(directory, "data") };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [fixture, bundle, directory, entry, "--no-first-run", "--disable-gpu"], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-16000); });
const timer = setTimeout(() => child.kill(), 30000);
const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }).finally(() => clearTimeout(timer));
assert.equal(code, 0, output);
const result = JSON.parse(await readFile(join(directory, "result.json"), "utf8"));
assert.equal(result.error, undefined);
assert.equal(result.checks.length, 9);
console.log(JSON.stringify({ ...result, artifactDirectory: directory }, null, 2));
