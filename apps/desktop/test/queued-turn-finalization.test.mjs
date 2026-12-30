import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
// Node strips the types itself; the hook only supplies the `.ts` extension the
// bundler-style relative imports omit.
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
register(pathToFileURL(join(here, "helpers/agent-host-source-hooks.mjs")));

// Exercise the real plan runtime, the real turn coordination state and the real
// Agent Host bridge, without booting Electron or making a provider request.
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createSessionCoordination } = await import(
  "../electron/main/runtime/session-coordination.ts"
);
const { createAgentHostBridge } = await import(
  "../electron/main/agent-host-bridge.ts"
);
const { IPC } = await import("@asterdesk/shared");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const SESSION = "s1";
const FIRST_TURN = "initial";

function fixture() {
  const activeTurns = new Map([[SESSION, FIRST_TURN]]);
  const persistedQueue = new Map();
  const prompts = [];
  const writes = [];
  const announcements = [];
  let quitting = false;

  const coordination = createSessionCoordination({
    activeTurns,
    getMainWindow: () => null,
    getViewingSessionId: () => null,
  });

  const host = {
    async call(method, params) {
      if (method === "session.get") {
        return { session: { id: params.id, permissionMode: "ask" } };
      }
      if (method === "session.queuePush") {
        persistedQueue.set(params.id, params);
        return {};
      }
      if (method === "session.queueRemove") {
        return { removed: persistedQueue.delete(params.id) };
      }
      if (method === "session.endTurn") {
        const write = deferred();
        writes.push({ ...write, turnId: params.turnId });
        return write.promise;
      }
      if (method === "session.queuePrioritize") {
        return {};
      }
      if (method === "session.queueList") {
        return { entries: [...persistedQueue.values()] };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
  };

  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    // The shared busy check, exactly as the application wires it: a turn whose
    // announcement has not run yet must still hold the queue.
    isSessionBusy: coordination.isSessionBusy,
    log() {},
    async invoke(channel, [request]) {
      assert.equal(channel, IPC.invoke.agentPrompt);
      assert.equal(
        activeTurns.has(request.sessionId),
        false,
        "previous turn must release ownership",
      );
      assert.equal(
        coordination.isSessionBusy(request.sessionId),
        false,
        "finalization must settle before dispatch",
      );
      prompts.push(request);
      const turnId = `runtime-${prompts.length}`;
      activeTurns.set(request.sessionId, turnId);
      bridge.ingest({
        sessionId: request.sessionId,
        turnId,
        ts: Date.now(),
        event: { type: "agent_start" },
      });
      return { accepted: true, turnId };
    },
  });

  const planRuntime = createPlanRuntime({
    runtimeState: { host, agentHostBridge: bridge },
    planState: { approvedExecutionDrain: null },
    logger: { app() {} },
    sendToRenderer() {},
    coordination,
    scheduledRunsBySession: new Map(),
    activeToolCalls: new Map(),
    planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(),
    claimedExecutionSessions: new Map(),
    approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(),
    finishedApprovedExecutions: new Set(),
    dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(),
    pendingExecutionFinishes: new Map(),
    announceTurnEnded: (payload) => announcements.push(payload),
    emitAgentEvent() {},
    acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => {
      throw new Error("not used by this fixture");
    },
    isQuitting: () => quitting,
  });

  bridge.ingest({
    sessionId: SESSION,
    turnId: FIRST_TURN,
    ts: Date.now(),
    event: { type: "agent_start" },
  });

  /**
   * Reproduce one terminal event: the runtime ingests it, then the persistence
   * pass finalizes the turn with the identity the event carried.
   */
  function finish(status = "completed", { deliverTerminal = true } = {}) {
    const turnId = activeTurns.get(SESSION);
    if (status === "aborted") {
      bridge.markAborting(SESSION);
      coordination.lockAbortReason(SESSION, turnId);
    }
    // A real abort can lose this event: `isStaleTerminalEvent` drops a terminal
    // event for a turn main no longer owns, and the runtime may never emit one.
    if (deliverTerminal) {
      bridge.ingest({
        sessionId: SESSION,
        turnId,
        ts: Date.now(),
        event:
          status === "error"
            ? {
                type: "error",
                error: {
                  code: "PROVIDER_ERROR",
                  message: "Fixture failure",
                  retriable: false,
                },
              }
            : { type: "agent_end", messageIds: [] },
      });
    }
    return planRuntime.finishTurn(SESSION, status, undefined, { turnId });
  }

  return {
    bridge,
    coordination,
    activeTurns,
    turnFinalizations: coordination.turnFinalizations,
    persistedQueue,
    prompts,
    announcements,
    writes,
    finish,
    finishTurn: planRuntime.finishTurn,
    setQuitting: (value) => {
      quitting = value;
    },
  };
}

