import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IPC } from "@asterdesk/shared";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";
import { mergeLiveSessionMessages } from "../src/lib/session-transcript.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { markLocalUserPrompt } = await import("../electron/main/runtime/subagent-continuations.ts");
const { markAutomationRequest } = await import("../electron/main/runtime/user-message-provenance.ts");
const { createAgentHostBridge, DESKTOP_PRINCIPAL } = await import("../electron/main/agent-host-bridge.ts");

const promptId = "11111111-1111-4111-8111-111111111111";
const previous = [
  { id: "work", role: "tool", status: "complete", content: "result" },
  { id: "failure", role: "assistant", status: "error", content: "", error: { code: "UNKNOWN_ERROR" } },
];

async function fixture(t, observers = {}) {
  const dir = await mkdtemp(join(tmpdir(), "prompt-outbox-"));
  const outbox = new PersistenceOutbox(dir, () => {});
  const handlers = new Map();
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const history = [];
  const operations = [];
  const appends = [];
  const admitted = [];
  const host = {
    isAvailable: () => true,
    async call(method, input) {
      if (method === "settings.get") host.onSettings?.();
      if (method === "settings.get") return {};
      if (method === "session.getMessage") return { message: host.prior };
      if (method === "experts.forTurn") return { expert: null };
      if (method === "session.get") return { session: { id: input.id } };
      if (method === "session.collaboration.message") return { message: host.collaboration };
      if (method === "session.appendMessage" || method === "session.appendOwnerUserMessage") {
        appends.push({ method, input });
        await host.beforeAppend?.(input);
        history.push(input.message);
        operations.push(input.message.id);
        return host.receipt ?? {};
      }
      operations.push(method);
      if (method === "session.beginTurn") return { turnId: "next" };
      if (method === "session.truncateFrom") return {};
      assert.fail(method);
    },
  };
  const sidecar = {
    setProjectInstructionRoot() {}, clearProjectInstructionRoot() {}, clearVendorAuthBindings() {},
    async call(method) { operations.push(method); return { accepted: true, turnId: "next" }; },
  };
  registerAgentIpc({
    onOwnerInputAdmitted: sessionId => admitted.push(sessionId),
    ...observers,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => null,
    logger: { app() {} }, persistenceOutbox: outbox, dataDir: dir, activeTurns,
    activeTurnUsages: new Map(), acquireSessionOperation: coordination.acquireSessionOperation,
    lockAbortReason() {}, cancelSessionTools() {}, setNotificationViewingSessionId() {}, emitAgentEvent() {},
    resolveAgentRuntimeLaunch: async () => ({
      providerId: "fixture", modelId: "fixture", sidecarParams: { provider: { modelConfig: { input: ["text"] } } },
    }),
  });
  const queue = async (sessionId, messages) => {
    for (const message of messages) {
      await outbox.enqueue({ key: sessionId + message.id, sessionId, message, turnId: "old" }, () => null);
    }
    await outbox.flush(() => null);
  };
  t.after(async () => {
    await outbox.flush(() => null);
    await rm(dir, { recursive: true, force: true });
  });
  const send = (channel = "agentPrompt", extra = {}) => handlers.get(IPC.invoke[channel])({
    sessionId: "s", messageId: promptId, content: "Continue", ...extra,
  });
  return { host, history, operations, appends, admitted, outbox, queue, send, prompt: handlers.get(IPC.invoke.agentPrompt) };
}

test("continue after a failed turn keeps its work and error above the new prompt on refresh", async (t) => {
  const f = await fixture(t);
  await f.queue("s", previous);
  await f.send();
  await f.outbox.flush(() => f.host);
  const reply = { id: "reply", role: "assistant", status: "streaming", content: "new" };
  const live = [...previous, { id: promptId, role: "user" }, reply];
  assert.deepEqual(mergeLiveSessionMessages(f.history, live).map(row => row.id), ["work", "failure", promptId, "reply"]);
  assert.deepEqual(f.operations, ["work", "failure", "session.beginTurn", promptId, "agent.prompt"]);
});

test("a stalled append times out without dispatching a late prompt or blocking another session", async (t) => {
  const f = await fixture(t);
  await f.queue("s", previous);
  let settingsReads = 0;
  f.host.onSettings = () => { settingsReads++; };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.host.beforeAppend = async ({ sessionId }) => {
    if (sessionId !== "s") return;
    started.resolve();
    await release.promise;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const refusal = assert.rejects(f.send(), { errorCode: "APP_DEGRADED", data: { sessionPersistencePending: true } });
    await started.promise;
    assert.equal(settingsReads, 0, "admission must not queue setup RPCs behind a stuck append");
    await f.send("agentPrompt", { sessionId: "other" });
    t.mock.timers.tick(5_000);
    await refusal;
  } finally {
    release.resolve();
    await f.outbox.flush(() => f.host);
  }
  assert.deepEqual(f.operations, ["session.beginTurn", promptId, "agent.prompt", "work", "failure"]);
});

