import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import * as shared from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = shared;
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { SubagentContinuations, markLocalUserPrompt } = await import("../electron/main/runtime/subagent-continuations.ts");

// Exercise the actual notification handler without starting Electron or a worker.
const source = readFileSync(new URL("../electron/main/runtime/sidecar.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} });
const runtime = {};
new Function("require", "exports", outputText)((name) => name === "@asterdesk/shared" ? shared : {}, runtime);

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handlers = new Map();
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const session = { id: "s", projectPath: "fixture", mode: "goal", permissionMode: "inherit" };
  const calls = [], messages = [], writes = [], events = [], forwarded = [], ingested = [], finished = [];
  const queue = [];
  const host = {
    isAvailable: () => true,
    async call(method, input) {
      if (method === "settings.get") return {};
      if (method === "experts.forTurn" || method === "experts.resources") return { expert: host.expert ?? null };
      if (method === "session.get") return { session };
      if (method === "session.getMessage") return { message: messages.find((m) => m.id === input.messageId) };
      if (method === "session.appendMessage") { messages.push(input.message); return {}; }
      if (method === "session.beginTurn") {
        writes.push(input);
        await host.gate?.promise;
        return { turnId: "turn" + writes.length };
      }
      if (method === "plans.abort") return {};
      throw new Error(method);
    },
  };
  const sidecar = {
    continuations: new SubagentContinuations(),
    setProjectInstructionRoot() {}, setAssistantSessionResolver() {},
    onNotification(fn) { this.notify = fn; }, onExit(fn) { this.exit = fn; },
    async call(method, input) {
      calls.push({ method, input });
      if (method === "agent.pendingSubagentReports") {
        await sidecar.gate?.promise;
        return { ready: true, token: "opaque", report: "never pass this to the prompt" };
      }
      if (method === "agent.abort" || method === "agent.continue") return { ok: true };
      if (method !== "agent.prompt") throw new Error(method);
      if (input.subagentContinuationToken) {
        await sidecar.dispatch?.promise;
        if (sidecar.stale) throw Object.assign(new Error("stale"), { data: { errorCode: "SUBAGENT_CONTINUATION_STALE" } });
      }
      return { accepted: true, turnId: input.turnId };
    },
  };
  t.after(() => sidecar.continuations.dispose());
  const bridge = {
    channels: IPC.invoke, invoke: (channel, args) => handlers.get(channel)(...args),
    agentHost: { queueEntries: () => queue }, isSessionBusy: coordination.isSessionBusy,
    markAborting: (id) => ingested.push({ aborting: id }),
    ingest: (event) => ingested.push(event),
  };
  const snapshots = [];
  const deps = {
    ...coordination, activeTurns, runtimeState: { host, sidecar, agentHostBridge: bridge },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    logger: { app() {}, flushChild() {} }, activeTurnUsages: new Map(), activeToolCalls: new Map(),
    approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(), claimedExecutionSessions: new Map(),
    persistenceOutbox: { drainSession: async () => true, enqueue: async (row) => snapshots.push(row) },
    cancelSessionTools() {}, agentExtensions: { cancelPrompts() {} }, isQuitting: () => false,
    setNotificationViewingSessionId() {}, emitAgentEvent: (event) => events.push(event),
    sendToRenderer: (_channel, value) => forwarded.push(value),
    resolveAgentRuntimeLaunch: async (sessionId, record) => ({
      providerId: "fixture", modelId: "fixture", projectPath: record.projectPath,
      sidecarParams: { sessionId, mode: record.mode, projectPath: record.projectPath, provider: { modelConfig: { input: ["text"] } } },
    }),
    finishTurn: async (id, status, code, options) => {
      finished.push({ id, status, code, options });
      if (activeTurns.get(id) === options.turnId) activeTurns.delete(id);
    },
  };
  registerAgentIpc({ ...deps, registrar: { handle: (channel, handler) => handlers.set(channel, handler) } });
  runtime.createSidecarRuntime({ ...deps, ...createEventPersistence(deps) }).wireSidecar(sidecar);
  return {
    host, sidecar, session, activeTurns, calls, messages, events, writes, queue, finished, snapshots, forwarded, ingested,
    resume: () => handlers.get(IPC.invoke.agentContinue)({ sessionId: "s" }),
    async send(extra = {}, local = true) {
      const request = { sessionId: "s", content: "user", ...extra };
      if (local) markLocalUserPrompt(request);
      await handlers.get(IPC.invoke.agentPrompt)(request);
    },
    stop: (turnId) => handlers.get(IPC.invoke.agentAbort)({ sessionId: "s", turnId }),
    ready: (sessionId = "s") => sidecar.notify("subagent.deliveriesReady", { sessionId }),
    tick: async () => { t.mock.timers.tick(250); await setImmediate(); },
  };
}

test("only host-approved expert instructions reach each managed model turn", async (t) => {
  const f = fixture(t);
  const binding = { pluginId: "test.one", expertId: "review", boundVersion: "v1" };
  const spoof = { sessionExpert: { binding, prompt: "untrusted" } };
  await f.send(spoof);
  assert.equal(f.calls[0].input.sessionExpert, undefined);
  f.activeTurns.clear();
  f.host.expert = { binding, prompt: "approved" };
  await f.send(spoof);
  assert.deepEqual(f.calls.at(-1).input.sessionExpert, f.host.expert);
  f.host.expert = { binding, prompt: "reloaded" };
  f.activeTurns.clear();
  f.ready();
  await f.tick();
  assert.equal(f.calls.at(-1).input.subagentContinuationToken, "opaque");
  assert.deepEqual(f.calls.at(-1).input.sessionExpert, f.host.expert);
  f.activeTurns.clear();
  f.host.expert = { binding, prompt: "continued" };
  await f.resume();
  assert.equal(f.calls.at(-1).method, "agent.continue");
  assert.deepEqual(f.calls.at(-1).input.sessionExpert, f.host.expert);
  assert.doesNotMatch(JSON.stringify([f.messages, f.writes]), /untrusted|approved|reloaded|continued/);
});

test("resource-only experts acquire a private lease on sends, wakeups and continuation", async t => {
  const { expertProcesses } = await import("../electron/main/runtime/session-experts.ts");
  const f = fixture(t);
  t.after(() => expertProcesses.release("s"));
  f.session.mode = "agent";
  f.host.expert = { binding: { pluginId: "test.skills", expertId: "review", boundVersion: "v1" }, prompt: "",
    resources: { skills: [{ id: "expert:0", name: "Private review" }] } };
  const check = async () => {
    const lease = f.calls.at(-1).input.sessionExpert;
    assert.ok(lease.invocationId);
    assert.deepEqual(lease.skills, f.host.expert.resources.skills);
    assert.equal(lease.resources, undefined);
    await expertProcesses.finish("s", f.activeTurns.get("s"), true);
    f.activeTurns.clear();
    return lease.invocationId;
  };
  await f.send(); const first = await check();
  f.ready(); await f.tick(); assert.notEqual(await check(), first);
  await f.resume(); assert.notEqual(await check(), first);
  assert.doesNotMatch(JSON.stringify([f.messages, f.writes]), /Private review|expert:0/);
});

test("expert revocation blocks retries before history changes or turn admission", async (t) => {
  const f = fixture(t);
  const call = f.host.call.bind(f.host);
  f.host.call = async (method, input) => {
    if (method === "experts.forTurn") throw new Error("EXPERT_UNAVAILABLE");
    return call(method, input);
  };
  await assert.rejects(f.send({ truncateFromMessageId: "old" }), /EXPERT_UNAVAILABLE/);
  await assert.rejects(f.resume(), /EXPERT_UNAVAILABLE/);
  assert.deepEqual([f.messages, f.writes, f.calls], [[], [], []]);
  assert.equal(f.activeTurns.size, 0);
});

test("coalesces behind the primary and queued user input, starts a durable non-user turn", async (t) => {
  const f = fixture(t);
  await f.send({ permissionMode: "read-only" });
  assert.equal(f.calls[0].input.resumeSubagentReports, true);
  f.ready(); f.ready(); await f.tick();
  f.activeTurns.clear(); f.queue.push({ content: "user" }); await f.tick();
  assert.equal(f.calls.length, 1);
  f.queue.pop(); await f.tick();
  assert.deepEqual(f.calls.map((c) => c.method), ["agent.prompt", "agent.pendingSubagentReports", "agent.prompt"]);
  assert.equal(f.activeTurns.get("s"), "turn2");
  assert.equal(f.writes.length, 2);
  assert.equal(f.messages.length, 1);
  assert.equal(f.events.length, 2);
  const wake = f.calls.at(-1).input;
  assert.equal(wake.turnId, "turn2");
  assert.equal(wake.subagentContinuationToken, "opaque");
  assert.equal(wake.content, "Review the completed subagent reports.");
  assert.equal(wake.permissionMode, "read-only");
  assert.equal(wake.mode, "goal");
  assert.equal(wake.projectPath, "fixture");
  assert.equal(wake.resumeSubagentReports, undefined);
  assert.equal(wake.userMessageId, undefined);
});

for (const phase of ["scheduled", "probe", "begin", "dispatch"]) {
  test("Stop fences the " + phase + " phase", async (t) => {
    const f = fixture(t);
    await f.send(); f.activeTurns.clear();
    const gate = Promise.withResolvers();
    if (phase === "probe") f.sidecar.gate = gate;
    if (phase === "begin") f.host.gate = gate;
    if (phase === "dispatch") f.sidecar.dispatch = gate;
    f.ready();
    if (phase !== "scheduled") await f.tick();
    if (phase === "begin") assert.equal(f.writes.length, 2);
    if (phase === "dispatch") assert.equal(f.activeTurns.get("s"), "turn2");
    const abort = f.stop(phase === "dispatch" ? "turn2" : undefined);
    await setImmediate();
    assert.equal(f.calls.at(-1).method, "agent.abort");
    gate.resolve(); await abort; f.ready(); await f.tick();
    if (phase === "dispatch") assert.ok(f.ingested.some((entry) => entry.aborting === "s"));
    assert.equal(f.calls.filter((c) => c.method === "agent.prompt").length, phase === "dispatch" ? 2 : 1);
    assert.equal(f.activeTurns.size, 0);
    if (phase === "begin") assert.equal(f.finished[0].status, "aborted");
  });
}

test("user input beats an outstanding probe; untrusted flags cannot forge a continuation or resume", async (t) => {
  const f = fixture(t);
  await f.send(); f.activeTurns.clear();
  f.sidecar.gate = Promise.withResolvers();
  f.ready(); await f.tick();
  await f.send({ content: "internal", subagentContinuationToken: "fake", resumeSubagentReports: true }, false);
  f.sidecar.gate.resolve(); await f.tick();
  assert.equal(f.writes.length, 2);
  assert.equal(f.calls.at(-1).input.resumeSubagentReports, undefined);
  assert.equal(f.calls.at(-1).input.subagentContinuationToken, undefined);
  assert.equal(f.messages.length, 2);
});

test("worker revalidation rejects stale token without leaking an active turn", async (t) => {
  const f = fixture(t);
  await f.send(); f.activeTurns.clear(); f.sidecar.stale = true;
  f.ready(); await f.tick(); await f.tick();
  assert.equal(f.finished[0].status, "aborted");
  assert.equal(f.finished[0].options.turnId, "turn2");
  assert.equal(f.activeTurns.size, 0);
  assert.equal(f.writes.length, 2);
});

test("foreign IDs and changed session authority cannot wake; disposal cancels pending work", async (t) => {
  const f = fixture(t);
  await f.send(); f.activeTurns.clear();
  for (const id of [null, "", "other", "native-pi:s", "remote:s"]) f.ready(id);
  await f.tick(); assert.equal(f.calls.length, 1);
  for (const change of [{ mode: "agent" }, { projectPath: "different" }, { source: "remote" }, { permissionMode: "auto" }]) {
    const previous = { ...f.session };
    Object.assign(f.session, change); f.ready(); await f.tick();
    Object.assign(f.session, { source: undefined }, previous);
  }
  assert.equal(f.writes.length, 1);
  f.ready(); f.sidecar.continuations.dispose(); await f.tick();
  assert.equal(f.writes.length, 1);
});

test("late Task snapshot is forwarded and persisted under its original turn during newer work", (t) => {
  const f = fixture(t);
  f.activeTurns.set("s", "turn2");
  const message = { role: "tool", id: "task", content: "completed" };
  const event = { sessionId: "s", turnId: "turn1", event: { type: "message_end", message } };
  f.sidecar.notify("agent.event", event);
  assert.deepEqual(f.snapshots, [{ key: "message:s:task", sessionId: "s", turnId: "turn1", message }]);
  assert.deepEqual(f.forwarded, [event]);
  assert.deepEqual(f.ingested, [event]);
  assert.equal(f.activeTurns.get("s"), "turn2");
});


test("host-registered coordinators admit prompts and continuation without expert instructions", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { HostProcess } = await import("@asterdesk/host-runtime");
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "expert-coordinator-"));
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir, onStderr() {} });
  t.after(async () => { await host.dispose(); await rm(dataDir, { recursive: true, force: true }); });
  await host.handshake();
  const { session } = await host.call("session.create", {});
  await host.call("session.assistant.register", { sessionId: session.id });
  assert.equal((await host.call("session.get", { id: session.id })).session.personalAssistant, true);
  const f = fixture(t);
  f.session.personalAssistant = true;
  const call = f.host.call.bind(f.host);
  f.host.call = (method, input) => method === "experts.forTurn"
    ? host.call(method, { sessionId: session.id }) : call(method, input);
  await f.send();
  assert.equal(f.calls.at(-1).method, "agent.prompt");
  assert.equal(f.calls.at(-1).input.sessionExpert, undefined);
  f.activeTurns.clear();
  await f.resume();
  assert.equal(f.calls.at(-1).method, "agent.continue");
  assert.equal(f.calls.at(-1).input.sessionExpert, undefined);
});