for (const status of ["completed", "error", "aborted"]) {
  test(`queued prompts resume once, in FIFO order, after ${status} turn finalization`, async () => {
    const f = fixture();
    await f.bridge.queue.push({ sessionId: SESSION, content: "first follow-up" });
    await f.bridge.queue.push({ sessionId: SESSION, content: "second follow-up" });
    f.activeTurns.set("s2", "other-session");
    await f.bridge.queue.push({ sessionId: "s2", content: "unrelated follow-up" });

    const pending = f.finish(status);
    assert.equal(
      f.finish(status),
      pending,
      "duplicate terminal handling must share the same write",
    );
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(
      f.prompts.length,
      0,
      "terminal event must not bypass durable finalization",
    );
    assert.equal(f.persistedQueue.size, 3);

    f.writes[0].resolve({ ok: true });
    await pending;
    await setImmediate();
    assert.deepEqual(
      f.prompts.map((p) => p.content),
      ["first follow-up"],
    );
    assert.equal(f.bridge.queue.list(SESSION).length, 1);
    assert.equal(f.bridge.queue.list("s2").length, 1);
    assert.equal(f.persistedQueue.size, 2);
    // One host turn ends once, with the reason it actually ended for.
    assert.deepEqual(f.announcements, [
      { sessionId: SESSION, turnId: FIRST_TURN, reason: status },
    ]);

    const next = f.finish();
    await setImmediate();
    assert.equal(
      f.prompts.length,
      1,
      "remaining queue must wait for the next turn too",
    );
    f.writes[1].resolve({ ok: true });
    await next;
    await setImmediate();
    assert.deepEqual(
      f.prompts.map((p) => p.content),
      ["first follow-up", "second follow-up"],
    );
    assert.equal(f.bridge.queue.list(SESSION).length, 0);
    assert.equal(f.persistedQueue.size, 1);
  });
}

test("a settled persistence failure does not leave the queue asleep", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const pending = f.finish();
  // The finalization claims the turn synchronously but starts its durable write
  // on the next microtask, so the pending write exists one turn of the loop
  // later. This is the window the plan's step 3 is about.
  assert.equal(f.writes.length, 0, "the write is deferred, not skipped");
  await setImmediate();
  assert.equal(f.writes.length, 1);
  f.writes[0].reject(new Error("Fixture persistence failure"));
  await pending;
  await setImmediate();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.turnFinalizations.size, 0);
  // The durable write failed, so the turn is not claimed as settled, but the
  // plugins are still told it ended: the announcement is not conditional on
  // persistence succeeding.
  assert.deepEqual(f.announcements, [
    { sessionId: SESSION, turnId: FIRST_TURN, reason: "completed" },
  ]);
});

test("turn finalization during app shutdown preserves queued work without starting it", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "follow-up" });
  const pending = f.finish();
  f.setQuitting(true);
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.equal(f.prompts.length, 0);
  assert.equal(f.persistedQueue.size, 1);
  assert.equal(f.turnFinalizations.size, 0);
});

test("a cancellation locked before the turn settles decides the announced reason", async () => {
  const f = fixture();
  // The lock is recorded while the cancel request is in flight; the terminal
  // event that arrives afterwards must not restate the abort as a completion.
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const pending = f.finish("completed");
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  assert.deepEqual(f.announcements, [
    { sessionId: SESSION, turnId: FIRST_TURN, reason: "aborted" },
  ]);
  // The lock does not outlive the turn that owns it.
  assert.equal(
    f.coordination.peekAbortReason(SESSION, FIRST_TURN),
    undefined,
  );
});

