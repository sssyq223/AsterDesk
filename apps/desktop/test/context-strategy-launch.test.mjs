import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");

// Real plugin manager -> real launch resolver. Only Host/process boundaries are fixtures.
test("strategy identity and declared IDs survive plugin load, launch, and revocation", async t => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "context-strategy-launch-"));
  const id = "demo.context";
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: "Context demo", version: "1.0.0", main: "main.cjs",
    permissions: ["agent.extension"],
    contributes: { agentExtensions: ["src/first.js", "src/second.js"], contextStrategies: [{ id: "rolling", name: "Rolling", apiVersion: 1 }] },
  }));
  for (const file of ["main.cjs", "src/first.js", "src/second.js"]) writeFileSync(join(dir, file), "module.exports = {};\n");
  let changed = 0;
  const plugins = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return { postMessage: m => child.connected && child.send(m), onMessage: h => child.on("message", h), onExit: h => child.on("exit", h), kill: () => child.kill() };
    },
    agentExtensionsChanged: () => changed++,
  });
  t.after(async () => { await plugins.disposeAll(); rmSync(dir, { recursive: true, force: true }); });
  await plugins.loadFromPath(dir);
  assert.deepEqual(plugins.getAgentExtensions().map(e => e.contextStrategies?.map(s => s.id)), [["rolling"], ["rolling"]]);
  const provider = { id: "fixture", name: "Fixture", enabled: true, authKind: "none", apiStyle: "responses", models: [] };
  const host = { isAvailable: () => true, async call(method) {
    if (method === "commandShells.list") {
      const effective = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
      return { configuredId: "bash", effective, fallback: false, choices: [effective] };
    }
    if (method === "plugins.list") return { plugins: [] };
    if (method === "providers.list") return { providers: [provider] };
    if (method === "providers.getSecret") return { value: "" };
    if (method === "skills.disabledBuiltins" || method === "agents.disabledBuiltins") return { disabled: [] };
    if (method === "skills.active") return { skills: [] };
    if (method === "mcp.active") return { servers: [] };
    if (method === "agents.active") return { subagents: [] };
    throw new Error("Unexpected fixture Host call: " + method);
  } };
  let active = true;
  const resolver = createSessionLaunchRuntime({
    runtimeState: { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null },
    logger: { app() {} }, userMcp: { setRecords() {}, async toolsForProject() { return []; } }, plugins,
    sessionProjects: new Map(), dataDir: dir, vendorOAuth: { async bindingFor() {} },
    modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() {} },
    getWorkspacePath: () => null, pluginActiveInProject: () => active, modelsDevModelFor: () => undefined,
    bindingForModel: () => ({ id: "model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"], defaultThinkingLevel: "off" }),
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }), normalizeThinkingLevel: () => "off",
  });
  const resolveLaunch = async contextStrategy => (await resolver.resolveAgentRuntimeLaunch("fixture-session", { providerId: provider.id, modelId: "model" }, { defaultProviderId: provider.id, defaultModelId: "model", defaultMode: "agent", contextStrategy })).sidecarParams;
  assert.equal((await resolveLaunch()).contextStrategy, undefined);
  assert.equal((await resolveLaunch("pi-desktop")).contextStrategy, "pi-desktop");
  assert.equal((await resolveLaunch(`plugin:${id}/rolling`)).contextStrategy, `plugin:${id}/rolling`);
  assert.equal((await resolveLaunch("plugin:missing/old")).contextStrategy, "plugin:missing/old", "runtime owns fallback without rewriting the saved selection");
  const launch = async () => (await resolveLaunch()).trustedExtensions;
  const extensions = await launch();
  assert.equal(extensions.length, 2);
  for (const extension of extensions) {
    assert.equal(extension.pluginId, id);
    assert.deepEqual(extension.contextStrategies, [{ id: "rolling", name: "Rolling", apiVersion: 1 }]);
    assert.equal(extension.pluginRuntimeId, plugins.getLoaded(id).runtimeId);
    assert.equal(extension.source, "plugin");
    assert.ok(extension.id && extension.entry && extension.root);
  }
  active = false;
  assert.deepEqual(await launch(), [], "project restriction excludes both modules");
  active = true;
  await plugins.loadFromPath(dir, []);
  assert.deepEqual(await launch(), [], "revoked extension grant removes strategy authority");
  await plugins.loadFromPath(dir);
  assert.equal((await launch()).length, 2);
  await plugins.unload(id);
  assert.deepEqual(await launch(), [], "disable/uninstall unload removes the declaration");
  assert.ok(changed >= 4, "existing extension change route is notified");
});
