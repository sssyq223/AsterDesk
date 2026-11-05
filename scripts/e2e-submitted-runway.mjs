#!/usr/bin/env node
/**
 * Real React/Chromium geometry regression: reader-adjusted answer space stays
 * in place until output fills it, then hands off to bottom follow. Synthetic
 * rows and scroll input exercise the production hook without user data.
 * --baseline loads the HEAD hook for pre-fix comparison before committing.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(
  join(root, "packages/agent-runtime/package.json"),
);
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const temp = await mkdtemp(join(tmpdir(), "pi-submitted-runway-"));
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/submitted-runway.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    // The fixture measures its own geometry, so no app stylesheet is needed.
    loader: { ".css": "empty" },
    alias: {
      "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: process.argv.includes("--baseline") ? [{ name: "baseline-hook", setup(build) {
      build.onLoad({ filter: /useTranscriptScroll\.ts$/ }, async () => ({
        contents: (await import("node:child_process")).execFileSync("git", ["show", "HEAD:apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts"], { cwd: root, encoding: "utf8" }),
        loader: "ts",
      }));
    } }] : [],
  });
  await writeFile(
    join(temp, "index.html"),
    '<!doctype html><meta charset="utf-8"><title>Submitted answer space regression</title><script src="renderer.js"></script>',
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // A hidden window still has to deliver ResizeObserver callbacks and
      // animation frames, because that is what the product scroll logic uses.
      backgroundThrottling: false,
      offscreen: true,
    },
  });
  window.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    const result = await window.webContents.executeJavaScript("globalThis.submittedRunwayProbe()");
    console.log("SUBMITTED_RUNWAY_PROBE " + JSON.stringify(result));
    app.quit();
  } catch (error) {
    console.error("SUBMITTED_RUNWAY_PROBE " + JSON.stringify({ ok: false, error: String(error) }));
    app.exit(1);
  }
});
`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], {
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      output += data;
    });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  const line = output
    .split(/\r?\n/)
    .find((line) => line.startsWith("SUBMITTED_RUNWAY_PROBE "));
  assert(
    line,
    `renderer returned no probe result (exit=${code}): ${output.slice(-2000)}`,
  );
  const result = JSON.parse(line.slice("SUBMITTED_RUNWAY_PROBE ".length));
  console.log("SUBMITTED_RUNWAY_PROBE " + JSON.stringify(result));
  assert.equal(code, 0, output.slice(-6000));
  assert.equal(result.ok, true);
} finally {
  await rm(temp, { recursive: true, force: true });
}
