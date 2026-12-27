import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
register(new URL("./helpers/agent-host-source-hooks.mjs", import.meta.url));
const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import("../electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC } = await import("@asterdesk/shared");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");

const SESSION = "queue-steering-test";
const TURN = "running-turn";
const projectPath = fileURLToPath(new URL("../", import.meta.url));
const invalidAttachment = { kind: "image", name: "clipboard.png", path: "pending://clipboard/clipboard.png" };
// Existing repository input: preparation reads metadata only, never user data or writes blobs.
const validAttachment = { kind: "file", name: "package.json", path: "package.json" };
const pathError = () => Object.assign(new Error("PATH_OUTSIDE_WORKSPACE from transport"), {
  errorCode: "PATH_OUTSIDE_WORKSPACE",
});

const structuredPathError = () => Object.assign(new Error("receipt lookup unavailable"), {
  code: -32000, data: { errorCode: "PATH_OUTSIDE_WORKSPACE" },
});

function fixture({ dataDir = projectPath, supportsVision = false, lifecycle = false } = {}) {
  const handlers = new Map();
  const persisted = new Map();
  const receipts = new Set();
  const sidecarCalls = [];
  const queueEvents = [];
  const promptAttempts = [];
  const appended = [];
  const ended = [];
  const activeTurns = new Map([[SESSION, TURN]]);
  const coordination = createSessionCoordination({
    activeTurns, getMainWindow: () => null, getViewingSessionId: () => null,
  });
  let releaseFinalization;
  const finalization = new Promise((resolve) => { releaseFinalization = resolve; });
  let nextTurn = 0;
  const control = { receiptError: null, steerError: null, projectPath, dispatchable: true };
  const host = {
    async call(method, params) {
      if (method === "experts.forTurn") return { expert: null };
      if (method === "session.get") return { session: { id: SESSION, permissionMode: "ask", projectPath: control.projectPath, messages: [] } };
      if (method === "session.queueList") return { entries: [...persisted.values()] };
      if (method === "session.queuePush") { persisted.set(params.id, { ...params }); return {}; }
      if (method === "session.queueRemove") return { removed: persisted.delete(params.id) };
      if (method === "session.queueEditText") {
        const row = persisted.get(params.id);
        if (row) row.content = params.content;
        return { updated: Boolean(row) };
      }
      if (method === "session.queueReorder") return { moved: true };
      if (lifecycle) {
        if (method === "settings.get") return {};
        if (method === "session.getMessage") return { message: appended.find(row => row.message.id === params.messageId)?.message ?? null };
        if (method === "session.beginTurn") return { turnId: `queued-runtime-${++nextTurn}` };
        if (method === "session.appendMessage") { appended.push(params); return {}; }
        if (method === "session.endTurn") {
          ended.push(params);
          return params.turnId === TURN ? finalization : { ok: true };
        }
      }
      assert.fail(`unexpected Host RPC: ${method}`);
    },
  };
  const sidecar = {
    setProjectInstructionRoot() {},
    async call(method, params) {
      sidecarCalls.push({ method, params });
      if (method === "agent.steeringContext") {
        if (control.receiptError) throw control.receiptError;
        return { projectPath: control.projectPath, supportsVision, accepted: receipts.has(`${params.expectedTurnId}:${params.messageId}`) };
      }
      if (lifecycle && method === "agent.prompt") {
        // Synthetic runtime ACK only: real bridge and IPC prepared/persisted the input.
        bridge.ingest({ sessionId: SESSION, turnId: params.turnId, ts: Date.now(), event: { type: "agent_start" } });
        return { accepted: true, turnId: params.turnId };
      }
      assert.equal(method, "agent.steer");
      receipts.add(`${params.expectedTurnId}:${params.message.id}`);
      if (control.steerError) throw control.steerError;
      return { accepted: true, turnId: params.expectedTurnId };
    },
  };
  const bridge = createAgentHostBridge({
    channels: IPC.invoke,
    getHost: () => host,
    isSessionBusy: lifecycle ? coordination.isSessionBusy : () => true,
    onQueueChange: (event) => queueEvents.push(event),
    log() {},
    invoke: (channel, args) => {
      if (lifecycle && channel === IPC.invoke.agentPrompt) {
        assert.equal(coordination.isSessionBusy(SESSION), false, "owner must settle before preparation");
        promptAttempts.push(structuredClone(args[0]));
      } else {
        assert.equal(channel, IPC.invoke.agentSteer, "must not fall back to a prompt or stop the turn");
      }
      return handlers.get(channel)(...args);
    },
  });
  const plans = lifecycle ? createPlanRuntime({
    runtimeState: { host, agentHostBridge: bridge }, planState: { approvedExecutionDrain: null },
    logger: { app() {} }, sendToRenderer() {}, coordination,
    scheduledRunsBySession: new Map(), activeToolCalls: new Map(), planSubmissionTurnIds: new Set(),
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(), approvedExecutionTurns: new Map(),
    startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
    inFlightExecutionFinishes: new Set(), pendingExecutionFinishes: new Map(),
    announceTurnEnded() {}, emitAgentEvent() {}, acquireSessionOperation: coordination.acquireSessionOperation,
    resolveAgentRuntimeLaunch: async () => assert.fail("plan execution is not part of this fixture"),
    isQuitting: () => false,
  }) : null;
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: {}, persistenceOutbox: { drainSession: async () => true },
    dataDir, activeTurns,
    isTurnDispatchable: (sessionId, turnId) => control.dispatchable && (!lifecycle || coordination.isTurnDispatchable(sessionId, turnId)),
    activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    acquireSessionOperation: coordination.acquireSessionOperation,
    finishTurn: (...args) => plans.finishTurn(...args),
    setNotificationViewingSessionId() {}, emitAgentEvent() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "fixture", modelId: "fixture", projectPath: control.projectPath,
      sidecarParams: { sessionId: SESSION, provider: { modelConfig: { input: ["text"], modalities: { input: ["text"] } } } },
    }),
  });
  bridge.ingest({ sessionId: SESSION, turnId: TURN, ts: Date.now(), event: { type: "agent_start" } });
  return {
    bridge, persisted, receipts, sidecar, sidecarCalls, queueEvents, control, handlers,
    promptAttempts, appended, ended, activeTurns, coordination, releaseFinalization,
    finish: (turnId = TURN) => {
      bridge.ingest({ sessionId: SESSION, turnId, ts: Date.now(), event: { type: "agent_end", messageIds: [] } });
      return plans.finishTurn(SESSION, "completed", undefined, { turnId });
    },
    push: (attachments, content = "queued input") => bridge.queue.push({ sessionId: SESSION, content, attachments }),
    send: (id, target = TURN) => bridge.queue.prioritize(id, true, target),
    rows: () => bridge.queue.list(SESSION),
    steers: () => sidecarCalls.filter((call) => call.method === "agent.steer"),
    prompts: () => sidecarCalls.filter((call) => call.method === "agent.prompt"),
  };
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(typeof message === "function" ? message() : message);
}

