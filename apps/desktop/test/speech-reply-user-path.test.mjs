import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(createRequire(join(root, "apps/desktop/package.json")).resolve("vite/package.json"))("esbuild");

test("Voice reply transcript, pause/resume, configuration and lifecycle user paths", {
  timeout: 90_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  assert.ok(process.env.PI_SCRATCH_DIR, "Run with --import ./test/helpers/test-env.mjs or set PI_SCRATCH_DIR");
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "speech-reply-ui-"));
  try {
    const boundary = join(root, "apps/desktop/test/fixtures/speech-reply-boundary.jsx");
    await build({
      entryPoints: [join(root, "apps/desktop/test/fixtures/speech-reply.jsx")],
      outfile: join(temp, "renderer.js"), bundle: true, format: "esm", platform: "browser", jsx: "automatic",
      define: { "import.meta.env.DEV": "false", "process.env.NODE_ENV": '"production"' },
      alias: { "@asterdesk/i18n": join(root, "packages/i18n/src/index.ts"), "@asterdesk/assistant-sdk": join(root, "packages/assistant-sdk/dist/index.js") },
      plugins: [{ name: "isolated-host-boundaries", setup(builder) {
        builder.onResolve({ filter: /(?:^|\/)stores\/app-store$|(?:^|\/)lib\/api$|^\.\/api$/ }, () => ({ path: boundary }));
        // esbuild does not process Tailwind's theme directive; expose the same token values to the isolated browser.
        builder.onLoad({ filter: /[\\/]styles[\\/]tokens\.css$/ }, async ({ path }) => ({
          contents: (await readFile(path, "utf8")).replace("@theme {", ":root {"), loader: "css",
        }));
      } }],
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'none\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="renderer.css"><style>.context-menu{position:fixed;z-index:10;background:white}.context-menu-item{display:block}</style><div id="root"></div><script type="module" src="renderer.js"></script>');
    const env = { ...process.env, PI_SPEECH_UI_TEST_DIR: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary,
      [join(root, "apps/desktop/test/fixtures/speech-reply-runner.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    try {
      const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
      assert.equal(code, 0, output);
      assert.match(output, /Speech reply UI user paths passed/);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
