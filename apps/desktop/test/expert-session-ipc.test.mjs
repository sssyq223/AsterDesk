import assert from "node:assert/strict";
import { register, registerHooks } from "node:module";
import test from "node:test";
import { IPC } from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
// Node has no Electron shell, and unlike the bundler does not resolve directory imports.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { shortCircuit: true, url: "data:text/javascript,export const shell = {};" };
    if (specifier === "../importers") return next("../importers/index.ts", context);
    return next(specifier, context);
  },
});
const { registerSessionIpc } = await import("../electron/main/ipc/session-ipc.ts")
  .finally(() => hooks.deregister());
const { expertForTurn, expertProcesses } = await import("../electron/main/runtime/session-experts.ts");
const binding = { pluginId: "test.expert", expertId: "reviewer", boundVersion: "1" };

function fixture(overrides = {}) {
  const handlers = new Map();
  const calls = [];
  const host = {
    async call(method, input) {
      calls.push({ method, input });
      if (method === "projects.list") return { projects: [{ id: 17, path: "known" }] };
      if (method === "experts.list") return {
        experts: [{ label: "Reviewer", description: "Review changes", binding, prompt: "private" }],
      };
      if (method === "experts.resolve") return { status: "exact", binding, latestVersion: "1" };
      if (method === "experts.createPromptSession" || method === "session.create") {
        return { session: { id: "s", title: input.title } };
      }
      if (method === "settings.get") return {};
      throw new Error(method);
    },
  };
  registerSessionIpc({
    registrar: { handle: (key, handler) => handlers.set(key, handler) },
    getHost: () => host, getSidecar: () => null, logger: { app() {} },
    sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
    enrichSession: (session) => ({ ...session, enriched: true }),
    ...overrides,
  });
  return { calls, invoke: (key, input) => handlers.get(IPC.invoke[key])(input) };
}

test("session deletion waits for expert deactivation only after recovery and idle admission", async t => {
  const events = [];
  const activeTurns = new Map();
  let ready = false;
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  t.mock.method(expertProcesses, "release", async id => {
    events.push(`release:${id}`);
    started.resolve();
    await gate.promise;
  });
  const { invoke } = fixture({
    activeTurns, sessionProjects: new Map(),
    acquireSessionOperation: async () => () => events.push("unlock"),
    getHost: () => ({ async call(method) { events.push(method); return { ok: true }; } }),
    persistenceOutbox: {
      async assertRecoveryReady() { if (!ready) throw new Error("recovery pending"); },
      async dropSession() { events.push("drop"); },
    },
  });
  await assert.rejects(invoke("sessionDelete", "s"), /recovery pending/);
  ready = true;
  activeTurns.set("s", "running");
  await assert.rejects(invoke("sessionDelete", "s"), /running/);
  assert.deepEqual(events.filter(e => e !== "unlock"), []);
  activeTurns.clear();
  events.length = 0;
  const deletion = invoke("sessionDelete", "s");
  await started.promise;
  assert.deepEqual(events, ["release:s"]);
  gate.resolve();
  await deletion;
  assert.deepEqual(events, ["release:s", "session.delete", "drop", "unlock"]);
});

test("expert picker maps only registered projects and exposes no prompt", async () => {
  const { calls, invoke } = fixture();
  assert.deepEqual(await invoke("sessionExpertsList", { projectPath: "unknown" }), { experts: [] });
  assert.deepEqual(calls.map((c) => c.method), ["projects.list"]);
  assert.deepEqual(await invoke("sessionExpertsList", { projectPath: "known", projectId: "99" }), {
    experts: [{ binding, label: "Reviewer", description: "Review changes" }],
  });
  assert.deepEqual(calls.at(-1), { method: "experts.list", input: { projectId: "17" } });
  await invoke("sessionExpertsList", { projectPath: null });
  assert.deepEqual(calls.at(-1).input, { projectId: null });
});

test("expert creation accepts identity only and preserves normal session enrichment", async () => {
  const { calls, invoke } = fixture();
  const base = { title: "Review", projectPath: "known", mode: "agent", providerId: "p", modelId: "m", thinkingLevel: "high" };
  const expert = await invoke("sessionExpertCreate", {
    ...base, binding: { ...binding, prompt: "spoof" }, prompt: "spoof", permissionMode: "full", projectId: "99",
  });
  assert.deepEqual(calls[0], { method: "experts.createPromptSession", input: { ...base, binding } });
  assert.equal(expert.session.enriched, true);
  assert.deepEqual(await invoke("sessionCreate", base), expert);
  assert.deepEqual(calls.find((c) => c.method === "session.create").input, base);
  assert.deepEqual(await invoke("sessionExpertResolve", { sessionId: "s", prompt: "spoof" }), {
    status: "exact", binding, latestVersion: "1",
  });
  assert.deepEqual(calls.at(-1).input, { sessionId: "s" });
  await assert.rejects(invoke("sessionExpertCreate", { binding: {} }), /Invalid expert binding/);
});

test("only an explicit null admits an ordinary session without instructions", async () => {
  for (const response of [{}, { expert: { binding, prompt: " " } }, { expert: { prompt: "no binding" } }]) {
    await assert.rejects(expertForTurn({ call: async () => response }, "s"), /Invalid expert/);
  }
  assert.equal(await expertForTurn({ call: async () => ({ expert: null }) }, "s"), undefined);
});