test("steering posts in submission order without waiting for the previous receipt", async () => {
  const f = fixture();
  let finishPreparation, acknowledgeFirst;
  const preparing = new Promise(resolve => { finishPreparation = resolve; });
  const receipt = new Promise(resolve => { acknowledgeFirst = resolve; });
  const call = f.sidecar.call.bind(f.sidecar);
  f.sidecar.call = async (method, params) => {
    if (method === "agent.steeringContext" && params.messageId === "one") await preparing;
    const result = await call(method, params);
    if (method === "agent.steer" && params.message.id === "one") await receipt;
    return result;
  };
  const send = messageId => f.handlers.get(IPC.invoke.agentSteer)({
    sessionId: SESSION, expectedTurnId: TURN, messageId, content: messageId,
  });
  const first = send("one");
  const second = send("two");
  await setImmediate();
  assert.equal(f.steers().length, 0);
  finishPreparation();
  try {
    await waitFor(() => f.steers().length === 2, "both inputs must reach the running turn");
    assert.deepEqual(f.steers().map(call => call.params.message.id), ["one", "two"]);
    assert.equal((await second).accepted, true);
  } finally { acknowledgeFirst(); await first; }
});

test("pending clipboard refusal releases FIFO after owner settlement and later Send now starts B only once", async () => {
  const f = fixture({ lifecycle: true });
  const attachments = [validAttachment, invalidAttachment];
  const original = structuredClone(attachments);
  const a = await f.push(attachments, "A invalid clipboard");
  const b = await f.push(undefined, "B valid text");
  // Continue after the old transport-style throw so the negative control
  // diagnoses the stranded queue, not merely the changed return contract.
  const immediate = await f.send(a.id).catch((error) => ({ error }));
  assert.equal(f.steers().length, 0, "preparation never reached agent.steer");
  assert.equal(f.receipts.size, 0);
  assert.deepEqual(f.rows().map((row) => row.id), [a.id, b.id]);
  assert.deepEqual(f.persisted.get(a.id).attachments, original);

  const finishing = f.finish();
  await setImmediate();
  assert.equal(f.ended.length, 1);
  assert.equal(f.coordination.isSessionBusy(SESSION), true);
  assert.equal((await f.send(b.id)).delivery, "queued", "later Send now cannot bypass the settling owner");
  assert.deepEqual(f.promptAttempts, []);
  assert.deepEqual(f.rows().map((row) => row.id), [a.id, b.id]);
  f.releaseFinalization({ ok: true });
  await finishing;
  const later = await f.send(b.id, null);
  await waitFor(() => f.queueEvents.some((event) => event.dispatch?.status === "accepted" && event.dispatch.entry.id === b.id),
    () => `B remained blocked after A's pre-dispatch refusal and owner settlement (later Send now: ${later.delivery}): ${JSON.stringify(f.queueEvents)}`);

  assert.equal(immediate.delivery, "queued");
  assert.equal(later.delivery, "started", "post-settlement click must not remain queued or duplicate automatic drain");
  assert.deepEqual(f.promptAttempts.map((request) => [request.messageId, request.content]), [
    [a.id, "A invalid clipboard"], [b.id, "B valid text"],
  ]);
  assert.deepEqual(f.promptAttempts[0].attachments, original);
  assert.deepEqual(attachments, original);
  const dispatches = f.queueEvents.flatMap((event) => event.dispatch ? [event.dispatch] : []);
  assert.deepEqual(dispatches.map(({ status, entry }) => [status, entry.id]), [
    ["starting", a.id], ["failed", a.id], ["starting", b.id], ["accepted", b.id],
  ]);
  assert.deepEqual(dispatches[1].entry.attachments, original);
  assert.equal(dispatches[1].entry.content, "A invalid clipboard");
  assert.match(dispatches[1].error, /outside|workspace|pending/i, "failed input must retain its visible error");
  assert.equal(f.bridge.agentHost.getTurn(a.id).status, "failed");
  assert.deepEqual(f.appended.map(({ message }) => message.content), ["B valid text"]);
  assert.deepEqual(f.prompts().map(({ params }) => [params.userMessageId, params.content]), [[f.appended[0].message.id, "B valid text"]]);
  assert.equal(f.steers().length, 0);
  assert.equal(f.persisted.size, 0);
  assert.deepEqual(f.rows(), []);

  assert.equal((await f.send(b.id, null)).delivery, "started", "stale later-row click is idempotent after automatic drain");
  await f.finish(f.activeTurns.get(SESSION));
  f.bridge.endTurn(SESSION, TURN, "completed");
  await setImmediate();
  assert.equal(f.prompts().length, 1);
  assert.equal(f.promptAttempts.length, 2);
});

