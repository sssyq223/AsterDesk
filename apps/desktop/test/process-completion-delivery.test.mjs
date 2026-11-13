import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { AgentHost } from "@asterdesk/agent-host";

const exports = {};
new Function("exports", ts.transpileModule(readFileSync(new URL(
  "../electron/main/runtime/process-completion-delivery.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText)(exports);
const { createProcessCompletionDelivery } = exports;
const owner = { subject: "desktop", roles: ["owner"], pairedDevice: true };
const completion = (id = "job", sessionId = "source") => ({ sessionId, process: {
  processId: id, purpose: "task", status: "exited", exitCode: 0,
  command: "python check.py > results.txt", cwd: "workspace", completedAt: "2026-11-13T12:00:00Z",
  stdoutPath: "scratch/stdout.log", stderrPath: "scratch/stderr.log",
} });

function fixture() {
  const pending = [completion()], prompts = [], errors = [], pushes = [];
  let current = true, ready = true, failPush = false, failAck = false;
  const agent = new AgentHost({
    runtime: {
      prompt: async (input) => { prompts.push(input); return { turnId: `turn-${prompts.length}` }; },
      steer: async () => { throw Error("must queue, not steer"); },
      stop: async () => ({ requested: true }), abort: async () => {}, respondInput: async () => {},
    },
    sessions: { get: async (id) => id === "deleted" ? null : ({ id, title: id, mode: "agent", permissionMode: "ask" }), history: async () => ({ items: [], hasMore: false }) },
    approvals: { resolveTool: async () => {}, resolveContract: async () => {}, listPendingTools: async () => [] },
  });
  const queue = { push: async (input) => {
    pushes.push(input);
    if (failPush) throw Object.assign(Error("queue full"), { code: "AGENT_BUSY" });
    try {
      return await agent.startTurn(owner, { sessionId: input.sessionId, admission: "queue",
        idempotencyKey: input.idempotencyKey, input: { text: input.content }, context: { requestId: "test" } });
    } catch (error) {
      // Match the desktop bridge's forIpc error translation.
      throw Object.assign(new Error(error.message), { errorCode: error.code });
    }
  } };
  const host = { call: async (method, params) => {
    if (method === "process.pendingCompletions") return { completions: [...pending] };
    if (method === "session.get") return { session: params.id === "deleted" ? null : { id: params.id } };
    assert.equal(method, "process.ackCompletion");
    if (failAck) throw Error("lost ack");
    const index = pending.findIndex((item) => item.sessionId === params.sessionId && item.process.processId === params.processId);
    if (index >= 0) pending.splice(index, 1);
    return { acknowledged: index >= 0 };
  } };
  const delivery = createProcessCompletionDelivery({ host, isCurrent: () => current,
    getQueue: () => ready ? queue : null, onError: (e) => errors.push(e) });
  return { pending, prompts, errors, pushes, agent, delivery,
    setCurrent: (v) => { current = v; }, setReady: (v) => { ready = v; },
    setFailPush: (v) => { failPush = v; }, setFailAck: (v) => { failAck = v; } };
}

test("idle completion wakes the source session once through AgentHost with existing permissions", async () => {
  const f = fixture();
  await Promise.all([f.delivery.drain(), f.delivery.drain()]);
  await f.delivery.drain();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].sessionId, "source");
  assert.equal(f.prompts[0].effectivePermissionMode, "ask");
  assert.match(f.prompts[0].content, /results.txt/);
  assert.match(f.prompts[0].content, /Do not rerun/);
  assert.equal(f.pending.length, 0);
});

test("busy completion queues behind existing input and starts after the active turn", async () => {
  const f = fixture();
  const first = await f.agent.startTurn(owner, { sessionId: "source", input: { text: "working" }, context: { requestId: "first" } });
  await f.agent.startTurn(owner, { sessionId: "source", admission: "queue", input: { text: "new user instruction" }, context: { requestId: "user" } });
  await f.delivery.drain();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.agent.queueEntries("source").length, 2);
  f.agent.ingest({ sessionId: "source", turnId: first.turn.id, ts: Date.now(), event: { type: "agent_end", messageIds: [] } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.prompts[1].content, "new user instruction");
  f.agent.ingest({ sessionId: "source", turnId: "turn-2", ts: Date.now(), event: { type: "agent_end", messageIds: [] } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.prompts.length, 3);
  assert.match(f.prompts[2].content, /Background task completed/);
});

test("unavailable bridge and failed admission keep completion pending for retry", async () => {
  const f = fixture();
  f.setReady(false); await f.delivery.drain();
  assert.equal(f.pending.length, 1); assert.equal(f.pushes.length, 0);
  f.setReady(true); f.setFailPush(true); await f.delivery.drain();
  assert.equal(f.pending.length, 1);
  f.setFailPush(false); await f.delivery.drain();
  assert.equal(f.pending.length, 0); assert.equal(f.prompts.length, 1);
});

test("ack failure retries acknowledgement without a second prompt", async () => {
  const f = fixture(); f.setFailAck(true);
  await f.delivery.drain(); await f.delivery.drain();
  assert.equal(f.prompts.length, 1); assert.equal(f.pushes.length, 1);
  f.setFailAck(false); await f.delivery.drain();
  assert.equal(f.pending.length, 0); assert.equal(f.prompts.length, 1);
});

test("deleted sessions discard their notice, other sessions still receive theirs", async () => {
  const f = fixture(); f.pending.unshift(completion("removed", "deleted"));
  await f.delivery.drain();
  assert.equal(f.pending.length, 0); assert.equal(f.prompts.length, 1);
});

test("services, stopped processes and old host generations never wake the model", async () => {
  const f = fixture();
  f.pending[0].process.purpose = "service"; await f.delivery.drain();
  f.pending[0].process.purpose = "task"; f.pending[0].process.status = "stopped"; await f.delivery.drain();
  f.pending[0].process.status = "failed"; f.setCurrent(false); await f.delivery.drain();
  assert.equal(f.prompts.length, 0);
  f.setCurrent(true); await f.delivery.drain(); assert.equal(f.prompts.length, 1);
  f.pending.push(completion("after-dispose")); f.delivery.dispose(); await f.delivery.drain();
  assert.equal(f.prompts.length, 1);
});

test("a host replaced while reading completions cannot admit follow-up work", async () => {
  let current = true, release;
  const read = new Promise((resolve) => { release = resolve; });
  let pushes = 0;
  const delivery = createProcessCompletionDelivery({
    host: { call: () => read }, isCurrent: () => current,
    getQueue: () => ({ push: async () => { pushes++; } }),
    onError: (error) => { throw error; },
  });
  const draining = delivery.drain();
  current = false;
  release({ completions: [completion()] });
  await draining;
  assert.equal(pushes, 0);
});
