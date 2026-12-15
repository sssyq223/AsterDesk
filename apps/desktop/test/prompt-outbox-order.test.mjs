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

const promptId = "11111111-1111-4111-8111-111111111111";
const previous = [
  { id: "work", role: "tool", status: "complete", content: "result" },
  { id: "failure", role: "assistant", status: "error", content: "", error: { code: "UNKNOWN_ERROR" } },
];

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "prompt-outbox-"));
  const outbox = new PersistenceOutbox(dir, () => {});
  const handlers = new Map();
  const activeTurns = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const history = [];
  const operations = [];
  const host = {
    isAvailable: () => true,
    async call(method, input) {
      if (method === "settings.get") host.onSettings?.();
      if (method === "settings.get" || method === "session.getMessage") return {};
      if (method === "session.get") return { session: { id: input.id } };
      if (method === "session.appendMessage") {
        await host.beforeAppend?.(input);
        history.push(input.message);
        operations.push(input.message.id);
        return {};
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
  return { host, history, operations, outbox, queue, send };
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
