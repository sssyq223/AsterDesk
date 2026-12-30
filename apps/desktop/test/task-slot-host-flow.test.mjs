import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withScenario } from "../../../scripts/e2e/fixture.mjs";
import { createSession, beginTurn, endTurn } from "../../../scripts/e2e/session.mjs";
import { enterPlan, submitPlan, resolvePlan } from "../../../scripts/e2e/plan.mjs";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@asterdesk/shared");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");

const binary = process.env.ASTERDESK_HOST_BIN;
function main(host, beforeDispatch) {
  const starts = [], logs = [], handlers = new Map();
  const coordination = createSessionCoordination({ activeTurns: new Map(), getMainWindow: () => null, getViewingSessionId: () => null });
  const sidecar = { async call(method, input) { starts.push({ method, input }); return { accepted: true }; } };
  const approvedExecutionIdsBySession = new Map(), claimedExecutionSessions = new Map();
  const runtime = createPlanRuntime({ runtimeState: { host, sidecar }, planState: { approvedExecutionDrain: null }, coordination,
    logger: { app: (...args) => logs.push(args) }, sendToRenderer() {}, scheduledRunsBySession: new Map(), activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(), approvedExecutionIdsBySession, claimedExecutionSessions, approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(), announceTurnEnded() {}, emitAgentEvent() {},
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async sessionId => ({ providerId: "fixture", modelId: "fixture", sidecarParams: { sessionId, mode: "agent" } }),
    isQuitting: () => false });
  registerAgentIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, getHost: () => host,
    getSidecar: () => sidecar, getAgentHostBridge: () => null, logger: { app: (...args) => logs.push(args) },
    activeTurns: coordination.activeTurns, activeTurnUsages: coordination.activeTurnUsages,
    approvedExecutionIdsBySession, claimedExecutionSessions, acquireSessionOperation: coordination.acquireSessionOperation,
    dispatchExecutionForProposal: async id => { await beforeDispatch?.(id); await runtime.dispatchExecutionForProposal(id); } });
  return { starts, logs, coordination, runtime, invoke: (channel, request) => handlers.get(channel)(request) };
}
const request = slot => ({ sessionId: slot.sessionId, taskId: slot.id, version: slot.version });
const pending = (host, sessionId) => host.call("plans.pending", { sessionId });
async function approved(host, workspace) {
  const session = await createSession(host, workspace, "Persistent task");
  const turn = await beginTurn(host, session.id);
  await enterPlan(host, session.id, turn, "enter");
  assert.equal((await host.call("session.get", { id: session.id })).session.mode, "plan");
  assert.equal((await pending(host, session.id)).taskSlot.phase, "planning");
  const proposal = await submitPlan(host, session.id, turn, "submit", "Keep task", "# Task\nPreserve ownership.", "Proceed?");
  assert.equal((await pending(host, session.id)).taskSlot.phase, "awaiting_approval");
  const result = await resolvePlan(host, proposal, "approve", "ask");
  await endTurn(host, turn);
  return { session, proposal, execution: result.execution };
}