test("a terminal event naming a turn that no longer owns the session settles nothing", async () => {
  const f = fixture();
  const first = f.finish();
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await first;
  await setImmediate();
  assert.equal(f.announcements.length, 1);

  // The finished turn no longer owns the session, so a repeated terminal event
  // opens no second finalization: no extra durable write, no second
  // announcement, and no new record to hold the queue.
  const repeated = f.finish();
  await repeated;
  await setImmediate();
  assert.equal(f.writes.length, 1, "no second durable endTurn may be issued");
  assert.equal(f.announcements.length, 1);
  assert.equal(f.turnFinalizations.size, 0);
});

test("a turn whose session moved on releases its waiters and its cancellation lock", async () => {
  const f = fixture();
  const NEXT_TURN = "next";
  // The turn was cancelled while it ran, and a plan submission is waiting for it
  // to settle before it may dispatch.
  f.coordination.lockAbortReason(SESSION, FIRST_TURN);
  const settlement = f.coordination.waitForTurnSettlement(SESSION, FIRST_TURN);
  let settled = false;
  void settlement.then(() => {
    settled = true;
  });

  // The session moved on before this turn could finalize itself: the crash
  // cleanup and the finalizer both refuse a settlement for a turn that no longer
  // owns the session, so only the refusal path can drop its records.
  f.activeTurns.set(SESSION, NEXT_TURN);
  await f.finishTurn(SESSION, "aborted", "PLAN_APPROVAL_INTERRUPTED", {
    turnId: FIRST_TURN,
  });
  await setImmediate();

  assert.equal(settled, true, "the settlement waiter must not be stranded");
  assert.equal(
    f.coordination.peekAbortReason(SESSION, FIRST_TURN),
    undefined,
    "the cancellation lock must not outlive its turn",
  );
  assert.equal(f.turnFinalizations.size, 0, "no finalization record is opened");
  assert.equal(f.announcements.length, 0, "a refused settlement announces nothing");
  assert.equal(
    f.coordination.isActiveTurn(SESSION, NEXT_TURN),
    true,
    "the newer turn keeps the session",
  );
});

test("a promoted queue resumes even when no terminal event reaches Agent Host", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "promoted follow-up" });
  const [entry] = f.bridge.queue.list(SESSION);
  assert.ok(entry, "the queued row must be listed before it is promoted");
  // Send now, exactly as the renderer asks for it.
  await f.bridge.queue.prioritize(entry.id);

  // Abort: `isStaleTerminalEvent` drops the `agent_end` once main no longer owns
  // the turn, and the runtime does not have to emit one at all. The settlement
  // alone must release the queue.
  const pending = f.finish("aborted", { deliverTerminal: false });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();

  assert.deepEqual(
    f.prompts.map((prompt) => prompt.content),
    ["promoted follow-up"],
    "a settled turn must start the promoted row without its terminal event",
  );
  assert.equal(f.bridge.queue.list(SESSION).length, 0);
  assert.equal(f.persistedQueue.size, 0, "the started row leaves the durable queue");
});

test("a stalled turn that main finalized never blocks the queue after a restart of the session's work", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "waiting follow-up" });
  const pending = f.finish("aborted", { deliverTerminal: false });
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await pending;
  await setImmediate();
  // The session must be reported idle again: `isSessionBusy` reads the runtime's
  // own turn map, and Agent Host must not keep a settled turn active.
  assert.equal(f.coordination.isActiveTurn(SESSION, FIRST_TURN), false);
  assert.deepEqual(f.prompts.map((prompt) => prompt.content), ["waiting follow-up"]);
});

