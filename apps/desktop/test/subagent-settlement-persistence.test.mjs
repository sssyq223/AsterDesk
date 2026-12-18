import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");

test("discarded drafts add usage once to the parent turn only", () => {
  const costs = [];
  const { persistAgentEvent } = createEventPersistence({
    activeTurns: new Map([["session", "turn"]]),
    approvedExecutionIdsBySession: new Map(),
    addActiveTurnUsage: (_session, usage) => { if (usage) costs.push(usage.totalTokens); },
  });
  const envelope = { sessionId: "session", turnId: "turn",
    event: { type: "turn_end", retryUsage: { totalTokens: 11 }, subagentUsage: { totalTokens: 7 } } };
  persistAgentEvent({ ...envelope, parentToolCallId: "nested" });
  persistAgentEvent(envelope);
  assert.equal(costs.reduce((sum, n) => sum + n, 0), 18);
});

test("a settled Task snapshot survives corrupt outbox recovery with its original turn and metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-settlement-"));
  const silent = () => undefined;
  try {
    const corrupt = Buffer.from('[{"key":"torn"');
    await writeFile(join(dir, "session-message-outbox.json"), corrupt);
    const persistenceOutbox = new PersistenceOutbox(dir, silent);
    const queued = [];
    const enqueue = persistenceOutbox.enqueue.bind(persistenceOutbox);
    persistenceOutbox.enqueue = (...args) => {
      const pending = enqueue(...args);
      queued.push(pending);
      return pending;
    };
    const { persistAgentEvent } = createEventPersistence({
      runtimeState: { host: null },
      activeTurns: new Map([["session", "newer-turn"]]),
      activeToolCalls: new Map(),
      activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
      approvedExecutionIdsBySession: new Map(),
      approvedExecutionTurns: new Map(),
      pendingExecutionFinishes: new Map(),
      planSubmissionTurnIds: new Set(),
      persistenceOutbox,
      logger: { app: silent },
    });
    const message = {
      id: "task-call", role: "tool", toolName: "Task", toolCallId: "task-call",
      toolArgs: { agent: "explorer", task: "Inspect the code" },
      toolStatus: "success", status: "complete", content: "completed",
      createdAt: "2026-09-13T00:00:00.000Z", toolDurationMs: 5,
      toolUsage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      toolResult: { details: { delegationId: "delegate", status: "completed", completedAt: 1000 } },
    };
    persistAgentEvent({ sessionId: "session", turnId: "original-turn", ts: 1000,
      event: { type: "message_end", message } });
    await Promise.all(queued);
    const copies = (await readdir(dir)).filter((name) => name.includes(".corrupt-"));
    assert.equal(copies.length, 1);
    assert.deepEqual(await readFile(join(dir, copies[0])), corrupt);
    await persistenceOutbox.flush(() => null);
    assert.equal(persistenceOutbox.size(), 1);
    const recovered = new PersistenceOutbox(dir, silent);
    const writes = [];
    await recovered.flush(() => ({ isAvailable: () => true, call: async (method, params) => {
      writes.push({ method, params });
      return {};
    } }));
    assert.equal(recovered.size(), 0);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, "session.appendMessage");
    assert.equal(writes[0].params.turnId, "original-turn");
    assert.deepEqual(writes[0].params.message, message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("settlement replacing an in-flight Task append is written after the initial snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-outbox-race-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  let releaseFirst;
  let firstStarted;
  const started = new Promise((resolve) => { firstStarted = resolve; });
  const pending = new Promise((resolve) => { releaseFirst = resolve; });
  const written = [];
  const host = { isAvailable: () => true, call: async (_method, params) => {
    written.push(params.message);
    if (written.length === 1) {
      firstStarted();
      await pending;
    }
    return {};
  } };
  try {
    const entry = { key: "message:session:task", sessionId: "session", turnId: "turn" };
    await outbox.enqueue({ ...entry, message: { status: "running" } }, () => host);
    await started;
    await outbox.enqueue({ ...entry, message: { status: "completed" } }, () => host);
    releaseFirst();
    await outbox.flush(() => host);
    assert.deepEqual(written, [{ status: "running" }, { status: "completed" }]);
    assert.equal(outbox.size(), 0);
  } finally {
    releaseFirst();
    await outbox.flush(() => host);
    await rm(dir, { recursive: true, force: true });
  }
});


test("tool settlement reports a blocked outbox without discarding its in-memory snapshot", async (t) => {
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const fs = createRequire(import.meta.url)("node:fs/promises");
  const open = fs.open;
  fs.open = async (path, ...args) => {
    if (String(path).includes(".corrupt-")) throw new Error("preservation denied");
    return open(path, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.open = open; syncBuiltinESMExports(); });
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "settlement-blocked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = Buffer.from('["unfinished"');
  const path = join(dir, "session-message-outbox.json");
  await writeFile(path, raw);
  const persistenceOutbox = new PersistenceOutbox(dir, () => undefined);
  let observed;
  const logged = new Promise((resolve) => { observed = resolve; });
  const { persistAgentEvent } = createEventPersistence({
    runtimeState: { host: null }, activeTurns: new Map([["session", "turn"]]),
    activeToolCalls: new Map(), activeToolCallKey: (session, tool) => `${session}:${tool}`,
    approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(),
    pendingExecutionFinishes: new Map(), planSubmissionTurnIds: new Set(),
    persistenceOutbox,
    logger: { app: (...row) => observed(row) },
  });
  const message = { id: "task", role: "tool", toolName: "Task", content: "completed" };
  persistAgentEvent({ sessionId: "session", turnId: "turn", ts: 1000,
    event: { type: "message_end", message } });
  const row = await logged;
  assert.equal(row[2], "tool snapshot persistence enqueue failed");
  assert.match(row[3].data, /outbox.*blocked/i);
  assert.equal(persistenceOutbox.size("session"), 1);
  await assert.rejects(persistenceOutbox.flush(() => null), /outbox.*blocked/i);
  assert.deepEqual(await readFile(path), raw);
});