import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { pluginSkillsPrompt } = await import("../../../packages/agent-runtime/src/plugin-skills-prompt.ts");
const pluginRoot = fileURLToPath(new URL("../../../plugins/computer-use/", import.meta.url));
const manifest = JSON.parse(readFileSync(join(pluginRoot, "manifest.json"), "utf8"));
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));

test("CUA core and optional skills load on demand through the real host registry", { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "cua-skill-loading-"));
  // Run only a no-op fixture child, never the CUA driver or a desktop input.
  writeFileSync(join(dir, "main.js"), "module.exports = { onLoad() {} };\n");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: manifest.id, name: "CUA skill fixture", version: "0.0.1",
    main: "main.js", permissions: ["agent.prompt.inject"],
    contributes: { skills: manifest.contributes.skills },
  }));
  for (const relative of manifest.contributes.skills) {
    mkdirSync(dirname(join(dir, relative)), { recursive: true });
    copyFileSync(join(pluginRoot, relative), join(dir, relative));
  }
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: message => { if (child.connected) child.send(message); },
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", code => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
  });
  t.after(async () => {
    await runtime.unload(manifest.id);
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    rmSync(dir, { recursive: true, force: true });
  });
  await runtime.loadFromPath(dir, ["agent.prompt.inject"]);
  const catalog = runtime.getSkills();
  assert.equal(catalog.length, 5);
  const catalogPrompt = pluginSkillsPrompt(catalog);
  const core = runtime.loadSkillBody(`${manifest.id}/computer-use`).body;
  assert.ok(core.length < 8500, "ordinary tasks must not load the former 25K-character manual");
  assert.match(core, /snapshot_actionable=true permits[\s\S]*even when tree_actionable=false/);
  assert.doesNotMatch(core, /Incomplete AX still cannot authorize element-index clicks/);
  assert.match(core, /Pause control[\s\S]*report it and stop/);
  assert.match(core, /Never use fabricated text as a sleep/);
  assert.doesNotMatch(core, /## OS keys|## Native editor guards|## Chromium \/ custom-drawn tables/);
  assert.doesNotMatch(catalogPrompt, /## Observe, act, verify|## Native editor guards/);

  const referenced = [...new Set(core.match(/cn\.star\.computer-use\/[a-z-]+/g))];
  assert.equal(referenced.length, 4, "all optional workflows must be discoverable by exact skill ID");
  for (const id of referenced) {
    assert.ok(catalogPrompt.includes(id), id);
    const loaded = runtime.loadSkillBody(id);
    assert.ok(loaded.body.length > 100, id);
    assert.ok(!loaded.body.startsWith("---"), "host strips front matter");
  }
  assert.match(runtime.loadSkillBody(`${manifest.id}/computer-use-details`).body, /incomplete\/degraded trees cannot prove absence/);
  assert.match(runtime.loadSkillBody(`${manifest.id}/computer-use-custom-surfaces`).body, /## Games and AX-less windows/);
  await runtime.unload(manifest.id);
  assert.equal(runtime.getSkills().length, 0);
  assert.throws(() => runtime.loadSkillBody(`${manifest.id}/computer-use`), /unknown skill/);
});
