import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// Issue #507: packaged installs copy dist-bundle outside the workspace.
// Run the real bundler with tiny fixture entries and its installed dependencies:
// this exercises esbuild, the ESM banner, asset copy and package marker without
// building/importing the full runtime or requiring packages/shared/dist.
const runtimeRoot = new URL("../../../packages/agent-runtime/", import.meta.url);
const desktopPackageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const agentRuntimePackageJson = JSON.parse(
  await readFile(new URL("package.json", runtimeRoot), "utf8"),
);

const bundleScript = agentRuntimePackageJson.scripts.bundle ?? "";

// The same probe exercises the ESM output, bundled local imports, compile-time
// runtime flag and CommonJS require shim for all packaged entry points.
function fixtureEntry(entry) {
  return `
import { value } from "./bundle-probe.js";
export const probe = {
  entry: ${JSON.stringify(entry)},
  value,
  bundled: ASTERDESK_BUNDLED_RUNTIME,
  basename: require("node:path").basename(import.meta.url),
};
`;
}

test("desktop packaging ships the whole agent-runtime dist-bundle directory", () => {
  const entry = desktopPackageJson.build.extraResources.find(
    (resource) => resource.to === "agent-runtime",
  );

  assert.deepEqual(
    entry,
    {
      from: "../../packages/agent-runtime/dist-bundle",
      to: "agent-runtime",
    },
    "extraResources must copy dist-bundle (including its package.json) to resources/agent-runtime",
  );
});

test("agent-runtime bundler produces a standalone ESM package", async (t) => {
  const command = bundleScript.match(/^node\s+(\S+)\s*$/);
  assert.ok(command, "bundle must invoke its Node build entry point");
  const scriptPath = command[1];
  const workDir = await mkdtemp(
    join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-agent-runtime-bundle-"),
  );
  try {
    const fixtureRoot = join(workDir, "runtime");
    const script = join(fixtureRoot, scriptPath);
    await mkdir(dirname(script), { recursive: true });
    await mkdir(join(fixtureRoot, "src"), { recursive: true });
    await copyFile(new URL(scriptPath, runtimeRoot), script);
    await copyFile(new URL("package.json", runtimeRoot), join(fixtureRoot, "package.json"));
    await symlink(
      fileURLToPath(new URL("node_modules/", runtimeRoot)),
      join(fixtureRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    // An explicitly CommonJS parent prevents Node's syntax detection or the
    // workspace package type from hiding a missing dist-bundle/package.json.
    await writeFile(join(workDir, "package.json"), '{"type":"commonjs"}\n');
    for (const directory of ["src", "scripts"]) {
      await mkdir(join(fixtureRoot, directory), { recursive: true });
      await writeFile(
        join(fixtureRoot, directory, "bundle-probe.js"),
        'export const value = "bundled-local-import";\n',
      );
    }
    await copyFile(new URL("src/browser-repl/sandbox.ts", runtimeRoot), join(fixtureRoot, "src/sandbox.ts"));
    await copyFile(new URL("src/browser-repl/tab-selection.ts", runtimeRoot), join(fixtureRoot, "src/tab-selection.ts"));
    await writeFile(join(fixtureRoot, "src/sidecar.ts"),
      fixtureEntry("sidecar") + 'export { BrowserReplSandbox } from "./sandbox.js";\n');
    await writeFile(join(fixtureRoot, "src/plugin-run-sidecar.ts"), fixtureEntry("plugin-run-sidecar"));
    await writeFile(join(fixtureRoot, "scripts/exec-worker.mjs"), fixtureEntry("exec-worker"));
    await copyFile(new URL("scripts/browser-repl-worker.mjs", runtimeRoot), join(fixtureRoot, "scripts/browser-repl-worker.mjs"));
    execFileSync(process.execPath, [scriptPath], {
      cwd: fixtureRoot,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });

    // Model extraResources: the installed package has no source or node_modules.
    const installed = join(workDir, "resources/agent-runtime");
    await cp(join(fixtureRoot, "dist-bundle"), installed, { recursive: true });
    await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });

    await t.test("writes the ESM package marker beside the entries", async () => {
      const written = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
      assert.equal(written.type, "module");
    });

    await t.test("browser REPL uses its packaged supervisor, worker and adjacent WASM", async () => {
      const { BrowserReplSandbox } = await import(pathToFileURL(join(installed, "sidecar.js")).href);
      const sandbox = new BrowserReplSandbox();
      const actions = [];
      const call = async ({ action }) => {
        actions.push(action);
        return { ok: true, action };
      };
      try {
        const first = await sandbox.run({ code: "let n = 4; text(await tab.snapshot());", timeoutMs: 5000, call });
        assert.equal(first.ok, true, first.error);
        assert.deepEqual(first.output, ['{"ok":true,"action":"snapshot"}']);
        const second = await sandbox.run({ code: "text(++n); n;", timeoutMs: 5000, call });
        assert.equal(second.ok, true, second.error);
        assert.deepEqual(second.output, ["5"]);
        assert.equal(second.value, 5);
        assert.deepEqual(actions, ["snapshot"]);
      } finally {
        await sandbox.dispose();
      }
    });

    await t.test("all bundled entries execute as ESM without workspace dependencies", () => {
      for (const entry of ["sidecar", "exec-worker", "plugin-run-sidecar"]) {
        const url = pathToFileURL(join(installed, `${entry}.js`)).href;
        const output = execFileSync(process.execPath, [
          "--input-type=module",
          "-e",
          `const { probe } = await import(${JSON.stringify(url)}); console.log(JSON.stringify(probe));`,
        ], { cwd: workDir, encoding: "utf8", timeout: 10_000 });
        assert.deepEqual(JSON.parse(output), {
          entry,
          value: "bundled-local-import",
          bundled: true,
          basename: `${entry}.js`,
        });
      }
    });

    await t.test("ships a valid QuickJS WASM asset beside the worker", async () => {
      const wasm = await readFile(join(installed, "quickjs.wasm"));
      assert.equal(WebAssembly.validate(wasm), true);
    });
  } finally {
    await rm(workDir, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 100,
    });
  }
});
