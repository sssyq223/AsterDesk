import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("assistant launches refresh advisory wake context and fail closed without breaking chat", async t => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "wake-launch-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bundle = join(temp, "session-launch.mjs");
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
    outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external",
    nodePaths: [join(root, "apps/desktop/node_modules")],
    plugins: [{ name: "runtime-location", setup(build) {
      build.onResolve({ filter: /^(?:@|[a-z])/ }, args => ({ path: import.meta.resolve(args.path), external: true }));
    } }],
  });
  const { createSessionLaunchRuntime } = await import(pathToFileURL(bundle).href);
  const provider = { id: "offline", name: "Offline", authKind: "none", apiStyle: "responses", baseUrl: "http://offline.invalid/v1", enabled: true, defaultModelId: "fixture", models: [] };
  const host = { isAvailable: () => true, async call(method) {
    if (method === "commandShells.list") return { configuredId: "bash", effective: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true }, fallback: false, choices: [] };
    if (method === "providers.list") return { providers: [provider] };
    if (method === "providers.getSecret") return { value: "" };
    if (method === "plugins.list") return { plugins: [] };
    if (["skills.disabledBuiltins", "agents.disabledBuiltins"].includes(method)) return { disabled: [] };
    if (method === "skills.active") return { skills: [] };
    if (method === "mcp.active") return { servers: [] };
    if (method === "agents.active") return { subagents: [] };
    throw Error("Unexpected fixture Host method: " + method);
  } };
  let snapshot = { sessionId: "owner", observedAt: "2027-01-01T12:00:00.000Z", enabled: true, paused: false, waiting: false, silentCount: 0, remainingAutomaticRuns: 4, timeZone: "UTC", pending: null };
  let reads = 0, fail = false, drift = false;
  const warnings = [];
  const runtimeState = { host, sidecar: { setVendorAuthBindings() {} }, agentHostBridge: null };
  const runtime = createSessionLaunchRuntime({
    isAssistantSession: async sessionId => sessionId === "owner",
    readAssistantWakeContext: async sessionId => {
      assert.equal(sessionId, "owner"); reads++;
      if (fail) throw Error("read failure");
      if (drift) runtimeState.host = { ...host };
      return snapshot;
    },
    runtimeState, logger: { app(...args) { warnings.push(args); } },
    userMcp: { setRecords() {}, async toolsForProject() { return []; } },
    plugins: { getTools: () => [], getSkills: () => [], listLoaded: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir: temp,
    vendorOAuth: { async bindingFor() { return undefined; } },
    modelsDevCatalog: { async ensureLoaded() {}, configureAccount() {}, findModel() { return undefined; } },
    getWorkspacePath: () => null, pluginActiveInProject: () => true, modelsDevModelFor: () => undefined,
    bindingForModel: () => ({ id: "fixture", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"], defaultThinkingLevel: "off" }),
    effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }), normalizeThinkingLevel: () => "off",
  });
  const launch = async (sessionId = "owner") => (await runtime.resolveAgentRuntimeLaunch(sessionId,
    { providerId: provider.id, modelId: "fixture" },
    { defaultProviderId: provider.id, defaultModelId: "fixture", defaultMode: "agent" })).sidecarParams;
  const first = await launch();
  assert.equal(first.assistantCoordinator, true);
  assert.deepEqual(first.assistantWakeContext, snapshot);
  snapshot = { ...snapshot, paused: true, pending: { title: "Tidy up", startAt: "2027-01-01T13:00:00Z", prompt: "Only ask if still unfinished" } };
  assert.deepEqual((await launch()).assistantWakeContext, snapshot);
  snapshot = undefined;
  assert.equal((await launch()).assistantWakeContext, undefined);
  fail = true;
  assert.equal((await launch()).assistantWakeContext, undefined);
  assert(warnings.some(args => args.includes("warn")));
  fail = false; snapshot = first.assistantWakeContext; drift = true;
  assert.equal((await launch()).assistantWakeContext, undefined);
  drift = false;
  const readCount = reads;
  const ordinary = await launch("ordinary-agent");
  assert.equal(ordinary.assistantCoordinator, false);
  assert.equal(ordinary.assistantWakeContext, undefined);
  assert.equal(reads, readCount);
});