for (const status of ["aborted", "error"]) {
  test(`restored queue: ${status} -> ordinary prompt stays held -> explicit queue send resumes one FIFO entry`, async () => {
    const f = fixture();
    await f.bridge.queue.push({ sessionId: SESSION, content: "first" });
    await f.bridge.queue.push({ sessionId: SESSION, content: "second" });
    await f.bridge.agentHost.start(); // simulate persisted held records, never real storage
    const stopped = f.finish(status, { deliverTerminal: false });
    await setImmediate();
    f.writes[0].resolve({ ok: true });
    await stopped;
    await setImmediate();
    assert.equal(f.prompts.length, 0);

    const turnId = "local-continue";
    f.activeTurns.set(SESSION, turnId);
    f.bridge.ingest({ sessionId: SESSION, turnId, ts: Date.now(), event: { type: "agent_start" } });
    f.bridge.acceptLocalPrompt({ sessionId: SESSION, content: "continue" }, { accepted: true, turnId });
    await setImmediate();
    assert.equal(f.prompts.length, 0, "an ordinary prompt ACK must not dispatch restored work");
    const ordinaryEnded = f.finish();
    await setImmediate();
    f.writes[1].resolve({ ok: true });
    await ordinaryEnded;
    await setImmediate();
    const first = f.bridge.queue.list(SESSION)[0];
    assert.ok(first, "the restored queue head must remain available");
    await f.bridge.queue.prioritize(first.id);
    await setImmediate();
    assert.deepEqual(f.prompts.map((p) => p.content), ["first"]);
    f.bridge.acceptLocalPrompt({ sessionId: SESSION, content: "continue" }, { accepted: true, turnId });
    f.bridge.endTurn(SESSION, turnId, "completed");
    f.bridge.ingest({ sessionId: SESSION, turnId, ts: Date.now(), event: { type: "agent_end", messageIds: [] } });
    await setImmediate();
    assert.deepEqual(f.prompts.map((p) => p.content), ["first"]);
    const next = f.finish();
    await setImmediate();
    f.writes[2].resolve({ ok: true });
    await next;
    await setImmediate();
    assert.deepEqual(f.prompts.map((p) => p.content), ["first", "second"]);
  });
}

for (const result of [undefined, { accepted: false, turnId: "continue" }, { turnId: "continue" }, { accepted: true }, { accepted: true, turnId: 123 }, { accepted: true, turnId: " " }]) {
  test(`continue failure/unknown ACK stays held: ${JSON.stringify(result)}`, async () => {
    const f = fixture();
    await f.bridge.queue.push({ sessionId: SESSION, content: "held" });
    await f.bridge.agentHost.start();
    f.bridge.acceptLocalPrompt({ sessionId: SESSION, content: "continue" }, result);
    const ended = f.finish("error");
    await setImmediate();
    f.writes[0].resolve({ ok: true });
    await ended;
    await setImmediate();
    assert.equal(f.prompts.length, 0);
    assert.equal(f.persistedQueue.size, 1);
  });
}

test("collaboration prompt ACK does not authorize held local work", async () => {
  const f = fixture();
  await f.bridge.queue.push({ sessionId: SESSION, content: "held" });
  await f.bridge.agentHost.start();
  f.bridge.acceptLocalPrompt({ sessionId: SESSION, content: "internal", sessionMessageId: "ledger-id" }, { accepted: true, turnId: FIRST_TURN });
  const ended = f.finish();
  await setImmediate();
  f.writes[0].resolve({ ok: true });
  await ended;
  await setImmediate();
  assert.equal(f.prompts.length, 0);
});

