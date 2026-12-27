import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";
import * as shared from "@asterdesk/shared";
import * as hostRuntime from "@asterdesk/host-runtime";
const { IPC } = shared;

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
register(new URL("./helpers/agent-host-source-hooks.mjs", import.meta.url));
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const expertSupervisor = await import("../electron/main/runtime/expert-supervisor.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createAgentHostBridge } = await import("../electron/main/agent-host-bridge.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
// Execute the complete production module. Startup-only Electron/provider imports
// are inert: this fixture wires a synthetic transport and never launches a process.
const source = readFileSync(new URL("../electron/main/runtime/sidecar.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} }).outputText;
const exports = {};
new Function("require", "exports", compiled)((name) => {
  if (name === "@asterdesk/shared") return shared;
  if (name === "@asterdesk/host-runtime") return hostRuntime;
  if (name === "./expert-supervisor") return expertSupervisor;
  if (name === "../logger") return { redactValue: (value) => value, summarizeToolResult: () => ({}) };
  return new Proxy({}, { get: (_, key) => () => { throw new Error(`Unexpected startup dependency: ${name}.${String(key)}`); } });
}, exports);
const { createSidecarRuntime } = exports;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function fixture() {
  let state = { activeSessionId: "unrelated", agentStatuses: {}, runningSessions: {}, sessionOutcomes: {},
    latestTurnResults: {}, pendingPermissions: {}, pendingAsks: {},
    refreshSessions: async () => {}, refreshQueuedPrompts: async () => {} };
  const events = createEventsSlice({ get: () => state,
    set: update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
    runtime: { submittedComposerDrafts: new Map(), liveSessionTranscripts: new Set(), cacheBackgroundTranscriptEvent() {} },
    withoutRecordKey: (record, key) => { const next = { ...record }; delete next[key]; return next; },
    flushPendingSessionConfiguration: async () => {}, triggerAutoTitleSummarization: async () => {} });
  Object.assign(state, events);
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const writes = [], terminals = [], announcements = [], restarts = [], settlements = [];
  let abortGate, endGate;
  const host = { async call(method, params) {
    if (method === "plans.abort") { if (abortGate) await abortGate.promise; return {}; }
    if (method === "session.endTurn") { writes.push(params); if (endGate) await endGate.promise; return { ok: true }; }
    if (method === "session.queueList") return { entries: [] };
    throw new Error(`Unexpected host RPC: ${method}`);
  } };
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host,
    isSessionBusy: coordination.isSessionBusy, log() {}, invoke: async () => { throw new Error("No dispatch expected"); } });
  const runtimeState = { host, agentHostBridge: bridge, sidecar: null };
  const sendToRenderer = (channel, envelope) => {
    if (channel !== IPC.event.agentMessage) return;
    if (["error", "agent_end"].includes(envelope.event.type)) {
      assert.equal(activeTurns.get(envelope.sessionId), envelope.turnId, "broadcast before ownership release");
      assert.equal(coordination.isSessionBusy(envelope.sessionId), true, "terminal must not bypass hold");
      terminals.push(envelope);
    }
    events.handleAgentEvent(envelope);
  };
  let sidecarRuntime;
  const plans = createPlanRuntime({ runtimeState, planState: { approvedExecutionDrain: null },
    logger: { app() {} }, sendToRenderer, coordination,
    scheduledRunsBySession: new Map(), activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(), approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(),
    announceTurnEnded: payload => announcements.push(payload),
    emitAgentEvent: envelope => sidecarRuntime.emitAgentEvent(envelope),
    acquireSessionOperation: coordination.acquireSessionOperation, resolveAgentRuntimeLaunch: async () => {}, isQuitting: () => false });
  sidecarRuntime = createSidecarRuntime({ runtimeState, activeTurns, steeringReplies: new Set(),
    logger: { app() {}, flushChild() {} }, sendToRenderer,
    persistAgentEvent: envelope => {
      assert.notEqual(envelope.event.type, "write_progress", "previews must bypass persistence");
      if (["agent_end", "error"].includes(envelope.event.type) && !coordination.isStaleTerminalEvent(envelope)) {
        settlements.push(plans.finishTurn(envelope.sessionId, envelope.event.type === "error" ? "error" : "completed",
          envelope.event.error?.code, { turnId: envelope.turnId, terminalEventReceived: true }));
      }
    },
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    inflightCheckpointer: { flush: async () => {}, settle() {} },
    finishTurn: (...args) => { const pending = plans.finishTurn(...args); settlements.push(pending); return pending; },
    finishApprovedExecution: async () => {}, superviseRestart: async kind => { restarts.push(kind); },
    isStaleTerminalEvent: coordination.isStaleTerminalEvent, isQuitting: () => false, isAssistantSession: async () => false });
  const transport = {};
  transport.setAssistantSessionResolver = () => {};
  transport.onNotification = fn => { transport.notify = fn; };
  transport.onExit = fn => { transport.exit = fn; };
  runtimeState.sidecar = transport;
  sidecarRuntime.wireSidecar(transport);
  const start = (sessionId = "s", turnId = "old") => {
    activeTurns.set(sessionId, turnId);
    transport.notify("agent.event", { sessionId, turnId, ts: 1, event: { type: "agent_start" } });
    transport.notify("agent.event", { sessionId, turnId, ts: 2, event: { type: "status", status: {
      isRunning: true, currentTurnId: turnId, turnStartedAt: 1, activity: { phase: "retrying", attempt: 8, since: 2, retryDelayMs: 1000 } } } });
  };
  const crash = (extra = {}) => transport.exit({ code: 1, signal: null, intentional: false, stderrTail: "", ...extra });
  const drain = async () => { await setImmediate(); await Promise.all(settlements); await setImmediate(); };
  return { state: () => state, activeTurns, coordination, runtimeState, transport, start, crash, drain,
    progress: events.getWriteProgress(),
    writes, terminals, announcements, restarts, bridge, finishTurn: plans.finishTurn,
    blockAbort: () => (abortGate = deferred()), blockEnd: () => (endGate = deferred()) };
}

test("background write previews respect message, retry, turn and sidecar boundaries", async () => {
  const f = fixture(); f.start();
  const send = (event, turnId = "old") => f.transport.notify("agent.event", { sessionId: "s", turnId, ts: 10, event });
  const message = { id: "m", role: "assistant", content: "", status: "streaming" };
  const preview = { type: "write_progress", messageId: "m", toolCallId: "w", toolName: "PatchEdit", lines: 5 };
  const snapshot = () => f.progress.getSnapshot("s", "w");
  send({ type: "message_start", message });
  const before = f.state();
  send(preview);
  assert.equal(snapshot()?.lines, 5);
  assert.equal(f.state(), before);
  send({ ...preview, lines: 10 }, "stale");
  send({ ...preview, messageId: "another", lines: 15 });
  assert.equal(snapshot()?.lines, 5);
  send({ type: "status", status: { isRunning: true, currentTurnId: "old", activity: { phase: "retrying", since: 10 } } });
  send(preview);
  assert.equal(snapshot(), undefined);
  send({ type: "message_update", message });
  send({ ...preview, lines: 1 });
  assert.equal(snapshot()?.lines, 1);
  f.crash(); await f.drain();
  assert.equal(snapshot(), undefined);
  send(preview);
  assert.equal(snapshot(), undefined);
});

test("write counts follow individual calls across message completion and execution", () => {
  const { progress } = fixture();
  const send = event => progress.observe({ sessionId: "s", ts: 10, event });
  const message = { id: "m", role: "assistant", content: "", status: "streaming" };
  const preview = { type: "write_progress", messageId: "m", toolCallId: "one", toolName: "Edit", path: "same.ts", lines: 5 };
  send({ type: "message_start", message });
  send(preview);
  send({ ...preview, toolCallId: "two", toolName: "PatchEdit", lines: 8 });
  const pending = progress.getPending("s");
  assert.deepEqual(pending.map(row => row.toolCallId), ["one", "two"]);
  let otherUpdates = 0;
  const unsubscribe = progress.subscribe("s", () => otherUpdates++, "two");
  send({ ...preview, lines: 6 });
  assert.equal(progress.getPending("s"), pending);
  assert.equal(otherUpdates, 0);
  send({ type: "message_end", message: { ...message, status: "complete" } });
  send(preview);
  send({ type: "tool_start", toolName: "Read", toolCallId: "unrelated", args: {} });
  assert.equal(progress.getPending("s"), pending);
  send({ type: "tool_start", toolName: "Edit", toolCallId: "one", args: {} });
  assert.deepEqual(progress.getPending("s").map(row => row.toolCallId), ["two"]);
  assert.equal(progress.getSnapshot("s", "one").lines, 6);
  send({ type: "tool_end", toolCallId: "one", result: {}, isError: true });
  assert.equal(progress.getSnapshot("s", "one"), undefined);
  assert.equal(progress.getSnapshot("s", "two").lines, 8);
  send({ type: "turn_start" });
  assert.equal(otherUpdates, 1);
  assert.equal(progress.getSnapshot("s", "two"), undefined);
  assert.equal(progress.getPending("s")?.length ?? 0, 0);
  unsubscribe();
});
test("sidecar exit clears only matching renderer retry/running/identity and reports failure", async () => {
  const f = fixture(); f.start();
  f.state().agentStatuses.other = { isRunning: true, currentTurnId: "unaffected", activity: { phase: "retrying" } };
  f.state().runningSessions.other = true;
  f.crash({ code: 2147483651, stderrTail: ["[ERROR:base\\i18n\\icu_util.cc:232] Invalid file descriptor to ICU data received."] });
  await f.drain();
  assert.equal(f.state().runningSessions.s, false);
  assert.equal(f.state().agentStatuses.s.activity, undefined);
  assert.equal(f.state().agentStatuses.s.currentTurnId, undefined);
  assert.equal(f.state().agentStatuses.s.turnStartedAt, undefined);
  assert.equal(f.state().latestTurnResults.s.status, "failed");
  assert.equal(f.terminals[0].event.error.code, "AGENT_UNAVAILABLE");
  assert.match(f.terminals[0].event.error.message, /code 2147483651/);
  assert.match(f.terminals[0].event.error.message, /Invalid file descriptor to ICU data received/);
  assert.deepEqual(f.terminals[0].event.error.details, {
    exitCode: 2147483651,
    stderrTail: ["[ERROR:base\\i18n\\icu_util.cc:232] Invalid file descriptor to ICU data received."],
  });
  assert.equal(f.state().runningSessions.other, true);
  assert.equal(f.writes.length, 1); assert.equal(f.announcements.length, 1);
  assert.equal(f.coordination.isSessionBusy("s"), false);
});

for (const gateName of ["blockAbort", "blockEnd"]) {
  test(`newer same-session turn survives crash cleanup during ${gateName}`, async () => {
    const f = fixture(); f.start(); const gate = f[gateName](); f.crash(); await setImmediate();
    f.activeTurns.set("s", "new");
    Object.assign(f.state().agentStatuses.s, { currentTurnId: "new", activity: { phase: "retrying", attempt: 1 } });
    gate.resolve({}); await f.drain();
    assert.equal(f.activeTurns.get("s"), "new");
    assert.equal(f.state().runningSessions.s, true);
    assert.equal(f.state().agentStatuses.s.activity.attempt, 1);
    assert.equal(f.terminals.length, 0);
  });
}

test("multiple active sessions each receive one terminal despite duplicate close/error", async () => {
  const f = fixture(); f.start("s", "one"); f.start("s2", "two");
  f.crash(); f.crash(); await f.drain(); f.crash();
  assert.deepEqual(f.terminals.map(e => [e.sessionId, e.turnId]), [["s", "one"], ["s2", "two"]]);
  assert.equal(f.writes.length, 2); assert.equal(f.announcements.length, 2); assert.equal(f.restarts.length, 1);
  assert.equal(f.state().runningSessions.s2, false);
});

for (const kind of ["intentional", "replaced"]) {
  test(`${kind} sidecar exit cannot terminate live turns`, async () => {
    const f = fixture(); f.start();
    if (kind === "replaced") f.runtimeState.sidecar = {};
    f.crash({ intentional: kind === "intentional" }); await f.drain();
    assert.equal(f.terminals.length, 0); assert.equal(f.writes.length, 0);
    assert.equal(f.state().runningSessions.s, true);
  });
}

test("normal terminal followed by exit during finalization stays completed without duplicate", async () => {
  const f = fixture(); f.start(); const gate = f.blockEnd();
  f.transport.notify("agent.event", { sessionId: "s", turnId: "old", ts: 3, event: { type: "agent_end", messageIds: [] } });
  await setImmediate(); f.crash(); await setImmediate(); gate.resolve({}); await f.drain();
  assert.equal(f.terminals.length, 1); assert.equal(f.terminals[0].event.type, "agent_end");
  assert.equal(f.state().latestTurnResults.s.status, "completed");
  assert.equal(f.writes.length, 1); assert.equal(f.announcements.length, 1);
});


test("dead transport cannot publish a late successful end while crash settlement awaits", async () => {
  const f = fixture(); f.start(); const gate = f.blockEnd(); f.crash(); await setImmediate();
  assert.equal(f.coordination.isSessionBusy("s"), true);
  f.transport.notify("agent.event", { sessionId: "s", turnId: "old", ts: 3, event: { type: "agent_end", messageIds: [] } });
  assert.equal(f.terminals.length, 0);
  gate.resolve({}); await f.drain();
  assert.equal(f.terminals.length, 1); assert.equal(f.terminals[0].event.type, "error");
  assert.equal(f.state().latestTurnResults.s.status, "failed");
  assert.equal(f.writes[0].status, "aborted", "durable interruption semantics remain unchanged");
  assert.equal(f.writes[0].recoverInflight, true);
  assert.equal(f.announcements[0].reason, "aborted");
});


for (const settledBeforeExit of [false, true]) {
  test(`RPC rejection claims finalization before crash cleanup: settled=${settledBeforeExit}`, async () => {
    const f = fixture(); f.start();
    const gate = settledBeforeExit ? null : f.blockEnd();
    const pending = f.finishTurn("s", "error", "AGENT_UNAVAILABLE", { turnId: "old" });
    if (settledBeforeExit) await pending;
    else await setImmediate();
    f.crash(); await setImmediate(); gate?.resolve({}); await pending; await f.drain();
    assert.equal(f.activeTurns.has("s"), false);
    assert.equal(f.state().runningSessions.s, false);
    assert.equal(f.state().agentStatuses.s.activity, undefined);
    assert.equal(f.state().agentStatuses.s.currentTurnId, undefined);
    assert.equal(f.terminals.length, 1);
    assert.equal(f.terminals[0].event.error.code, "AGENT_UNAVAILABLE");
    assert.equal(f.writes.length, 1); assert.equal(f.announcements.length, 1);
  });
}

test("RPC rejection finalization never clears a replacement turn", async () => {
  const f = fixture(); f.start(); const gate = f.blockEnd();
  const pending = f.finishTurn("s", "error", "AGENT_UNAVAILABLE", { turnId: "old" });
  await setImmediate(); f.activeTurns.set("s", "new");
  Object.assign(f.state().agentStatuses.s, { currentTurnId: "new", activity: { phase: "retrying", attempt: 1 } });
  gate.resolve({}); await pending;
  assert.equal(f.terminals.length, 0); assert.equal(f.state().runningSessions.s, true);
  assert.equal(f.state().agentStatuses.s.currentTurnId, "new");
});


for (const receivedFirst of [true, false]) {
  test(`runtime error receipt prevents duplicate fallback: receivedFirst=${receivedFirst}`, async () => {
    const f = fixture(); f.start(); const gate = f.blockEnd();
    let pending;
    if (!receivedFirst) pending = f.finishTurn("s", "error", "AGENT_UNAVAILABLE", { turnId: "old" });
    f.transport.notify("agent.event", { sessionId: "s", turnId: "old", ts: 3,
      event: { type: "error", error: { code: "PROVIDER_ERROR", message: "synthetic failure" } } });
    if (receivedFirst) pending = f.finishTurn("s", "error", "AGENT_UNAVAILABLE", { turnId: "old" });
    f.crash(); await setImmediate(); gate.resolve({}); await pending; await f.drain();
    assert.equal(f.terminals.length, 1); assert.equal(f.terminals[0].event.error.code, "PROVIDER_ERROR");
    assert.equal(f.writes.length, 1); assert.equal(f.announcements.length, 1);
  });
}
