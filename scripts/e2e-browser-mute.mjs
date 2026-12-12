#!/usr/bin/env node
// Production chrome, IPC, runtime and guest lifecycle in an isolated Electron profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
const directory = await mkdtemp(join(tmpdir(), "asterdesk-browser-mute-"));
await mkdir(join(directory, "main"));
await mkdir(join(directory, "preload"));
const common = { bundle: true, absWorkingDir: desktop, logLevel: "silent",
  nodePaths: [join(desktop, "node_modules"), join(root, "node_modules")] };
await build({ ...common, entryPoints: [join(desktop, "test/fixtures/browser-mute-electron.mjs")],
  outfile: join(directory, "main/main.cjs"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...common, entryPoints: [join(desktop, "electron/preload/plugin-panel.ts")],
  outfile: join(directory, "preload/plugin-panel.js"), platform: "node", format: "cjs", external: ["electron"] });
await build({ ...common, entryPoints: [join(desktop, "test/fixtures/browser-mute-renderer.ts")],
  outfile: join(directory, "renderer.js"), platform: "browser", format: "esm" });
await writeFile(join(directory, "preload.cjs"), `const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('piDesktop',{workPanelGuestBackend:'webview',
invoke:(...args)=>ipcRenderer.invoke(...args),on:(channel,listener)=>{const fn=(_e,data)=>listener(data);ipcRenderer.on(channel,fn);return()=>ipcRenderer.removeListener(channel,fn)}});`);
await writeFile(join(directory, "index.html"), '<!doctype html><meta charset="utf-8"><script type="module" src="renderer.js"></script>');
const backend = process.env.ASTERDESK_WORK_PANEL_BACKEND === "native" ? "native" : "webview";
const env = { ...process.env, ASTERDESK_WORK_PANEL_BACKEND: backend };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(resolveElectronBinary(root).electronBinary, [join(directory, "main/main.cjs"), directory, root],
  { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let logs = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { logs = (logs + data).slice(-20000); });
const watchdog = setTimeout(() => child.kill(), 55000);
let code;
try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }); }
finally { clearTimeout(watchdog); await writeFile(join(directory, "electron.log"), logs); console.log(`Browser mute (${backend}) artifacts: ${directory}`); }
let report;
try { report = JSON.parse(await readFile(join(directory, "result.json"), "utf8")); }
catch { throw new Error(`Browser mute fixture produced no report (exit ${code}): ${logs}`); }
console.log(JSON.stringify(report, null, 2));
assert.equal(code, 0, report.error || logs);
assert.ok(report.checks.length >= 14);