test("lost steering ACK retains A after owner settlement; later Send now waits for same-ID receipt before B starts once", async () => {
  const f = fixture({ lifecycle: true });
  const a = await f.push([validAttachment], "A accepted without ACK");
  const b = await f.push(undefined, "B valid text");
  f.control.steerError = new Error("steering acknowledgement lost");
  await assert.rejects(f.send(a.id), /acknowledgement lost/);
  assert.equal(f.rows()[0].queueStatus, "ambiguous");
  assert.deepEqual([...f.receipts], [`${TURN}:${a.id}`]);
  assert.equal(f.steers()[0].params.message.id, a.id);
  assert.equal(f.steers()[0].params.message.attachments[0].ref, validAttachment.path);

  const finishing = f.finish();
  await setImmediate();
  f.releaseFinalization({ ok: true });
  await finishing;
  assert.equal(f.coordination.isSessionBusy(SESSION), false);
  assert.equal(f.activeTurns.has(SESSION), false);
  f.control.dispatchable = false;
  for (const target of [null, TURN]) {
    assert.equal((await f.send(b.id, target)).delivery, "queued", "later input must not bypass uncertain A even when idle");
  }
  await setImmediate();
  assert.deepEqual(f.promptAttempts, []);
  assert.equal(f.steers().length, 1);
  assert.deepEqual(f.rows().map((row) => [row.id, row.queueStatus]), [[a.id, "ambiguous"], [b.id, "queued"]]);
  assert.deepEqual(f.persisted.get(a.id).attachments, [validAttachment]);
  assert.equal(f.persisted.get(b.id).content, "B valid text");
  await assert.rejects(f.bridge.queue.remove(a.id), { errorCode: "CONFLICT" });

  // An ended turn and missing project root cannot defeat its positive receipt.
  f.control.projectPath = undefined;
  assert.equal((await f.send(a.id, "newer-renderer-turn")).delivery, "steered");
  await waitFor(() => f.queueEvents.some((event) => event.dispatch?.status === "accepted" && event.dispatch.entry.id === b.id),
    () => `B did not resume after same-ID A receipt reconciliation: ${JSON.stringify(f.queueEvents)}`);
  assert.deepEqual(f.sidecarCalls.filter(({ method }) => method === "agent.steeringContext").map(({ params }) => [params.expectedTurnId, params.messageId]),
    [[TURN, a.id], [TURN, a.id]]);
  assert.deepEqual(f.promptAttempts.map((request) => request.messageId), [b.id]);
  assert.deepEqual(f.appended.map(({ message }) => message.content), ["B valid text"]);
  assert.deepEqual(f.prompts().map(({ params }) => [params.userMessageId, params.content]), [[f.appended[0].message.id, "B valid text"]]);
  assert.deepEqual(f.queueEvents.flatMap((event) => event.dispatch ? [[event.dispatch.status, event.dispatch.entry.id]] : []),
    [["starting", b.id], ["accepted", b.id]]);
  assert.equal((await f.send(a.id)).delivery, "steered");
  assert.equal((await f.send(b.id, null)).delivery, "started");
  await f.finish(f.activeTurns.get(SESSION));
  f.bridge.endTurn(SESSION, TURN, "completed");
  await setImmediate();
  assert.equal(f.steers().length, 1, "A is never resubmitted");
  assert.equal(f.prompts().length, 1, "B is never duplicated");
  assert.equal(f.persisted.size, 0);
  assert.deepEqual(f.rows(), []);
});

