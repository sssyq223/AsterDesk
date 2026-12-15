import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostProcess } from "@asterdesk/host-runtime";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");

test("ordinary assistant replies cross Host RPC as durable sidebar-only unread records", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST,
}, async t => {
  const dataDir=await mkdtemp(join(process.env.PI_SCRATCH_DIR??tmpdir(),"assistant-unread-contract-"));
  const host=new HostProcess({binaryPath:process.env.ASTERDESK_PROFILE_TEST_HOST,dataDir,onStderr(){}});
  t.after(async()=>{await host.dispose();await rm(dataDir,{recursive:true,force:true});});
  await host.handshake();
  const sessionId=(await host.call("session.create")).session.id;
  await host.call("session.assistant.register",{sessionId});
  const {turnId}=await host.call("session.beginTurn",{sessionId});
  for(const [id,role,content] of [["question","user","A test question"],["reply","assistant","An offline answer"]]) {
    await host.call("session.appendMessage",{sessionId,turnId,message:{id,role,content,status:"complete",createdAt:new Date().toISOString()}});
  }
  await host.call("session.endTurn",{turnId,status:"completed"});
  const {notifications}=await host.call("notification.list",{unreadOnly:true});
  const row=notifications.find(item=>item.turnId===turnId);
  assert.ok(row);assert.equal(row.assistantReply,true);assert.equal(row.assistantReport,undefined);
  assert.doesNotMatch(JSON.stringify(row),/offline answer|test question/);
  await host.call("notification.markRead",{id:row.id});
  const after=await host.call("notification.list",{unreadOnly:true});
  assert.ok(after.notifications.every(item=>item.id!==row.id));
});

test("agent_end flushes queued assistant message_end before session.endTurn evaluates unread replies", async (t) => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "assistant-unread-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const order = [];
  const sentNotifications = [];
  let hasAssistantRow = false;
  const activeTurns = new Map([["assistant-1", "turn-1"]]);
  const coordination = createSessionCoordination({
    activeTurns,
    getMainWindow: () => null,
    getViewingSessionId: () => "other-session",
  });
  const runtimeState = {
    host: {
      isAvailable: () => true,
      async call(method, params) {
        order.push(method);
        if (method === "session.appendMessage" && params?.message?.role === "assistant") {
          hasAssistantRow = true;
          return { ok: true };
        }
        if (method === "session.endTurn") {
          return {
            ok: true,
            ...(hasAssistantRow
              ? {
                  notification: {
                    id: "notif-1",
                    kind: "task.completed",
                    sessionId: "assistant-1",
                    sessionTitle: "Assistant",
                    turnId: params.turnId,
                    createdAt: new Date().toISOString(),
                    readAt: null,
                    assistantReply: true,
                  },
                }
              : {}),
          };
        }
        return {};
      },
    },
  };
  const logger = { app() {} };
  const persistenceOutbox = new PersistenceOutbox(dir, () => {});
  await persistenceOutbox.flush(() => runtimeState.host);
  const shared = {
    runtimeState,
    logger,
    activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(),
    approvedExecutionTurns: new Map(),
    approvedGoalCompletions: new Set(),
    approvedGoalCompletionWrites: new Map(),
    pendingExecutionFinishes: new Map(),
    emitAgentEvent() {},
  };
  const plans = createPlanRuntime({
    ...shared,
    coordination,
    planState: { approvedExecutionDrain: null },
    scheduledRunsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    startedApprovedExecutions: new Set(),
    finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(),
    sendToRenderer(channel, payload) {
      if (payload?.notification) sentNotifications.push([channel, payload.notification]);
    },
    announceTurnEnded() {},
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => ({}),
    isQuitting: () => false,
    flushPendingMessages: async () => {
      await persistenceOutbox.flush(() => runtimeState.host);
    },
  });
  const persistence = createEventPersistence({
    ...shared,
    activeTurns,
    steeringReplies: new Set(),
    activeToolCallKey: coordination.activeToolCallKey,
    planSubmissionTurnKey: coordination.planSubmissionTurnKey,
    inflightCheckpointer: { observe() {}, async flush() {}, settleIf() {}, async flushAll() {}, dispose() {} },
    persistenceOutbox,
    addActiveTurnUsage: coordination.addActiveTurnUsage,
    finishTurn: plans.finishTurn,
    isStaleTerminalEvent: coordination.isStaleTerminalEvent,
    finishApprovedExecution: plans.finishApprovedExecution,
    turnFinalizations: coordination.turnFinalizations,
  });

  // Production event burst: message_end followed immediately by agent_end.
  persistence.persistAgentEvent({
    sessionId: "assistant-1",
    turnId: "turn-1",
    ts: 1,
    event: {
      type: "message_end",
      message: { id: "msg-1", role: "assistant", content: "Done!", status: "complete", createdAt: new Date().toISOString() },
    },
  });
  persistence.persistAgentEvent({
    sessionId: "assistant-1",
    turnId: "turn-1",
    ts: 2,
    event: { type: "agent_end", messageIds: ["msg-1"] },
  });

  await persistence.drainPendingPersistence();

  const appendIndex = order.indexOf("session.appendMessage");
  const endTurnIndex = order.indexOf("session.endTurn");
  assert.ok(appendIndex >= 0, "expected session.appendMessage");
  assert.ok(endTurnIndex >= 0, "expected session.endTurn");
  assert.ok(appendIndex < endTurnIndex, `expected appendMessage before endTurn, got order=${JSON.stringify(order)}`);
  assert.equal(sentNotifications.length, 1, "assistant unread notification must be emitted");
  assert.equal(sentNotifications[0][1].assistantReply, true);
});


