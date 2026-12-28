import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const binding = { pluginId: "test.expert", expertId: "reviewer", boundVersion: "1" };
const execution = { id: "e", sessionId: "s", proposalId: "p", state: "queued", kind: "plan",
  plan: "Review changes", title: "Review", question: "Proceed?",
  artifact: { relativePath: "plan.md", sha256: "fixture", sizeBytes: 10 } };
function fixture({ revoked = false, claim = execution, expert = { binding, label: "Reviewer", prompt: "Private review instructions" } } = {}) {
  const calls = [], starts = [], logs = [];
  const coordination = createSessionCoordination({ activeTurns: new Map(), getMainWindow: () => null, getViewingSessionId: () => null });
  const host = { async call(method, input) {
    calls.push({ method, input });
    if (method === "experts.forTurn" || method === "experts.resources") {
      if (revoked) throw Object.assign(new Error("Expert unavailable"), { errorCode: "EXPERT_UNAVAILABLE" });
      return { expert };
    }
    if (method === "plans.claimExecution") return { execution: claim };
    if (method === "settings.get" || method === "plans.finishExecution") return {};
    if (method === "session.get") return { session: { id: "s", mode: "plan" } };
    if (method === "session.beginTurn") return { turnId: "t" };
    throw new Error(method);
  } };
  const sidecar = { async call(method, input) { starts.push({ method, input }); return { accepted: true }; } };
  const runtime = createPlanRuntime({ runtimeState: { host, sidecar }, planState: { approvedExecutionDrain: null }, coordination,
    logger: { app: (...args) => logs.push(args) }, sendToRenderer() {},
    scheduledRunsBySession: new Map(), activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(), approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(), announceTurnEnded() {}, emitAgentEvent() {},
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => ({ providerId: "fixture", modelId: "fixture", sidecarParams: { sessionId: "s" } }),
    isQuitting: () => false });
  return { runtime, calls, starts, logs, coordination };
}
test("approved expert plans recheck grants before claiming execution and release the session on denial", async () => {
  const f = fixture({ revoked: true });
  await f.runtime.dispatchApprovedPlan(execution);
  assert.deepEqual(f.calls.map(x => x.method), ["experts.forTurn"]);
  assert.equal(f.starts.length, 0);
  assert.ok(JSON.stringify(f.logs).includes("Expert unavailable"));
  const release = await f.coordination.acquireSessionOperation("s");
  release();
});
test("approved expert plans reject a claim for another session without starting a turn", async () => {
  const f = fixture({ claim: { ...execution, sessionId: "other" } });
  await f.runtime.dispatchApprovedPlan(execution);
  assert.equal(f.starts.length, 0);
  assert.equal(f.calls.some(x => x.method === "session.beginTurn"), false);
  assert.deepEqual(f.calls.find(x => x.method === "plans.finishExecution")?.input,
    { executionId: "e", status: "interrupted", errorCode: "PLAN_EXECUTION_INTERRUPTED" });
});
test("approved resource-only plans receive a lease, never private server configuration", async t => {
  const { expertProcesses } = await import("../electron/main/runtime/session-experts.ts");
  t.after(() => expertProcesses.release("s"));
  const f = fixture({ expert: { binding, prompt: "", resources: { skills: [{ id: "expert:0", name: "Private" }] } } });
  await f.runtime.dispatchApprovedPlan(execution);
  assert.equal(f.starts.length, 1);
  assert.ok(f.starts[0].input.sessionExpert.invocationId);
  assert.equal(f.starts[0].input.sessionExpert.resources, undefined);
});

test("approved expert plans use host-approved instructions while ordinary plans remain unbound", async () => {
  for (const expert of [{ binding, label: "Reviewer", prompt: "Private review instructions" }, null]) {
    const f = fixture({ expert });
    await f.runtime.dispatchApprovedPlan(execution);
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].method, "agent.executeApprovedPlan");
    assert.equal(f.starts[0].input.mode, "agent");
    assert.deepEqual(f.starts[0].input.sessionExpert, expert ? { binding, prompt: expert.prompt } : undefined);
    assert.ok(f.calls.findIndex(x => x.method === "experts.forTurn") < f.calls.findIndex(x => x.method === "plans.claimExecution"));
  }
});