test("a later append in another session cannot hold the next prompt after its own rows commit", async (t) => {
  const f = await fixture(t);
  await f.queue("s", previous);
  await f.queue("other", [{ id: "unrelated" }]);
  const release = Promise.withResolvers();
  f.host.beforeAppend = async ({ sessionId }) => {
    if (sessionId === "other") await release.promise;
  };
  try {
    await f.send();
    assert.equal(f.outbox.size("other"), 1);
    assert.deepEqual(f.operations, ["work", "failure", "session.beginTurn", promptId, "agent.prompt"]);
  } finally {
    release.resolve();
    await f.outbox.flush(() => f.host);
  }
});

for (const [channel, extra] of [["agentPrompt", {}], ["agentContinue", {}], ["agentPrompt", { truncateFromMessageId: "root" }]]) {
  test(channel + (extra.truncateFromMessageId ? " regenerate" : "") + " refuses an undrained turn and allows retry", async (t) => {
    const f = await fixture(t);
    await f.queue("s", previous);
    f.host.beforeAppend = async ({ turnId }) => { if (turnId === "old") throw new Error("host busy"); };
    await assert.rejects(f.send(channel, extra), { errorCode: "APP_DEGRADED" });
    assert.equal(f.outbox.size("s"), 2);
    assert.deepEqual(f.operations, extra.truncateFromMessageId ? ["agent.abort"] : []);
    f.host.beforeAppend = undefined;
    await f.send(channel, extra);
    assert.equal(f.outbox.size("s"), 0);
    assert.ok(f.operations.indexOf("failure") < f.operations.indexOf("session.beginTurn"));
    assert.equal(f.operations.at(-1), channel === "agentContinue" ? "agent.continue" : "agent.prompt");
  });
}

test("prompt publishes identifiers only for a confirmed new row, before model dispatch", async t => {
  const f = await fixture(t, {
    onTurnStarted: (sessionId, turnId) => f.operations.push({ sessionId, turnId }),
    observePersistedUserMessage: payload => f.operations.push(payload),
  });
  f.host.receipt = { insertedUserMessageId: promptId };
  await f.send();
  const turn = { sessionId: "s", turnId: "next" };
  assert.deepEqual(f.operations, ["session.beginTurn", turn, promptId, { ...turn, messageId: promptId }, "agent.prompt"]);
});

test("retries, legacy receipts, missing IDs and failed appends do not announce a save", async t => {
  for (const scenario of ["retry", "legacy", "duplicate", "empty", "failed"]) {
    const seen = [];
    const f = await fixture(t, { observePersistedUserMessage: row => seen.push(row), finishTurn: async () => {} });
    if (scenario === "retry") f.host.prior = { id: promptId, role: "user", content: "Continue" };
    if (scenario === "duplicate") f.host.receipt = { insertedUserMessageId: null };
    if (scenario === "empty") f.host.receipt = { insertedUserMessageId: " " };
    if (scenario === "failed") {
      f.host.beforeAppend = () => { throw new Error("write failed"); };
      await assert.rejects(f.send(), /write failed/);
      assert.ok(!f.operations.includes("agent.prompt"));
    } else {
      await f.send();
      assert.equal(f.history.length, scenario === "retry" ? 0 : 1);
    }
    assert.deepEqual(seen, [], scenario);
  }
});

test("a failed observer cannot turn a saved prompt into a failed dispatch", async t => {
  const f = await fixture(t, { observePersistedUserMessage() { throw new Error("observer failed"); } });
  f.host.receipt = { insertedUserMessageId: promptId };
  await f.send();
  assert.equal(f.operations.at(-1), "agent.prompt");
});

test("new direct prompts report the canonical ID, not the proposed ID", async t => {
  const seen = [];
  const f = await fixture(t, { observePersistedUserMessage: payload => seen.push(payload) });
  f.host.receipt = { insertedUserMessageId: "remapped" };
  await f.send();
  assert.deepEqual(seen, [{ sessionId: "s", turnId: "next", messageId: "remapped" }]);
});

test("automated, scheduled and history-replacement prompts start a turn but are not new human input", async t => {
  const { createMcpControlController } = await import("../electron/main/mcp-control.ts");
  for (const source of ["control", "scheduled", "edit"]) {
    const seen = [];
    const f = await fixture(t, {
      onTurnStarted: (_, id) => seen.push(id),
      observePersistedUserMessage: payload => seen.push(payload),
      scheduledRunsBySession: new Map(source === "scheduled" ? [["s", "run"]] : []),
      cancelSessionTools: () => {},
    });
    f.host.receipt = { insertedUserMessageId: promptId };
    const input = { sessionId: "s", content: "Continue", clientRunId: "user" };
    if (source === "control") {
      const controller = createMcpControlController({
        channels: IPC.invoke,
        invoke: (channel, args) => {
          assert.equal(channel, IPC.invoke.agentPrompt);
          return f.prompt(args[0]);
        },
      });
      await controller.invoke({ operation: "agent/prompt", args: [input], confirm: true });
    } else {
      await f.send("agentPrompt", source === "edit" ? { truncateFromMessageId: "root" } : {});
    }
    assert.deepEqual(seen, ["next"], source);
    assert.equal(f.history.length, 1);
  }
});