test("only positive local renderer prompt completion reaches the resume hook, never internal/remote invokes", async () => {
  // Evaluate the actual registrar seam without importing Electron or boot code.
  const source = readFileSync(new URL("../electron/main/ipc/register.ts", import.meta.url), "utf8");
  const seam = source.slice(source.indexOf("  const ipcHandlers ="), source.indexOf("  const handleWithEvent ="));
  const compiled = ts.transpileModule(`${seam}\nreturn { handle, ipcHandlers };`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const renderer = new Map();
  const resumed = [];
  const marked = [];
  const local = Symbol("local");
  let route = local;
  const host = {};
  const registrar = new Function("ipcMain", "traySessions", "getBackendRouter", "ROUTE_LOCAL", "wrap", "getAgentHostBridge", "IPC", "getHost", "observeNativeNotificationResolution", "dependencies", "markLocalUserPrompt", compiled)(
    { handle: (channel, fn) => renderer.set(channel, fn) }, { observeInvoke() {} },
    () => ({ route: async () => route }), local, (fn) => fn(),
    () => ({ acceptLocalPrompt: (req, result) => { if (result?.accepted === true && result.turnId) resumed.push(req.sessionId); } }), IPC,
    () => host, () => {}, {}, (request) => marked.push(request),
  );
  const request = { sessionId: SESSION, content: "continue" };
  let ack = { accepted: true, turnId: "continued" };
  registrar.handle(IPC.invoke.agentPrompt, async () => ack);
  await registrar.ipcHandlers.get(IPC.invoke.agentPrompt)(request);
  assert.deepEqual(resumed, [], "internal invocation is not user authorization");
  route = { value: ack };
  await renderer.get(IPC.invoke.agentPrompt)({}, request);
  assert.deepEqual(resumed, [], "remote routing cannot resume local work");
  assert.deepEqual(marked, [], "internal and remote invokes never mark a local user prompt");
  route = local;
  ack = { accepted: false, turnId: "continued" };
  await renderer.get(IPC.invoke.agentPrompt)({}, request);
  assert.deepEqual(resumed, []);
  registrar.handle(IPC.invoke.agentPrompt, async () => { throw new Error("lost ACK"); });
  await assert.rejects(renderer.get(IPC.invoke.agentPrompt)({}, request), /lost ACK/);
  assert.deepEqual(resumed, []);
  registrar.handle(IPC.invoke.agentPrompt, async () => ({ accepted: true, turnId: "continued" }));
  await renderer.get(IPC.invoke.agentPrompt)({}, request);
  assert.deepEqual(resumed, [SESSION]);
  assert.deepEqual(marked, [request, request, request], "all local renderer attempts are marked before their outcomes settle");
});

test("bridge projects receipts and rejects queue cancellation before touching delivered collaboration content", async () => {
  const persisted = new Map(), cancellations = [];
  const ack = deferred();
  let steerCalls = 0, failRemoval = true;
  const host = { async call(method, params) {
    if (method === "session.get") return { session: { id: "s1", permissionMode: "ask" } };
    if (method === "session.queuePush") { persisted.set(params.id, params); return {}; }
    if (method === "session.queueList") return { entries: [...persisted.values()] };
    if (method === "session.queueRemove") {
      if (failRemoval) throw new Error("disk full");
      return { removed: persisted.delete(params.id) };
    }
    if (method === "session.collaboration.cancel") { cancellations.push(params); return {}; }
    throw new Error(`Unexpected host call: ${method}`);
  } };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke, getHost: () => host, isSessionBusy: () => true, log() {},
    async invoke(channel) {
      assert.equal(channel, IPC.invoke.agentSteer, "queue actions never stop/abort the running turn");
      return ++steerCalls === 1 ? ack.promise : { accepted: true };
    },
  });
  bridge.ingest({ sessionId: "s1", turnId: "active", ts: Date.now(), event: { type: "agent_start" } });
  const entry = await bridge.queue.push({ sessionId: "s1", content: "message", sessionMessageId: "body-id" });
  const sending = bridge.queue.prioritize(entry.id, true, "active");
  const failed = assert.rejects(sending);
  await setImmediate();
  assert.equal(bridge.queue.list("s1")[0].queueStatus, "sending");
  await assert.rejects(bridge.queue.remove(entry.id));
  ack.reject(new Error("lost ACK"));
  await failed;
  assert.equal(bridge.queue.list("s1")[0].queueStatus, "ambiguous");
  await assert.rejects(bridge.queue.remove(entry.id));
  assert.deepEqual(await bridge.queue.prioritize(entry.id, true, "active"), { delivery: "steered", cleanupPending: true });
  assert.equal(bridge.queue.list("s1")[0].queueStatus, "delivered");
  await assert.rejects(bridge.queue.remove(entry.id));
  assert.deepEqual(cancellations, []);
  assert.equal(persisted.size, 1);
  failRemoval = false;
  await bridge.queue.prioritize(entry.id, true, "active");
  await bridge.queue.prioritize(entry.id, true, "active");
  assert.equal(steerCalls, 2, "receipt cleanup never re-injects");
  assert.equal(persisted.size, 0);
  assert.deepEqual(cancellations, []);
});

