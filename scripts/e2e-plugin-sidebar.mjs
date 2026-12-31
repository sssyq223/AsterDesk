#!/usr/bin/env node
/** Offline sidebar plugin journey. No desktop build, running host or installed plugin required. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
const { appDir, electronBinary } = resolveElectronBinary(root);
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const modules = join(appDir, "node_modules");
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "asterdesk-plugin-sidebar-"));
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/plugin-sidebar.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    alias: {
      "@asterdesk/shared": join(root, "packages/shared/src/index.ts"),
      "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(modules, "react"),
      "react-dom": join(modules, "react-dom"),
      i18next: join(modules, "i18next"),
      "react-i18next": join(modules, "react-i18next"),
    },
    nodePaths: [modules],
    plugins: [{
      name: "local-url-assets",
      setup(builder) {
        builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
          path: join(resolveDir, path.slice(0, -4)), namespace: "asset",
        }));
        builder.onLoad({ filter: /.*/, namespace: "asset" }, async ({ path }) => ({
          contents: await readFile(path), loader: "file",
        }));
      },
    }],
  });
  for (const file of ["chrome.css", "work-panel.css"]) {
    await writeFile(join(temp, file), await readFile(join(appDir, "src/styles", file)));
  }
  await writeFile(join(temp, "index.html"), `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'; style-src 'self' 'unsafe-inline'">
    <link rel="stylesheet" href="chrome.css"><link rel="stylesheet" href="work-panel.css">
    <body><script type="module" src="renderer.js"></script>`);
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  await win.loadFile(join(__dirname, "index.html"));
  const result = await win.webContents.executeJavaScript("globalThis.pluginSidebarProbe()");
  console.log("PLUGIN_SIDEBAR_PROBE " + JSON.stringify(result));
  app.quit();
}).catch(error => { console.error(error?.stack ?? error); app.exit(1); });
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [`--user-data-dir=${join(temp, "profile")}`, join(temp, "main.cjs")], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  }
  const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(code, 0, `Electron exited ${code}: ${output.slice(-6000)}`);
    const prefix = "PLUGIN_SIDEBAR_PROBE ";
    const line = output.split(/\r?\n/).find((line) => line.startsWith(prefix));
    assert(line, `No renderer result: ${output.slice(-2000)}`);
    assert.equal(JSON.parse(line.slice(prefix.length)).ok, true, line);
    console.log(line);
  } finally {
    clearTimeout(timeout);
  }
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
