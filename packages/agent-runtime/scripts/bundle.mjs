import { build } from "esbuild";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const output = new URL("dist-bundle/", root);
await mkdir(output, { recursive: true });
const options = {
  absWorkingDir: fileURLToPath(root),
  outdir: fileURLToPath(output),
  bundle: true,
  platform: "node",
  format: "esm",
  define: { ASTERDESK_BUNDLED_RUNTIME: "true" },
  banner: { js: "import { createRequire as __asterdeskCreateRequire } from 'node:module'; const require = __asterdeskCreateRequire(import.meta.url);" },
};
await build({
  ...options,
  entryPoints: { sidecar: "src/sidecar.ts", "exec-worker": "scripts/exec-worker.mjs", "browser-repl-worker": "scripts/browser-repl-worker.mjs" },
});
await build({
  ...options,
  entryPoints: { "plugin-run-sidecar": "src/plugin-run-sidecar.ts" },
  // pi-ai's sideEffects annotations otherwise omit ModelsImpl initialization
  // behind barrel exports, so createModels throws before the first model turn.
  ignoreAnnotations: true,
});
const requireCodemode = createRequire(import.meta.resolve("@earendil-works/pi-codemode"));
await copyFile(requireCodemode.resolve("quickjs-wasi/quickjs.wasm"), new URL("quickjs.wasm", output));
await writeFile(new URL("package.json", output), `${JSON.stringify({ type: "module" }, null, 2)}\n`);