test("pre-dispatch attachment rejection leaves queued input editable, reorderable and removable", async () => {
  const f = fixture();
  const first = await f.push([invalidAttachment]);
  const second = await f.push([invalidAttachment]);
  assert.equal((await f.send(first.id)).delivery, "queued");
  assert.equal(f.steers().length, 0);
  assert.equal(f.sidecarCalls[0].method, "agent.steeringContext", "receipt lookup precedes preparation");
  assert.equal(f.rows()[0].queueStatus, "queued");
  assert.deepEqual(f.rows()[0].attachments, [invalidAttachment]);
  assert.deepEqual(f.queueEvents.slice(-2).map((event) => event.entries[0].queueStatus), ["sending", "queued"]);
  await f.bridge.agentHost.editQueuedTurn(DESKTOP_PRINCIPAL, first.id, "corrected text");
  assert.equal(f.persisted.get(first.id).content, "corrected text");
  assert.deepEqual(await f.bridge.queue.reorder(first.id, "down"), { moved: true });
  assert.deepEqual(f.rows().map((row) => row.id), [second.id, first.id]);
  // A renderer still holding an ambiguous snapshot can safely reconcile again.
  assert.equal((await f.send(first.id)).delivery, "queued");
  await f.bridge.queue.remove(first.id);
  await setImmediate();
  assert.deepEqual(f.rows().map((row) => row.id), [second.id]);
  assert.equal(f.persisted.has(first.id), false);
  assert.equal(f.steers().length, 0, "rejection and queue actions must not submit input");
});