test("bridge collaboration cancellation rejection preserves promoted message and edit draft; retry commits once", async () => {
  const { createQueueSlice } = await import("../src/stores/slices/queue-slice.ts");
  const { api } = await import("../src/lib/api.ts");
  const originalRemove = api.removeQueuedPrompt, originalList = api.listQueuedPrompts;
  try {
    for (const action of ["removeQueuedPrompt", "editQueuedPrompt"]) {
      const persisted = new Map(), calls = [], toasts = [];
      let rejectCancellation = true, bodyStatus = "queued";
      const commit = deferred();
      const draft = { text: "original draft", fileReferences: [{ kind: "image", path: "x.png", name: "x.png" }] };
      const host = { async call(method, params) {
        if (method === "session.get") return { session: { id: "s1", permissionMode: "ask" } };
        if (method === "session.queuePush") { persisted.set(params.id, params); return {}; }
        if (method === "session.queueList") return { entries: [...persisted.values()] };
        if (method === "session.queuePrioritize") return {};
        if (method === "session.queueRemove") assert.fail("collaboration transaction already removes the durable queue row");
        if (method === "session.collaboration.cancel") {
          calls.push(params);
          if (rejectCancellation) throw new Error("collaboration cancellation rejected");
          await commit.promise;
          // Model settlement.rs: cancellation and durable queue deletion commit together.
          for (const [id, row] of persisted) if (row.sessionMessageId === params.messageId) persisted.delete(id);
          bodyStatus = "cancelled";
          return { messageIds: [params.messageId], runningTurnIds: [] };
        }
        throw new Error(`Unexpected host call: ${method}`);
      } };
      const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host,
        isSessionBusy: () => true, log() {}, async invoke() { assert.fail("cancellation must not send or stop"); } });
      const entry = await bridge.queue.push({ sessionId: "s1", content: draft.text,
        sessionMessageId: "body-id", attachments: draft.fileReferences });
      await bridge.queue.prioritize(entry.id);
      let state = { activeSessionId: "s1", queuedPrompts: {}, composerPrefill: null,
        showToast: (message) => toasts.push(message) };
      const slice = createQueueSlice({ get: () => state,
        set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
        runtime: {}, promptAttachmentsFromDraft: (refs) => refs });
      state = { ...state, ...slice };
      api.removeQueuedPrompt = (id) => bridge.queue.remove(id);
      api.listQueuedPrompts = async (sessionId) => ({ entries: bridge.queue.list(sessionId) });
      await slice.refreshQueuedPrompts("s1");
      assert.equal(state.queuedPrompts.s1[0].queueStatus, "promoted");
      await slice[action](entry.id);
      await setImmediate(); // Include the rejection refresh, not just the optimistic mirror.
      assert.equal(calls.length, 1);
      assert.equal(persisted.size, 1);
      assert.equal(bodyStatus, "queued");
      assert.equal(bridge.queue.list("s1")[0].content, draft.text);
      assert.deepEqual(state.queuedPrompts.s1[0].draft, draft);
      assert.equal(state.composerPrefill, null);
      assert.equal(toasts.length, 1);
      rejectCancellation = false;
      const removing = slice[action](entry.id);
      await setImmediate();
      assert.deepEqual(state.queuedPrompts.s1[0].draft, draft);
      let sendSettled = false;
      const racingSend = bridge.queue.prioritize(entry.id, true, null).then(() => { sendSettled = true; });
      await setImmediate();
      assert.equal(sendSettled, false, "admission stays held across collaboration IO");
      commit.resolve();
      await removing;
      await racingSend; // Terminal cancellation cannot replay the collaboration input.
      assert.equal(calls.length, 2);
      assert.equal(bodyStatus, "cancelled");
      assert.equal(persisted.size, 0);
      assert.deepEqual(bridge.queue.list("s1"), []);
      assert.equal(state.queuedPrompts.s1, undefined);
      if (action === "editQueuedPrompt") assert.deepEqual(state.composerPrefill, { sessionId: "s1", onlyWhenEmpty: true, ...draft });
      else assert.equal(state.composerPrefill, null);
      await bridge.queue.remove(entry.id); // Idempotent, no repeated collaboration delivery/cancel.
      assert.equal(calls.length, 2);
    }
  } finally { api.removeQueuedPrompt = originalRemove; api.listQueuedPrompts = originalList; }
});


