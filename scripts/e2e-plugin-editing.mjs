import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const { build } = createRequire(new URL("../packages/agent-runtime/package.json", import.meta.url))("esbuild");

// Some Electron packages auto-install on require(). Check their local payload
// first so an absent binary fails offline rather than starting an installer.
async function installedElectron() {
  if (process.env.ASTERDESK_TEST_ELECTRON_BINARY) return process.env.ASTERDESK_TEST_ELECTRON_BINARY;
  const packageDirectory = dirname(require.resolve("electron/package.json"));
  let relative;
  try { relative = (await readFile(join(packageDirectory, "path.txt"), "utf8")).trim(); }
  catch { throw new Error("Electron binary unavailable: set ASTERDESK_TEST_ELECTRON_BINARY; no download attempted"); }
  assert.ok(relative, "Electron binary path unavailable; no download attempted");
  const expected = process.env.ELECTRON_OVERRIDE_DIST_PATH
    ? join(process.env.ELECTRON_OVERRIDE_DIST_PATH, relative)
    : join(packageDirectory, "dist", relative);
  assert.ok(existsSync(expected) && statSync(expected).isFile(), "Electron binary unavailable; no download attempted");
  return require("electron");
}

const electron = await installedElectron();
assert.ok(existsSync(electron), "ASTERDESK_TEST_ELECTRON_BINARY does not exist; no download attempted");
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "plugin-editing-electron-"));
const bundle = join(directory, "editing.cjs");
const main = join(root, "apps/desktop/electron/main");
const built = await build({
  stdin: {
    contents: [
      'export { WorkPanelSurface, workPanelSurfaces } from "./work-panel-surface";',
      'export { previewTheme, releaseThemePreview } from "./plugin-theme-preview";',
      'export { capturePanelRegion } from "./plugin-panel-capture";',
    ].join("\n"),
    resolveDir: main, sourcefile: "plugin-editing-smoke-entry.ts", loader: "ts",
  },
  outfile: bundle, bundle: true, platform: "node", format: "cjs", target: "node22",
  external: ["electron"], metafile: true,
  alias: {
    "@asterdesk/shared": join(root, "packages/shared/src/index.ts"),
    "@asterdesk/shared/protocol": join(root, "packages/shared/src/protocol.ts"),
    "@asterdesk/plugin-sdk": join(root, "packages/plugin-sdk/src/index.ts"),
  },
  plugins: [{
    name: "isolated-surface-appearance-state",
    setup(builder) {
      // Only this desktop-bootstrap edge is a fixture. Native views, theme
      // rendering and guest pixel capture below are the production modules.
      builder.onResolve({ filter: /^\.\/main-state$/ }, args => {
        assert.equal(args.importer.replaceAll("\\", "/"), join(main, "work-panel-surface.ts").replaceAll("\\", "/"));
        return { path: "appearance-state", namespace: "editing-fixture" };
      });
      builder.onLoad({ filter: /.*/, namespace: "editing-fixture" }, () => ({
        contents: 'export const state = { pluginPanelTheme: "dark" };', loader: "js",
      }));
    },
  }],
});
assert.ok(!Object.keys(built.metafile.inputs).some(path => /electron[/\\]main[/\\](bootstrap[/\\]|main-state\.ts)/.test(path)), "Desktop bootstrap must not be bundled");
const inputs = {};
for (const path of ["work-panel-surface.ts", "plugin-theme-preview.ts", "plugin-theme-preview-fixture.ts", "plugin-panel-capture.ts"]) {
  inputs[path] = createHash("sha256").update(await readFile(join(main, path))).digest("hex");
}
await writeFile(join(directory, "build.json"), JSON.stringify({ inputs, metafile: built.metafile }, null, 2));
const fixture = join(directory, "fixture.cjs");
await copyFile(new URL("../apps/desktop/test/fixtures/plugin-editing-electron.cjs", import.meta.url), fixture);
const env = { ...process.env, ASTERDESK_DATA_DIR: join(directory, "data") };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [fixture, bundle, directory, "--no-first-run", "--disable-gpu"], {
  env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-16000); });
let timedOut = false;
const timer = setTimeout(() => { timedOut = true; child.kill(); }, 50000);
const code = await new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("close", resolve);
}).finally(() => clearTimeout(timer));
await writeFile(join(directory, "electron.log"), output);
console.log(`Artifacts: ${directory}`);
assert.equal(timedOut, false, "Electron smoke timed out");
let result;
try { result = JSON.parse(await readFile(join(directory, "result.json"), "utf8")); }
catch (error) { throw new Error(`Electron smoke produced no result (exit ${code}): ${output}`, { cause: error }); }
assert.equal(code, 0, JSON.stringify(result, null, 2) + "\n" + output);
assert.equal(result.error, undefined);
assert.equal(result.checks.length, 10);
console.log(JSON.stringify({ ...result, artifactDirectory: directory }, null, 2));