function localInput(extra = {}) {
  const request = { sessionId: "s", messageId: promptId, content: "Continue", ...extra };
  markLocalUserPrompt(request);
  return request;
}

test("marked local owner input commits trusted provenance before observation and model dispatch", async t => {
  const seen = [];
  const f = await fixture(t, { observePersistedUserMessage: row => {
    assert.deepEqual(f.admitted, ["s"], "invalidate before announcing persistence");
    seen.push(row);
  } });
  f.host.receipt = { insertedUserMessageId: promptId };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.host.beforeAppend = async () => { started.resolve(); await release.promise; };
  const pending = f.prompt(localInput());
  try {
    await started.promise;
    assert.deepEqual(seen, []);
    assert.deepEqual(f.admitted, [], "uncommitted input must not invalidate a wake");
    assert.ok(!f.operations.includes("agent.prompt"));
  } finally { release.resolve(); }
  await pending;
  assert.equal(f.appends[0].method, "session.appendOwnerUserMessage");
  assert.equal(f.appends[0].input.ownerOrigin, "desktop-owner");
  assert.deepEqual(seen, [{ sessionId: "s", turnId: "next", messageId: promptId }]);
  assert.deepEqual(f.admitted, ["s"]);
  assert.equal(f.operations.at(-1), "agent.prompt");
});

test("serialized owner claims and copied local requests remain generic", async t => {
  for (const request of [
    { sessionId: "s", content: "Continue", ownerOrigin: "desktop-owner", isLocalUserPrompt: true,
      principal: { roles: ["owner"], connectionId: "fake" } },
    structuredClone(localInput()),
  ]) {
    const f = await fixture(t);
    f.host.receipt = { insertedUserMessageId: promptId };
    await f.prompt(request);
    assert.equal(f.appends[0].method, "session.appendMessage");
    assert.equal(f.appends[0].input.ownerOrigin, undefined);
    assert.equal(f.history[0].role, "user");
    assert.deepEqual(f.admitted, [], "a generic user row is not owner admission");
  }
});

test("local automation, scheduled, collaboration, history replacement and slash expansion stay generic", async t => {
  for (const scenario of ["automation", "scheduled", "collaboration", "history", "template", "skill", "slash-literal"]) {
    const f = await fixture(t, {
      scheduledRunsBySession: new Map(scenario === "scheduled" ? [["s", "run"]] : []),
      cancelSessionTools() {},
      optionalWorkspaceRoot: async () => null,
      composerCommandService: { buildComposerCommands: async () => scenario === "skill" ? [{ name: "task", kind: "skill", skillId: "skill" }] : [] },
      loadComposerTemplatesCached: async () => scenario === "template" ? [{ name: "task", content: "Generated instruction" }] : [],
    });
    f.host.receipt = { insertedUserMessageId: promptId };
    const request = localInput();
    if (scenario === "automation") markAutomationRequest(request);
    if (scenario === "history") request.truncateFromMessageId = "root";
    if (["template", "skill", "slash-literal"].includes(scenario)) request.content = "/task";
    if (scenario === "collaboration") {
      delete request.messageId;
      request.sessionMessageId = "ledger";
      f.host.collaboration = { id: "ledger", targetSessionId: "s", sourceSessionId: "other", kind: "message", status: "queued", content: "Forwarded" };
    }
    await f.prompt(request);
    assert.equal(f.appends[0].method, "session.appendMessage", scenario);
    assert.equal(f.appends[0].input.ownerOrigin, undefined, scenario);
    assert.deepEqual(f.admitted, [], scenario);
    if (scenario === "template") assert.equal(f.history[0].content, "Generated instruction");
    if (scenario === "skill") assert.match(f.history[0].content, /Call the `Skill` tool/);
  }
});

test("owner retries never append or backfill old rows", async t => {
  const seen = [];
  const f = await fixture(t, { observePersistedUserMessage: row => seen.push(row) });
  f.host.prior = { id: promptId, role: "user", content: "Continue" };
  await f.prompt(localInput());
  assert.deepEqual(f.appends, []);
  assert.deepEqual(seen, []);
  assert.deepEqual(f.admitted, []);
  assert.equal(f.operations.at(-1), "agent.prompt");
});

