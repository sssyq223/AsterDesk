import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const outboxModule = await import("../electron/main/persistence-outbox.ts");

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const root = { id: "root", role: "user", content: "prompt", createdAt: "2026-01-01T00:00:00Z" };
const end = { type: "agent_end", messageIds: [] };

async function fixture(t, { approved = false, blocked = false, failAnnouncement = false } = {}) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "quit-persistence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [], logs = [], emitted = [], handlers = new Map();
  const archives = new Map(), executionFinish = deferred(), executionStarted = deferred(), appended = deferred();
  const activeTurns = new Map([["s", "turn-s"]]);
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  let onEmit = () => {};
  const runtimeState = { host: {
    isAvailable: () => true,
    async call(method, params) {
      calls.push([method, params]);
      if (method === "session.appendMessage") appended.resolve();
      if (method === "session.endTurn") return { ok: true };
      if (method === "session.saveActiveRevision") {
        const gate = archives.get(params.sessionId);
        gate.started.resolve();
        await gate.done.promise;
        return { saved: { root } };
      }
      if (method === "plans.finishExecution") {
        executionStarted.resolve();
        await executionFinish.promise;
        return {};
      }
      return {};
    },
    async dispose() { calls.push(["host.dispose"]); },
  } };
  const logger = { app: (...args) => logs.push(args) };
  const persistenceOutbox = new outboxModule.PersistenceOutbox(directory, (...args) => logs.push(args));
  const inflightCheckpointer = { observe() {}, async flush() {}, settleIf() {}, async flushAll() {}, dispose() {} };
  const approvedExecutionIdsBySession = new Map(approved ? [["s", "execution"]] : []);
  const approvedExecutionTurns = new Map(approved ? [["execution", { sessionId: "s", turnId: "turn-s", kind: blocked ? "goal" : "plan" }]] : []);
  const shared = {
    runtimeState, logger, activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession, approvedExecutionTurns, approvedGoalCompletions: new Set(),
    approvedGoalCompletionWrites: new Map(), pendingExecutionFinishes: new Map(),
    emitAgentEvent: (envelope) => { emitted.push(envelope); onEmit(envelope); },
  };
  const plans = createPlanRuntime({
    ...shared, coordination, planState: { approvedExecutionDrain: null }, scheduledRunsBySession: new Map(),
    claimedExecutionSessions: new Map(), startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(), inFlightExecutionFinishes: new Set(), sendToRenderer() {},
    announceTurnEnded() { if (failAnnouncement) throw new Error("announcement failed"); },
    acquireSessionOperation: coordination.acquireSessionOperation, resolveAgentRuntimeLaunch: async () => ({}),
    isQuitting: () => state.quitting,
  });
  const persistence = createEventPersistence({
    ...shared, activeTurns, steeringReplies: new Set(), activeToolCallKey: coordination.activeToolCallKey,
    planSubmissionTurnKey: coordination.planSubmissionTurnKey, inflightCheckpointer, persistenceOutbox,
    addActiveTurnUsage: coordination.addActiveTurnUsage, finishTurn: plans.finishTurn,
    isStaleTerminalEvent: coordination.isStaleTerminalEvent, finishApprovedExecution: plans.finishApprovedExecution,
    turnFinalizations: coordination.turnFinalizations,
  });
  const state = { shutdownComplete: false, shutdownPromise: null, quitting: false, quitConfirmed: true,
    closeBehavior: "quit", tray: null, pluginLauncherAccelerator: null, toggleWindowAccelerator: null };
  const app = { on: (name, handler) => handlers.set(name, handler), quit: () => calls.push(["app.quit"]) };
  const source = readFileSync(new URL("../electron/main/bootstrap/shutdown.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
  const imports = {
    electron: { app, globalShortcut: {} }, "../persistence-outbox": outboxModule,
    "./remote-hosts": { getActiveRemoteHostsBoot: () => null, setActiveRemoteHostsBoot() {} },
  };
  const exports = {};
  new Function("require", "exports", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import: ${id}`);
    return imports[id];
  }, exports);
  const disposable = { dispose() {}, disposeAll() {}, closeAll() {} };
  exports.registerShutdownHandlers({
    hasSingleInstanceLock: true, state, getHost: () => runtimeState.host, getSidecar: () => null,
    getMcpControl: () => null, getLanRemote: () => null, getRelayRemote: () => null,
    activeTurns, persistenceOutbox, inflightCheckpointer, drainPendingPersistence: persistence.drainPendingPersistence,
    pluginPanels: disposable, plugins: disposable, userMcp: disposable, wallpaperEngine: disposable,
    browserPane: disposable, pluginViews: disposable, updater: { ...disposable, isInstallingUpdate: () => false },
    logger, confirmQuitDialog: async () => true,
  });
  function archive(sessionId = "s") {
    const gate = { started: deferred(), done: deferred() };
    archives.set(sessionId, gate);
    t.after(() => gate.done.resolve());
    return gate;
  }
  t.after(() => executionFinish.resolve());
  await persistenceOutbox.flush(() => runtimeState.host);
  return { calls, logs, emitted, state, persistence, plans, coordination, activeTurns, archive, executionFinish, executionStarted, appended, persistenceOutbox, runtimeState, inflightCheckpointer,
    setOnEmit(fn) { onEmit = fn; },
    send(event = end, sessionId = "s") { persistence.persistAgentEvent({ sessionId, turnId: `turn-${sessionId}`, ts: 1, event }); },
    quit() { handlers.get("before-quit")({ preventDefault() {} }); return state.shutdownPromise; },
  };
}

const stopped = (f) => f.calls.some(([method]) => method === "host.dispose");

test("completed turn leaves active map but quit waits for its deferred branch archive", async (t) => {
  const f = await fixture(t);
  const archive = f.archive();
  f.send({ type: "message_end", message: { id: "answer", role: "assistant", content: "done", status: "complete", createdAt: root.createdAt } });
  await f.appended.promise;
  await f.persistenceOutbox.flush(() => f.runtimeState.host);
  f.send();
  await archive.started.promise;
  assert.equal(f.activeTurns.size, 0);
  const quit = f.quit();
  await nextTurn();
  assert.equal(stopped(f), false, "Host must remain alive until archival completes");
  archive.done.resolve();
  await quit;
  assert.equal(stopped(f), true);
  assert.ok(f.calls.findIndex(([m]) => m === "session.appendMessage") < f.calls.findIndex(([m]) => m === "session.saveActiveRevision"));
  assert.equal(f.emitted.at(-1).event.message.id, "root");
});

test("quit covers archival registered before its event-loop yield", async (t) => {
  const f = await fixture(t);
  const archive = f.archive();
  f.send();
  const quit = f.quit();
  await archive.started.promise;
  assert.equal(stopped(f), false);
  archive.done.resolve();
  await quit;
});

test("quit waits for approved execution after turn finalization", async (t) => {
  const f = await fixture(t, { approved: true, blocked: true });
  f.send();
  await f.executionStarted.promise;
  assert.equal(f.activeTurns.size, 0);
  const quit = f.quit();
  await nextTurn();
  assert.equal(stopped(f), false);
  f.executionFinish.resolve();
  await quit;
  const turn = f.calls.find(([m]) => m === "session.endTurn")[1];
  assert.equal(turn.status, "error");
  assert.equal(f.calls.some(([m]) => m === "session.saveActiveRevision"), false);
});

test("a settled rejecting finalizer is logged, released, and does not poison later quit", async (t) => {
  const f = await fixture(t, { failAnnouncement: true, approved: true, blocked: true });
  f.send();
  await nextTurn();
  assert.equal(f.coordination.turnFinalizations.size, 0);
  assert.ok(f.logs.some((row) => row.includes("turn finalization failed") && row.at(-1).data.includes("announcement failed")));
  assert.equal(f.calls.some(([m]) => m === "plans.finishExecution"), false);
  await f.quit();
  assert.equal(stopped(f), true);
});

test("drain includes a second terminal task registered while the first archive completes", async (t) => {
  const f = await fixture(t);
  const first = f.archive(), second = f.archive("second");
  f.setOnEmit(() => {
    f.setOnEmit(() => {});
    f.activeTurns.set("second", "turn-second");
    f.send(end, "second");
  });
  f.send();
  await first.started.promise;
  const quit = f.quit();
  first.done.resolve();
  await second.started.promise;
  assert.equal(stopped(f), false);
  second.done.resolve();
  await quit;
  assert.equal(stopped(f), true);
});

test("idle quit takes the no-pending path without archival or terminal calls", async (t) => {
  const f = await fixture(t);
  f.activeTurns.clear();
  await f.quit();
  assert.deepEqual(f.calls.map(([method]) => method), ["host.dispose", "app.quit"]);
});

for (const code of ["TURN_ABORTED", "PROVIDER_ERROR"]) {
  test(`error ${code} preserves terminal status and never archives`, async (t) => {
    const f = await fixture(t);
    f.send({ type: "error", error: { code, message: code, retriable: false } });
    await nextTurn();
    await f.quit();
    assert.equal(f.calls.find(([m]) => m === "session.endTurn")[1].status, code === "TURN_ABORTED" ? "aborted" : "error");
    assert.equal(f.calls.some(([m]) => m === "session.saveActiveRevision"), false);
  });
}


test("approved completion preserves status and drains both execution and archive", async (t) => {
  const f = await fixture(t, { approved: true });
  const archive = f.archive();
  f.send();
  await f.executionStarted.promise;
  await archive.started.promise;
  const quit = f.quit();
  archive.done.resolve();
  await nextTurn();
  assert.equal(stopped(f), false, "execution continuation still owns Host work");
  f.executionFinish.resolve();
  await quit;
  assert.equal(f.calls.find(([m]) => m === "plans.finishExecution")[1].status, "completed");
  assert.equal(f.calls.find(([m]) => m === "session.endTurn")[1].status, "completed");
  assert.ok(f.calls.findIndex(([m]) => m === "session.endTurn") < f.calls.findIndex(([m]) => m === "plans.finishExecution"));
});

test("archive failure stays observable and does not leave a stale task after drain", async (t) => {
  const f = await fixture(t);
  const archive = f.archive();
  f.send();
  await archive.started.promise;
  const quit = f.quit();
  archive.done.reject(new Error("archive unavailable"));
  await quit;
  assert.ok(f.logs.some((row) => row.includes("save active regenerate branch failed") && row.at(-1).data.includes("archive unavailable")));
  await f.persistence.drainPendingPersistence();
  assert.equal(stopped(f), true);
});

test("shutdown reads existing finalization claims and logs a rejection before cleanup", async (t) => {
  const f = await fixture(t);
  f.activeTurns.clear();
  const gate = deferred();
  const record = gate.promise.finally(() => f.coordination.turnFinalizations.delete("s:turn-s"));
  f.coordination.turnFinalizations.set("s:turn-s", record);
  const quit = f.quit();
  await nextTurn();
  assert.equal(stopped(f), false);
  const failure = new Error("terminal persistence failed");
  gate.reject(failure);
  await quit;
  assert.ok(f.logs.some((row) => row.includes("pending persistence drain failed") && row.at(-1).data.includes(String(failure))));
  assert.equal(stopped(f), true);
  await f.persistence.drainPendingPersistence();
});

test("an undrainable outbox skips archival without retrying forever", async (t) => {
  const f = await fixture(t);
  f.runtimeState.host.isAvailable = () => false;
  await f.persistenceOutbox.enqueue({ key: "s:pending", sessionId: "s", message: root }, () => f.runtimeState.host);
  f.send();
  await f.quit();
  assert.ok(f.logs.some((row) => row.includes("skipped regenerate branch archive")));
  assert.equal(f.calls.some(([m]) => m === "session.saveActiveRevision"), false);
  assert.equal(f.persistenceOutbox.size(), 1);
});


test("terminal checkpoint rejection is logged and settled before idle Host disposal", async (t) => {
  const f = await fixture(t);
  const checkpoint = deferred();
  const settled = [];
  f.inflightCheckpointer.flush = () => checkpoint.promise;
  f.inflightCheckpointer.settleIf = (...args) => settled.push(args);
  f.activeTurns.clear();
  f.send({ type: "message_end", message: { id: "answer", role: "assistant", content: "done", status: "complete", createdAt: root.createdAt } });
  await f.appended.promise;
  await f.persistenceOutbox.flush(() => f.runtimeState.host);
  const quit = f.quit();
  await nextTurn();
  assert.equal(stopped(f), false);
  checkpoint.reject(new Error("checkpoint unavailable"));
  await quit;
  assert.deepEqual(settled, [["s", "answer"]]);
  assert.ok(f.logs.some((row) => row.includes("final message checkpoint failed") && row.at(-1).data.includes("checkpoint unavailable")));
  assert.equal(stopped(f), true);
});
