import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as agentHost from "@asterdesk/agent-host";
import * as shared from "@asterdesk/shared";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const hostPorts = await import("../../../packages/host-runtime/src/host-ports.ts");
const planExecution = await import("../../../packages/host-runtime/src/plan-execution.ts");
const steering = await import("../electron/main/steering-not-dispatched-error.ts");

function load(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const exports = {};
  new Function("require", "exports", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected dependency: ${id}`);
    return imports[id];
  }, exports);
  return exports;
}

const { createAgentHostBridge, DESKTOP_PRINCIPAL } = load("../electron/main/agent-host-bridge.ts", {
  "@asterdesk/agent-host": agentHost,
  "@asterdesk/host-runtime": hostPorts,
  "@asterdesk/shared": shared,
  "./steering-not-dispatched-error": steering,
});
const { createHostRuntime } = load("../electron/main/runtime/host.ts", {
  "@asterdesk/shared": shared,
  "../linux-glibc": {},
  "../host-process": {},
});
const { registerAgentIpc } = load("../electron/main/ipc/agent-ipc.ts", {
  "../runtime/context-status": { createContextStatusReader: () => () => assert.fail("unexpected status read") },
  "../runtime/prompt-admission": {},
  "@asterdesk/shared": shared,
  "@asterdesk/agent-runtime": {},
  "../oauth": {},
  "../prompt-attachments": {},
  "@asterdesk/host-runtime": planExecution,
  "../prompt-enhancement-timeout": {},
  "../steering-not-dispatched-error": steering,
  // Group-chat replies are a separate service; these plan-queue cases never
  // reach the group branch, so the binding only has to exist at import time.
  "../services/group-chat-replies": { runGroupChatReplies: async () => [] },
});
const { IPC } = shared;
const flush = () => new Promise(setImmediate);

function proposal(id, status = "pending") {
  return {
    id, sessionId: "s1", turnId: "submit-turn", toolCallId: `tool-${id}`, kind: "plan",
    title: "Plan", markdown: "Read and revise", plan: "Read and revise", question: "Approve?",
    version: 1, status, createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

function fixture({ notifyOnResolve = true, beforeResolve } = {}) {
  const handlers = new Map(), prompts = [], dispatches = [], calls = [];
  const session = { id: "s1", title: "S1", mode: "plan", permissionMode: "ask", messages: [] };
  let pending = proposal("p1"), notify, failResolve = false;
  const changed = (event) => notify("plans.changed", event);
  const host = {
    onNotification(callback) { notify = callback; },
    onExit() {},
    async call(method, params) {
      calls.push({ method, params });
      if (method === "session.get") return { session };
      if (method === "settings.get") return {};
      if (method === "permissions.pending") return { requests: [] };
      if (method === "session.queueList") return { entries: [] };
      if (method === "session.queuePush" || method === "session.queuePrioritize") return {};
      if (method === "session.queueRemove") return { removed: true };
      if (method === "plans.pending") return { plans: pending ? [pending] : [] };
      if (method === "plans.resolve") {
        if (failResolve) throw new Error("resolution failed");
        await beforeResolve?.();
        assert.equal(params.action, "reject", "these tests must never approve execution");
        const result = { ok: true, proposal: { ...pending, status: "rejected" }, state: "planning", action: "reject" };
        pending = undefined;
        if (notifyOnResolve) changed({ ...result, sessionId: "s1", proposalId: result.proposal.id });
        return result;
      }
      assert.fail(`unexpected host call: ${method}`);
    },
  };
  const invoke = async (channel, args) => {
    if (channel === IPC.invoke.agentPrompt) {
      prompts.push({ ...args[0], mode: session.mode, permissionMode: session.permissionMode });
      return { accepted: true, turnId: `revision-${prompts.length}` };
    }
    assert.ok(handlers.has(channel), `unexpected IPC: ${channel}`);
    return handlers.get(channel)(...args);
  };
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host, invoke, log: () => {} });
  const runtimeState = { host, sidecar: null, agentHostBridge: bridge };
  createHostRuntime({ runtimeState, sendToRenderer() {}, dispatchApprovedPlan: async (value) => dispatches.push(value) }).wireHost(host);
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => runtimeState.host, getSidecar: () => null, getAgentHostBridge: () => runtimeState.agentHostBridge,
    logger: { app() {} },
    dispatchApprovedPlan: async (value) => dispatches.push(value),
    dispatchExecutionForProposal: async (value) => dispatches.push(value),
  });
  const ingest = (event, turnId) => bridge.ingest({ sessionId: "s1", ts: Date.now(), ...(turnId ? { turnId } : {}), event });
  const announce = (value) => {
    pending = value;
    changed({ sessionId: "s1", state: "awaiting_approval", proposalId: value.id, kind: value.kind, proposal: value });
    ingest({ type: "planning_state", state: "awaiting_approval", proposalId: value.id, kind: value.kind, version: value.version }, value.turnId);
  };
  const resolve = () => invoke(IPC.invoke.plansResolve, [{
    proposalId: "p1", sessionId: "s1", turnId: "submit-turn", toolCallId: "tool-p1", version: 1, action: "reject",
  }]);
  const prepare = async () => {
    ingest({ type: "agent_start" }, "submit-turn");
    announce(pending);
    ingest({ type: "agent_end", messageIds: [] }, "submit-turn");
    const queued = await bridge.queue.push({ sessionId: "s1", content: "Please revise the plan" });
    bridge.agentHost.queue.pause("s1");
    return queued.id;
  };
  const stale = () => {
    ingest({ type: "status", status: { sessionId: "s1", isRunning: false, pendingToolConfirmations: 0, planningState: "awaiting_approval", pendingPlanId: "p1" } });
    ingest({ type: "planning_state", state: "awaiting_approval", proposalId: "p1", kind: "plan" }, "submit-turn");
  };
  return { bridge, prompts, dispatches, calls, session, runtimeState, prepare, resolve, changed, announce, stale, fail: () => { failResolve = true; } };
}

for (const notifyOnResolve of [true, false]) {
  test(`reject then Send now starts a revision in Plan mode (${notifyOnResolve ? "notification + response" : "response only"})`, async () => {
    const f = fixture({ notifyOnResolve });
    const id = await f.prepare();
    await assert.rejects(f.bridge.queue.prioritize(id, true, null), /resolve the pending plan/);
    assert.equal(f.bridge.queue.list("s1").length, 1);
    await f.resolve();
    f.stale();
    assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "planning");
    assert.equal(f.bridge.agentHost.pendingApprovals("s1").length, 0);
    assert.equal(f.prompts.length, 0, "resolution must not release a held queue");
    assert.equal((await f.bridge.queue.prioritize(id, true, null)).delivery, "started");
    await flush();
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0].content, "Please revise the plan");
    assert.equal(f.prompts[0].mode, "plan");
    assert.equal(f.prompts[0].permissionMode, "ask");
    assert.deepEqual(f.dispatches, []);
    assert.equal(f.calls.filter((call) => call.method === "plans.resolve").length, 1);
  });
}

test("a replacement remains pending despite late old rejection, status and planning events", async () => {
  const f = fixture();
  const id = await f.prepare();
  await f.resolve();
  f.announce(proposal("p2"));
  f.changed({ sessionId: "s1", state: "planning", proposalId: "p1", action: "reject", proposal: proposal("p1", "rejected") });
  f.stale();
  // Uncorrelated runtime mode/status updates cannot clear a host-owned proposal.
  f.bridge.ingest({ sessionId: "s1", ts: Date.now(), event: { type: "planning_state", state: "inactive" } });
  await assert.rejects(f.bridge.queue.prioritize(id, true, null), /resolve the pending plan/);
  assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "awaiting_approval");
  assert.deepEqual(f.bridge.agentHost.pendingApprovals("s1").map((request) => request.id), ["p2"]);
  assert.equal(f.bridge.queue.list("s1").length, 1);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.dispatches, []);
});

for (const status of ["expired", "interrupted"]) {
  test(`authoritative ${status} notification clears a canceled/expired broker entry without approving`, async () => {
    const f = fixture();
    const id = await f.prepare();
    // Turn completion canceled the broker request, but the host proposal still gates the session.
    assert.equal(f.bridge.agentHost.pendingApprovals("s1").length, 0);
    f.changed({ sessionId: "s1", state: "planning", proposalId: "p1", proposal: proposal("p1", status) });
    f.stale();
    assert.equal((await f.bridge.queue.prioritize(id, true, null)).delivery, "started");
    await flush();
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.dispatches, []);
    assert.equal(f.calls.some((call) => call.method === "plans.resolve"), false);
  });
}

test("a failed rejection never unlocks the pending plan", async () => {
  const f = fixture();
  const id = await f.prepare();
  f.fail();
  await assert.rejects(f.resolve(), /resolution failed/);
  await assert.rejects(f.bridge.queue.prioritize(id, true, null), /resolve the pending plan/);
  assert.equal(f.bridge.queue.list("s1").length, 1);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.dispatches, []);
});

test("remote rejection uses the same IPC authority without double execution", async () => {
  const f = fixture();
  // Keep the submitting turn live so its broker approval remains respondable.
  f.announce(proposal("p1"));
  const result = await f.bridge.agentHost.respondApproval(DESKTOP_PRINCIPAL, {
    approvalId: "p1", decision: "reject", context: { requestId: "remote-reject" },
  });
  f.stale();
  assert.equal(result.decision, "reject");
  assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "planning");
  assert.equal(f.bridge.agentHost.pendingApprovals("s1").length, 0);
  assert.equal(f.calls.filter((call) => call.method === "plans.resolve").length, 1);
  assert.deepEqual(f.dispatches, []);
});

test("replacement closes the old broker entry before any late resolution", async () => {
  const f = fixture();
  f.announce(proposal("p1"));
  f.announce(proposal("p2"));
  f.changed({ sessionId: "s1", state: "planning", proposalId: "p1", action: "reject" });
  f.changed({ sessionId: "s1", state: "awaiting_approval", proposalId: "p1", proposal: proposal("p1") });
  f.stale();
  assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "awaiting_approval");
  assert.deepEqual(f.bridge.agentHost.pendingApprovals("s1").map((request) => request.id), ["p2"]);
  assert.deepEqual(f.dispatches, []);
});

test("a fresh resolution can synchronize without its submission event", async () => {
  const f = fixture();
  f.announce(proposal("p1"));
  await f.resolve();
  // A new proposal's submission was not observed, but its durable resolution is authoritative.
  f.changed({ sessionId: "s1", state: "inactive", proposalId: "p2", action: "approve", proposal: proposal("p2", "approved") });
  f.stale();
  assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "inactive");
  assert.deepEqual(f.dispatches, [], "synchronization itself must never execute a plan");
});


test("approval synchronization does not race ordinary queued input against execution", async () => {
  const f = fixture();
  await f.prepare();
  f.bridge.agentHost.queue.resume("s1");
  f.changed({ sessionId: "s1", state: "inactive", proposalId: "p1", action: "approve", proposal: proposal("p1", "approved") });
  await flush();
  assert.equal(f.bridge.agentHost.describeSession(f.session).planningState, "inactive");
  assert.equal(f.bridge.queue.list("s1").length, 1);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.dispatches, []);
});

test("old host notifications and an in-flight response cannot update a replacement bridge", async () => {
  let release, entered;
  const blocked = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  const f = fixture({ beforeResolve: async () => { entered(); await blocked; } });
  await f.prepare();
  const resolving = f.resolve();
  await waiting;
  const replacement = fixture();
  await replacement.prepare();
  f.runtimeState.host = replacement.runtimeState.host;
  f.runtimeState.agentHostBridge = replacement.bridge;
  release();
  await resolving;
  assert.equal(replacement.bridge.agentHost.describeSession(replacement.session).planningState, "awaiting_approval");
  assert.deepEqual(replacement.prompts, []);
  assert.deepEqual(f.dispatches, []);
});