test("trusted append errors never fall back, publish observation or dispatch the model", async t => {
  for (const errorCode of ["METHOD_NOT_FOUND", "WRITE_FAILED"]) {
    const seen = [];
    const f = await fixture(t, { observePersistedUserMessage: row => seen.push(row), finishTurn: async () => {} });
    f.host.beforeAppend = () => { throw Object.assign(new Error(errorCode), { errorCode }); };
    await assert.rejects(f.prompt(localInput()), { errorCode });
    assert.deepEqual(f.appends.map(row => row.method), ["session.appendOwnerUserMessage"]);
    assert.deepEqual(seen, []);
    assert.deepEqual(f.admitted, []);
    assert.ok(!f.operations.includes("agent.prompt"));
  }
});

test("remote bridge preserves authenticated owner identity without trusting desktop/plugin principals", async t => {
  for (const [principal, text, expected] of [
    [{ subject: "phone", roles: ["owner"], connectionId: "authenticated" }, "Continue", "remote-owner"],
    [DESKTOP_PRINCIPAL, "Continue", undefined],
    [{ subject: "plugin", roles: ["owner"] }, "Continue", undefined],
    [{ subject: "phone", roles: ["owner"], connectionId: " " }, "Continue", undefined],
    [{ subject: "phone", roles: ["controller"], connectionId: "authenticated" }, "Continue", undefined],
    [{ subject: "phone", roles: ["observer"], connectionId: "authenticated" }, "Continue", undefined],
    [{ subject: "phone", roles: ["owner"], connectionId: "authenticated" }, " /task", undefined],
  ]) {
    const f = await fixture(t);
    f.host.receipt = { insertedUserMessageId: promptId };
    const bridge = createAgentHostBridge({
      channels: IPC.invoke, getHost: () => f.host, log() {},
      invoke: async (channel, [request]) => {
        assert.equal(channel, IPC.invoke.agentPrompt);
        return f.prompt(request);
      },
    });
    const start = () => bridge.agentHost.startTurn(principal, { sessionId: "s", input: { text }, context: { requestId: "owner-input" } });
    if (principal.roles.includes("observer")) {
      await assert.rejects(start, error => error.code === "FORBIDDEN");
      assert.deepEqual(f.appends, []);
    } else {
      await start();
      assert.equal(f.appends[0].method, expected ? "session.appendOwnerUserMessage" : "session.appendMessage", principal.subject);
      assert.equal(f.appends[0].input.ownerOrigin, expected, principal.subject);
    }
    assert.deepEqual(f.admitted, expected ? ["s"] : [], principal.subject);
  }
});


test("only a nonempty committed trusted receipt invalidates a wake", async t => {
  for (const id of [undefined, null, "", " ", "canonical-owner-row"]) {
    const seen = [];
    const f = await fixture(t, { observePersistedUserMessage: row => seen.push(row) });
    f.host.receipt = { insertedUserMessageId: id };
    await f.prompt(localInput());
    assert.equal(f.appends[0].method, "session.appendOwnerUserMessage");
    assert.deepEqual(f.admitted, id?.trim() ? ["s"] : []);
    assert.deepEqual(seen, id?.trim() ? [{ sessionId: "s", turnId: "next", messageId: id }] : []);
    assert.equal(f.operations.at(-1), "agent.prompt");
  }
});

test("a failed owner-admission observer cannot fail a committed prompt", async t => {
  const f = await fixture(t, { onOwnerInputAdmitted() { throw new Error("observer failed"); } });
  f.host.receipt = { insertedUserMessageId: promptId };
  await f.prompt(localInput());
  assert.equal(f.operations.at(-1), "agent.prompt");
});

test("remote owner collaboration and automation do not become trusted input", async t => {
  for (const scenario of ["collaboration", "automation"]) {
    const f = await fixture(t);
    f.host.receipt = { insertedUserMessageId: promptId };
    f.host.collaboration = { id: "ledger", targetSessionId: "s", sourceSessionId: "other", kind: "message", status: "queued", content: "Forwarded" };
    const bridge = createAgentHostBridge({
      channels: IPC.invoke, getHost: () => f.host, log() {},
      invoke: async (_channel, [request]) => {
        if (scenario === "automation") markAutomationRequest(request);
        return f.prompt(request);
      },
    });
    await bridge.agentHost.startTurn({ subject: "phone", roles: ["owner"], connectionId: "authenticated" }, {
      sessionId: "s", input: { text: "Continue", ...(scenario === "collaboration" ? { sessionMessageId: "ledger" } : {}) },
      context: { requestId: "owner-" + scenario },
    });
    assert.equal(f.appends[0].method, "session.appendMessage", scenario);
    assert.equal(f.appends[0].input.ownerOrigin, undefined, scenario);
    assert.deepEqual(f.admitted, [], scenario);
  }
});
