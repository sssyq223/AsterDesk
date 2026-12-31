import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const electron = process.env.ASTERDESK_TEST_ELECTRON;
const binary = process.env.ASTERDESK_PROFILE_TEST_HOST;
test("built expert processes isolate failures, approval and restored state from a resident plugin", {
  skip: !electron || !binary, timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "ad-expert-process-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  for (const [name, output] of [["expert-supervisor", "supervisor.cjs"], ["expert-resources", "expert-resources.js"], ["expert-roles", "expert-roles.js"],
    ["expert-workspace", "expert-workspace.js"], ["expert-delivery", "expert-delivery.js"], ["expert-confirmations", "expert-confirmations.js"]]) {
    const source = await readFile(new URL("../electron/main/runtime/" + name + ".ts", import.meta.url), "utf8");
    await writeFile(join(root, output), ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText
      .replace('require("@asterdesk/plugin-sdk")', `require(${JSON.stringify(fileURLToPath(import.meta.resolve("@asterdesk/plugin-sdk")))})`)
      .replace('require("@asterdesk/shared")', `require(${JSON.stringify(fileURLToPath(import.meta.resolve("@asterdesk/shared")))})`));
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const runner = fileURLToPath(new URL("./helpers/expert-electron.cjs", import.meta.url));
  const { stdout } = await promisify(execFile)(electron, [runner, root, binary], { env, timeout: 50_000 })
    .catch(error => {
      throw new Error(`Expert Electron fixture failed:\n${error.stdout ?? ""}\n${error.stderr ?? ""}`, { cause: error });
    });
  assert.match(stdout, /expert isolation verified/);
  t.diagnostic(stdout.trim());
});