for (const fails of [false, true]) test('queued startup notifies before runtime preparation completes: failure=' + fails, async () => {
  const gate = deferred();
  const notifications = [], prompts = [];
  let busy = true;
  const safety = setTimeout(() => gate.resolve(), 5000);
  const host = { async call(method, params) {
    if (method === 'session.get') return { session: { id: params.id, permissionMode: 'ask' } };
    if (method === 'session.queueList') return { entries: [] };
    return {};
  } };
  const bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host,
    isSessionBusy: () => busy, log() {},
    onQueueChange: event => notifications.push(event),
    async invoke(_channel, [request]) {
      prompts.push(request);
      await gate.promise;
      if (fails) throw new Error('prepare failed');
      return { turnId: request.turnId };
    },
  });
  bridge.ingest({ sessionId: SESSION, turnId: FIRST_TURN, event: { type: 'agent_start' } });
  await bridge.queue.push({ sessionId: SESSION, content: 'next', queueId: 'queued-next' });
  assert.equal(notifications.some(e => e.dispatch), false);
  busy = false;
  bridge.endTurn(SESSION, FIRST_TURN, 'completed');
  try {
    for (let i=0; i<100 && !prompts.length; i++) await setImmediate();
    assert.equal(prompts.length, 1);
    const started = notifications.find(e => e.dispatch?.status === 'starting');
    assert.ok(started, 'publish while runtime preparation is still pending');
    assert.equal(started.dispatch.entry.userMessageId, prompts[0].messageId);
    assert.ok(prompts[0].messageId);
    assert.equal(started.entries.length, 0);
    assert.equal(notifications.some(e => e.dispatch?.status === 'accepted'), false);
    gate.resolve();
    const status = fails ? 'failed' : 'accepted';
    for (let i=0; i<100 && !notifications.some(e => e.dispatch?.status === status); i++) await setImmediate();
    const finished = notifications.find(e => e.dispatch?.status === status);
    assert.ok(finished);
    assert.equal(finished.dispatch.entry.userMessageId, started.dispatch.entry.userMessageId);
    if (fails) assert.match(finished.dispatch.error, /prepare failed/);
  } finally { clearTimeout(safety); gate.resolve(); }
});


for (const recovery of ["remove", "drain", "retry-ambiguous"]) {
  test("sidecar refusal releases the queue guard: " + recovery, async () => {
    const persisted = new Map(), prompts = [];
    let busy = true, attempts = 0;
    const host = { async call(method, params) {
      if (method === "session.get") return { session: { id: "s1", permissionMode: "ask" } };
      if (method === "session.queuePush") { persisted.set(params.id, params); return {}; }
      if (method === "session.queueList") return { entries: [...persisted.values()] };
      if (method === "session.queueRemove") return { removed: persisted.delete(params.id) };
      if (method === "session.queuePrioritize") return {};
      throw new Error("Unexpected host call: " + method);
    } };
    const bridge = createAgentHostBridge({
      channels: IPC.invoke, getHost: () => host, isSessionBusy: () => busy, log() {},
      async invoke(channel, [request]) {
        if (channel === IPC.invoke.agentSteer) {
          attempts++;
          if (recovery === "retry-ambiguous" && attempts === 1) throw new Error("lost ACK");
          // Exactly the error shape reconstructed by AgentSidecar.call.
          throw Object.assign(new Error("The target turn is no longer accepting input"), {
            code: -32000, data: { errorCode: "TURN_NOT_FOUND" },
          });
        }
        assert.equal(channel, IPC.invoke.agentPrompt);
        prompts.push(request);
        return { accepted: true, turnId: "next" };
      },
    });
    bridge.ingest({ sessionId: "s1", turnId: "old", ts: Date.now(), event: { type: "agent_start" } });
    const entry = await bridge.queue.push({ sessionId: "s1", content: "keep this input", userMessageId: "stable-user" });
    if (recovery === "retry-ambiguous") {
      await assert.rejects(bridge.queue.prioritize(entry.id, true, "old"), /lost ACK/);
      assert.equal(bridge.queue.list("s1")[0].queueStatus, "ambiguous");
      await assert.rejects(bridge.queue.remove(entry.id));
    }
    assert.equal((await bridge.queue.prioritize(entry.id, true, "old")).delivery, "queued");
    assert.equal(bridge.queue.list("s1")[0].queueStatus, "queued");
    assert.equal(prompts.length, 0, "finalization still owns the session");
    if (recovery !== "drain") {
      await bridge.queue.remove(entry.id);
      assert.equal(persisted.size, 0);
      assert.equal(bridge.queue.list("s1").length, 0);
    } else {
      busy = false;
      bridge.endTurn("s1", "old", "completed");
      for (let i = 0; i < 10 && prompts.length === 0; i++) await setImmediate();
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0].messageId, "stable-user");
      assert.equal(prompts[0].content, "keep this input");
      assert.equal(persisted.size, 0);
    }
  });
}