async function scenario(name, fn) {
  const root = await mkdtemp(join(tmpdir(), "asterdesk-task-slot-flow-"));
  try { await withScenario(name, fn, binary, root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("real Host and Main resume through admission, ignore old completion, then release on completion", { skip: !binary }, async () => {
  await scenario("resume-main", async ({ host, workspace }) => {
    const { session, execution } = await approved(host, workspace);
    const app = main(host);
    await app.runtime.dispatchExecutionForProposal(execution.proposalId);
    assert.equal(app.starts.length, 1, JSON.stringify(app.logs));
    const firstTurn = app.starts[0].input.turnId;
    await app.runtime.finishTurn(session.id, "aborted", undefined, { turnId: firstTurn });
    const stopped = await pending(host, session.id);
    assert.equal(stopped.taskSlot.phase, "interrupted");
    const resumed = await app.invoke(IPC.invoke.plansResumeTask, request(stopped.taskSlot));
    assert.notEqual(resumed.execution.id, execution.id);
    assert.notEqual(resumed.execution.proposalId, execution.proposalId);
    assert.equal(app.starts.length, 2);
    assert.equal(app.starts[1].input.execution.id, resumed.execution.id);
    assert.equal((await pending(host, session.id)).taskSlot.phase, "running");
    await assert.rejects(
      host.call("plans.finishExecution", { executionId: execution.id, status: "completed" }),
      error => error.errorCode === "PLAN_EXECUTION_CONFLICT",
    );
    assert.equal((await pending(host, session.id)).taskSlot.executionId, resumed.execution.id);
    assert.equal((await pending(host, session.id)).taskSlot.phase, "running");
    await app.runtime.finishTurn(session.id, "completed", undefined, { turnId: app.starts[1].input.turnId });
    await app.runtime.finishApprovedExecution(resumed.execution.id, "completed");
    assert.equal((await pending(host, session.id)).taskSlot, null);
    assert.ok(host.notifications.some(n => n.method === "plans.changed" && n.params.sessionId === session.id && n.params.taskSlot === null));
  });
});

test("restart preserves ownership without replay and unapproved resume returns only to planning", { skip: !binary }, async () => {
  await scenario("restart-draft", async ({ host, workspace }) => {
    const session = await createSession(host, workspace, "Draft");
    const turn = await beginTurn(host, session.id);
    await enterPlan(host, session.id, turn, "enter");
    await submitPlan(host, session.id, turn, "submit", "Draft", "# Unapproved", "Proceed?");
    const before = await pending(host, session.id);
    await host.stop(); await host.start();
    const after = await pending(host, session.id);
    assert.equal(after.taskSlot.id, before.taskSlot.id);
    assert.equal(after.taskSlot.phase, "interrupted");
    const recovery = host.matchingNotifications("plans.changed", n =>
      n.params.taskSlot?.id === after.taskSlot.id && n.params.taskSlot.phase === "interrupted");
    assert.equal(recovery.length, 1);
    assert.equal(recovery[0].params.state, after.state);
    // Startup preserves the draft mode. Switching to chat must not abandon it.
    assert.equal((await host.call("session.get", { id: session.id })).session.mode, "plan");
    const chat = await host.call("session.configure", { id: session.id, mode: "agent" });
    assert.equal(chat.session.mode, "agent");
    const chatTurn = await beginTurn(host, session.id);
    await endTurn(host, chatTurn);
    assert.deepEqual((await pending(host, session.id)).taskSlot, after.taskSlot);
    await assert.rejects(
      host.call("session.configure", { id: session.id, mode: "goal" }),
      error => error.errorCode === "TASK_SLOT_OCCUPIED",
    );
    const app = main(host);
    await app.runtime.drainApprovedPlanExecutions();
    assert.equal(app.starts.length, 0);
    const resumed = await app.invoke(IPC.invoke.plansResumeTask, request(after.taskSlot));
    assert.equal(resumed.execution, undefined);
    assert.equal(resumed.taskSlot.phase, "planning");
    assert.equal((await host.call("session.get", { id: session.id })).session.mode, "plan");
    assert.equal(app.starts.length, 0);
    await host.call("plans.abort", { sessionId: session.id });
    const stopped = await pending(host, session.id);
    assert.equal(stopped.state, "inactive");
    assert.equal(host.matchingNotifications("plans.changed").at(-1).params.state, stopped.state);
    const cancelled = await app.invoke(IPC.invoke.plansCancelTask, request(stopped.taskSlot));
    assert.equal(cancelled.taskSlot, null);
    assert.equal((await host.call("session.get", { id: session.id })).session.mode, "agent");
  });
});

test("cancel between mutation and dispatch prevents the cancelled attempt from starting", { skip: !binary }, async () => {
  await scenario("cancel-race", async ({ host, workspace }) => {
    const { session, execution } = await approved(host, workspace);
    await host.call("plans.finishExecution", { executionId: execution.id, status: "interrupted" });
    const stopped = (await pending(host, session.id)).taskSlot;
    let app;
    app = main(host, async () => {
      // A newer stop/cancel wins before the dispatcher reacquires admission.
      await host.call("plans.abort", { sessionId: session.id });
      const slot = (await pending(host, session.id)).taskSlot;
      await host.call("plans.cancelTask", request(slot));
    });
    await app.invoke(IPC.invoke.plansResumeTask, request(stopped));
    assert.equal(app.starts.length, 0);
    assert.equal((await pending(host, session.id)).taskSlot, null);
    assert.deepEqual((await host.call("plans.queuedExecutions", { sessionId: session.id })).executions, []);
  });
});

test("registered Main handlers reject busy parent turns without counting background work", { skip: !binary }, async () => {
  await scenario("busy-main", async ({ host, workspace }) => {
    const { session, execution } = await approved(host, workspace);
    await host.call("plans.finishExecution", { executionId: execution.id, status: "interrupted" });
    const slot = (await pending(host, session.id)).taskSlot;
    const app = main(host);
    app.coordination.activeTurns.set(session.id, "live-parent");
    await assert.rejects(app.invoke(IPC.invoke.plansCancelTask, request(slot)), error => error.errorCode === "AGENT_BUSY");
    assert.equal((await pending(host, session.id)).taskSlot.id, slot.id);
    app.coordination.activeTurns.delete(session.id);
    const result = await app.invoke(IPC.invoke.plansCancelTask, request(slot));
    assert.equal(result.taskSlot, null);
  });
});

test("resume revalidates approved artifact before changing durable ownership", { skip: !binary }, async () => {
  await scenario("artifact-guard", async ({ host, workspace }) => {
    const { session, proposal, execution } = await approved(host, workspace);
    await host.call("plans.finishExecution", { executionId: execution.id, status: "interrupted" });
    const stopped = (await pending(host, session.id)).taskSlot;
    await writeFile(join(workspace, ...proposal.artifact.relativePath.split("/")), "tampered");
    const app = main(host);
    await assert.rejects(app.invoke(IPC.invoke.plansResumeTask, request(stopped)), /artifact/i);
    assert.deepEqual((await pending(host, session.id)).taskSlot, stopped);
    assert.equal(app.starts.length, 0);
  });
});