test("direct steering still surfaces attachment validation details", async () => {
  const f = fixture();
  await assert.rejects(f.handlers.get(IPC.invoke.agentSteer)({
    sessionId: SESSION, expectedTurnId: TURN, messageId: "direct", content: "input", attachments: [invalidAttachment],
  }), { errorCode: "PATH_OUTSIDE_WORKSPACE" });
  assert.equal(f.steers().length, 0);
});

test("receipt lookup failure is ambiguous even when attachment validation would reject", async () => {
  const f = fixture();
  const row = await f.push([invalidAttachment]);
  f.control.receiptError = pathError();
  await assert.rejects(f.send(row.id), { errorCode: "PATH_OUTSIDE_WORKSPACE" });
  assert.equal(f.rows()[0].queueStatus, "ambiguous");
  await assert.rejects(f.bridge.queue.remove(row.id), { errorCode: "CONFLICT" });
  await assert.rejects(f.bridge.agentHost.editQueuedTurn(DESKTOP_PRINCIPAL, row.id, "unsafe"), { code: "CONFLICT" });
  assert.equal(f.persisted.has(row.id), true);
  assert.equal(f.steers().length, 0);
  f.control.receiptError = null;
  assert.equal((await f.send(row.id)).delivery, "queued");
  assert.equal(f.rows()[0].queueStatus, "queued");
  await f.bridge.queue.remove(row.id);
});

for (const failure of [new Error("steering acknowledgement lost"), pathError()]) {
  test(`accepted steering with ${failure.message} stays ambiguous until same-ID reconciliation`, async () => {
    const f = fixture();
    const row = await f.push([validAttachment]);
    f.control.steerError = failure;
    await assert.rejects(f.send(row.id), (error) => error === failure);
    assert.equal(f.rows()[0].queueStatus, "ambiguous");
    assert.equal(f.receipts.size, 1);
    await assert.rejects(f.bridge.queue.remove(row.id), { errorCode: "CONFLICT" });
    await assert.rejects(f.bridge.agentHost.editQueuedTurn(DESKTOP_PRINCIPAL, row.id, "unsafe"), { code: "CONFLICT" });
    // A lost receipt-query ACK must not release the retained input either.
    f.control.receiptError = structuredPathError();
    await assert.rejects(f.send(row.id), /receipt lookup unavailable/);
    assert.equal(f.rows()[0].queueStatus, "ambiguous");
    assert.equal(f.persisted.has(row.id), true);
    // The original turn has ended and its attachment root is gone. Receipt must
    // win before either check, and a newer renderer target must never be used.
    f.control.receiptError = null;
    f.control.projectPath = undefined;
    f.control.dispatchable = false;
    assert.equal((await f.send(row.id, "newer-renderer-turn")).delivery, "steered");
    assert.equal(f.rows().length, 0);
    assert.equal(f.persisted.size, 0);
    assert.equal((await f.send(row.id)).delivery, "steered");
    assert.equal(f.steers().length, 1, "accepted input is never submitted twice");
    assert.ok(f.sidecarCalls.every((call) => call.params.expectedTurnId === TURN));
  });
}

test("valid attachments still reach steering with stable message ID and no fallback", async () => {
  const f = fixture();
  const row = await f.push([validAttachment]);
  assert.equal((await f.send(row.id)).delivery, "steered");
  const [{ params }] = f.steers();
  assert.equal(params.message.id, row.id);
  assert.equal(params.message.content, "queued input");
  assert.equal(params.message.attachments[0].ref, validAttachment.path);
  assert.match(params.content, /package\.json/);
  assert.equal(f.rows().length, 0);
  assert.equal(f.persisted.size, 0);
  assert.equal((await f.send(row.id)).delivery, "steered");
  assert.equal(f.steers().length, 1);
});


test("structured receipt lookup failure is not a local validation refusal", async () => {
  const f = fixture();
  const row = await f.push([invalidAttachment]);
  f.control.receiptError = structuredPathError();
  await assert.rejects(f.send(row.id), (error) => error === f.control.receiptError);
  assert.equal(f.rows()[0].queueStatus, "ambiguous");
  assert.equal(f.steers().length, 0);
  await assert.rejects(f.bridge.queue.remove(row.id), { errorCode: "CONFLICT" });
  assert.deepEqual(f.persisted.get(row.id).attachments, [invalidAttachment]);
  f.control.receiptError = null;
  assert.equal((await f.send(row.id)).delivery, "queued");
  await f.bridge.queue.remove(row.id);
});

