import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import ts from "typescript";
import { THINKING_LEVELS } from "@asterdesk/shared";

function load(relative, imports) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(relative, import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected import: ${id}`);
    return imports[id];
  }, module.exports, module);
  return module.exports;
}
const { createSessionCollaborationService } = load("../electron/main/services/session-collaboration.ts", {
  "node:crypto": { randomUUID },
  "@asterdesk/shared": { THINKING_LEVELS },
  "../agent-host-bridge": { DESKTOP_PRINCIPAL: { kind: "desktop" } },
  "../plugin-agent-complete": { listReadyPluginModels: async () => [], parsePluginModelKey: () => undefined },
});
const { registerManualContinuationIpc } = load("../electron/main/ipc/manual-continuation-ipc.ts", {
  "@asterdesk/shared": { IPC: { invoke: { manualContinuationCandidates: "candidates", manualContinuationConfirm: "confirm" } } },
});

function fixture(options = {}) {
  const events = [];
  const callback = { id: "recovery-callback", kind: "completion", status: "queued", sourceSessionId: "worker", targetSessionId: "assistant", pluginId: "asterdesk.desktop-assistant", replyToMessageId: "interrupted-task", content: "Execution interrupted by application restart" };
  const queue = [];
  const host = { call: async (method, input) => {
    events.push({ method, input });
    if (method === "session.collaboration.continuation.confirm") return { callback: { ...callback } };
    if (method === "session.collaboration.pending") return { messages: callback.status === "queued" ? [{ ...callback }] : [] };
    if (method === "session.collaboration.message") {
      if (options.shutdownOnRead) options.quitting = true;
      if (options.changeHostOnRead) options.host = { ...host };
      return { message: { ...callback } };
    }
    if (method === "session.collaboration.fail") {
      if (callback.status === "queued") callback.status = "failed";
      return {};
    }
    throw new Error(`unexpected host operation: ${method}`);
  } };
  const bridge = {
    queue: { list: () => queue },
    agentHost: { startTurn: async (_principal, input) => {
      events.push({ method: "startTurn", input });
      if (options.failure) throw options.failure;
      if (options.busy) queue.push({ id: "queued-notification", sessionMessageId: callback.id });
      else { callback.status = "running"; callback.turnId = "notification-turn"; }
      if (options.lostAck) throw Object.assign(new Error("lost admission acknowledgement"), { code: "HOST_UNAVAILABLE" });
      return { turn: { id: callback.turnId ?? "queued-notification", status: callback.status } };
    } },
  };
  const service = createSessionCollaborationService({
    getHost: () => options.host ?? host,
    getBridge: () => options.noBridge ? null : bridge,
    getSidecar: () => options.noSidecar ? null : {},
    getActiveTurn: () => undefined,
    flushTranscript: async () => true,
    isQuitting: () => options.quitting ?? false,
    isPluginLoaded: () => !options.disabled,
    onChanged: () => {},
    log: () => {},
  });
  return { service, host, events, callback, options, calls: method => events.filter(event => event.method === method) };
}

function assertNoOriginalReplay(state) {
  assert.equal(state.events.some(event => event.method === "session.collaboration.send"), false);
  assert.equal(state.events.some(event => event.input?.sessionId === "worker"), false);
  assert.equal(state.events.some(event => event.input?.messageId === "interrupted-task"), false);
}

function assertSingleDelivery(state) {
  const sends = state.calls("startTurn");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].input.sessionId, "assistant");
  assert.equal(sends[0].input.input.sessionMessageId, "recovery-callback");
  assert.equal(sends[0].input.input.text, "Execution interrupted by application restart");
  assert.equal(sends[0].input.idempotencyKey, "session-message:recovery-callback");
  assert.equal(sends[0].input.admission, "queue");
  assertNoOriginalReplay(state);
}

test("recovered interruption callback reaches only the source assistant once", async () => {
  const state = fixture();
  await state.service.drain();
  await state.service.drain();
  assertSingleDelivery(state);
  assert.equal(state.callback.status, "running");
});

test("busy source admits notification to its normal queue without replaying execution", async () => {
  const state = fixture({ busy: true });
  await state.service.drain();
  await state.service.drain();
  assertSingleDelivery(state);
  assert.equal(state.callback.status, "queued");
});

for (const missing of ["noBridge", "noSidecar"]) {
  test(`manual handback keeps the same callback while ${missing}, then delivers once`, async () => {
    const state = fixture({ [missing]: true });
    const handlers = new Map();
    registerManualContinuationIpc({
      registrar: { handleWithEvent: (channel, handler) => handlers.set(channel, handler), assertMainWindowSender: () => {} },
      getHost: () => state.host,
      getViewingSessionId: () => "assistant",
      drain: () => state.service.drain(),
      onChanged: () => {},
    });
    const request = { expectedSourceSessionId: "assistant", workerSessionId: "worker", originalMessageId: "interrupted-task",
      originalTurnId: "old-turn", reportTurnId: "manual-turn", reportMessageId: "manual-report", reportDigest: "digest", confirmation: true };
    const confirm = () => handlers.get("confirm")({}, request);
    const first = await confirm();
    const repeated = await confirm();
    assert.equal(first.callback.id, repeated.callback.id);
    assert.equal(first.callback.status, "queued");
    assert.equal(state.callback.status, "queued");
    assert.equal(state.calls("session.collaboration.fail").length, 0);
    assert.equal(state.calls("startTurn").length, 0);
    assert.equal(state.calls("session.collaboration.pending").length, 2, "one pass per confirm; no tight retries");
    state.options[missing] = false;
    await state.service.drain();
    await confirm();
    await state.service.drain();
    assertSingleDelivery(state);
  });
}

for (const code of ["AGENT_BUSY", "HOST_UNAVAILABLE", "AGENT_UNAVAILABLE"]) {
  test(`${code} defers only until a later drain using identical admission identity`, async () => {
    const state = fixture({ failure: Object.assign(new Error(code), { data: { errorCode: code } }) });
    await state.service.drain();
    assert.equal(state.callback.status, "queued");
    assert.equal(state.calls("startTurn").length, 1, "no retry within this pass");
    assert.equal(state.calls("session.collaboration.fail").length, 0);
    state.options.failure = undefined;
    await state.service.drain();
    await state.service.drain();
    const attempts = state.calls("startTurn");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0].input, attempts[1].input);
    assert.equal(state.callback.status, "running");
    assertNoOriginalReplay(state);
  });
}

for (const busy of [false, true]) {
  test(`lost acknowledgement after ${busy ? "queue admission" : "claim"} never starts again`, async () => {
    const state = fixture({ busy, lostAck: true });
    await state.service.drain();
    state.options.lostAck = false;
    await state.service.drain();
    assertSingleDelivery(state);
    assert.equal(state.calls("session.collaboration.fail").length, 0);
  });
}

for (const interruption of ["shutdownOnRead", "changeHostOnRead"]) {
  test(`${interruption} preserves callback until a later healthy drain`, async () => {
    const state = fixture({ [interruption]: true });
    await state.service.drain();
    assert.equal(state.callback.status, "queued");
    assert.equal(state.calls("session.collaboration.fail").length, 0);
    state.options[interruption] = false;
    state.options.quitting = false;
    await state.service.drain();
    await state.service.drain();
    assertSingleDelivery(state);
  });
}

for (const code of ["PERMISSION_DENIED", "NOT_FOUND", "ABORTED", undefined]) {
  test(`permanent callback failure ${code ?? "uncoded"} still fails closed`, async () => {
    const state = fixture({ failure: Object.assign(new Error("permanent rejection"), { code }) });
    await state.service.drain();
    await state.service.drain();
    assert.equal(state.callback.status, "failed");
    assert.equal(state.calls("session.collaboration.fail").length, 1);
    assert.match(state.calls("session.collaboration.fail")[0].input.error, new RegExp(`^${code ?? "FAILED"}:`));
    assert.equal(state.calls("startTurn").length, 1);
    assertNoOriginalReplay(state);
  });
}

test("disabled sending plugin is terminal, not a transient ABORTED callback", async () => {
  const state = fixture({ disabled: true });
  state.callback.pluginId = "disabled-plugin";
  await state.service.drain();
  await state.service.drain();
  assert.equal(state.callback.status, "failed");
  assert.equal(state.calls("startTurn").length, 0);
  assert.match(state.calls("session.collaboration.fail")[0].input.error, /^PERMISSION_DENIED:/);
  assertNoOriginalReplay(state);
});