test("vision image preparation followed by pending attachment failure preserves the complete queue input", async (t) => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "queue-steering-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  const imagePath = join(root, "valid.png");
  await writeFile(imagePath, bytes);
  const image = { kind: "image", name: "valid.png", path: imagePath, mimeType: "image/png" };
  const f = fixture({ dataDir: root, supportsVision: true });
  f.control.projectPath = root;
  const attachments = [image, invalidAttachment];
  const row = await f.push(attachments);
  assert.equal((await f.send(row.id)).delivery, "queued");
  assert.equal(f.steers().length, 0);
  assert.equal(f.rows()[0].queueStatus, "queued");
  assert.deepEqual(f.rows()[0].attachments, attachments);
  assert.deepEqual(f.persisted.get(row.id).attachments, attachments);
  const blobs = await readdir(join(root, "attachments"));
  assert.equal(blobs.length, 1, "the valid image was prepared before the later failure");
  assert.deepEqual(await readFile(join(root, "attachments", blobs[0])), bytes);
  await f.bridge.agentHost.editQueuedTurn(DESKTOP_PRINCIPAL, row.id, "corrected input");
  assert.deepEqual(f.persisted.get(row.id).attachments, attachments);
  await f.bridge.queue.remove(row.id);
  assert.equal(f.steers().length, 0);
  // Explicitly submitting the corrected image-only input still inlines its bytes.
  const corrected = await f.push([image]);
  assert.equal((await f.send(corrected.id)).delivery, "steered");
  const [{ params }] = f.steers();
  assert.equal(params.attachments[0].data, bytes.toString("base64"));
  assert.equal(params.attachments[0].mimeType, "image/png");
  assert.equal(params.message.attachments[0].ref, `attachments/${blobs[0]}`);
  assert.equal(f.rows().length, 0);
  assert.equal(f.persisted.size, 0);
});

for (const boundary of ["receipt-negative-ended-turn", "local-ended-turn"]) {
  test(`existing TURN_NOT_FOUND refusal remains queued: ${boundary}`, async () => {
    const f = fixture();
    const row = await f.push([validAttachment]);
    if (boundary === "receipt-negative-ended-turn") {
      // Mirrors sidecar's negative receipt check followed by steeringContext's
      // ended-turn refusal, not a transport failure or a positive receipt.
      f.control.receiptError = Object.assign(new Error("target turn ended"), {
        code: -32000, data: { errorCode: "TURN_NOT_FOUND" },
      });
    } else {
      f.control.dispatchable = false;
    }
    assert.equal((await f.send(row.id)).delivery, "queued");
    assert.equal(f.rows()[0].queueStatus, "queued");
    assert.equal(f.steers().length, 0);
    await f.bridge.queue.remove(row.id);
  });
}

for (const path of ["pending://clipboard/unready", "PENDING://clipboard/unready"]) {
  test(`main queue admission rejects pending attachments before persistence: ${path}`, async () => {
    const f = fixture();
    const attachments = [validAttachment, { ...invalidAttachment, path }];
    const request = { sessionId: SESSION, content: "keep my caption and both attachments", attachments };
    const before = structuredClone(request);
    await assert.rejects(f.handlers.get(IPC.invoke.agentQueuePush)(request), {
      errorCode: "INVALID_ARGUMENT",
    });
    assert.deepEqual(request, before, "rejection must not strip an attachment or change the caption");
    assert.equal(f.persisted.size, 0, "not even the valid subset may reach durable admission");
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(f.queueEvents, []);
    assert.deepEqual(f.sidecarCalls, []);
  });
}

test("main queue admission preserves resolved attachments and literal pending text", async () => {
  const f = fixture();
  const request = {
    sessionId: SESSION, content: "Explain the text pending://clipboard/example", attachments: [validAttachment],
  };
  const row = await f.handlers.get(IPC.invoke.agentQueuePush)(request);
  assert.equal(f.persisted.size, 1);
  assert.deepEqual(f.persisted.get(row.id).attachments, request.attachments);
  assert.equal(f.persisted.get(row.id).content, request.content);
  assert.equal(f.rows()[0].queueStatus, "queued");
  assert.deepEqual(f.sidecarCalls, []);
});
