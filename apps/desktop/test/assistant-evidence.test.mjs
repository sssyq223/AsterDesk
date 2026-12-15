import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createAssistantController } = await import("../electron/main/services/assistant-controller.ts");
const { AssistantTasks, FileTaskStore } = await import("../electron/main/services/assistant-tasks.ts");
const { assistantTools } = await import("../electron/main/runtime/assistant-tools.ts");

async function fixture(t) {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "assistant-evidence-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const root = join(dataDir, "assistant");
  await mkdir(root);
  await writeFile(join(root, "controller.json"), JSON.stringify({
    version: 1, primarySessionId: "assistant", sessions: [{ sessionId: "assistant" }, { sessionId: "other" }],
    registrations: [], reports: [],
  }));
  const store = new FileTaskStore(join(root, "tasks.json"));
  let now = Date.UTC(2026, 11, 14, 2);
  const dispatches = [];
  const ports = {
    now: () => now,
    async dispatch(task, key) {
      const receipt = { sessionId: task.phase === "work" ? "worker" : "reviewer", messageId: key };
      dispatches.push(receipt);
      return receipt;
    },
    async outcome() { return { status: "running" }; },
  };
  const tasks = new AssistantTasks(store, ports);
  function create(id, independentReview = true, sourceSessionId = "assistant") {
    return tasks.create({
      title: id, objective: "private objective", acceptance: "private acceptance",
      initialSessionId: null, projectPath: dataDir, independentReview, sourceSessionId,
    }, id);
  }
  async function tick(outcome) {
    now += 60_000;
    if (outcome) ports.outcome = async () => outcome;
    assert.deepEqual((await tasks.tick()).errors, []);
  }
  // Re-open both production ledgers on each read. No host, worker or model call is needed.
  function status(query, sessionId = "assistant") {
    return createAssistantController({
      dataDir, host: () => assert.fail("Unexpected Host access"), available: () => false, now: () => now,
    }).managementStatus(sessionId, query);
  }
  return { create, tick, tasks, status, store, dispatches, now: () => now };
}

test("an executor's success cannot replace pending review, a later blocker or user acceptance", async t => {
  const f = await fixture(t);
  const { id } = await f.create("sync");
  const read = async () => (await f.status({ taskId: id })).task;
  await f.tick();
  await f.tick();
  await f.tick({ status: "completed", summary: "Executor says everything passed" });
  const selecting = await read();
  assert.equal(selecting.phase, "review");
  assert.equal(selecting.summary, undefined);
  assert.equal(selecting.receipt, undefined);
  assert.equal(selecting.canAccept, false);
  await f.tick();
  await f.tick();
  await f.tick({ status: "failed", summary: "Review environment missing" });
  const blocked = await read();
  assert.equal(blocked.state, "needs_confirmation");
  assert.equal(blocked.reason, "Review environment missing");
  assert.equal(blocked.lastTransitionAt, f.now());
  assert.equal(blocked.sourceSessionId, "assistant");
  assert.equal(blocked.attempt, 0);
  assert.equal(blocked.summary, undefined);
  assert.deepEqual(blocked.receipt, f.dispatches[1]);
  assert.equal(blocked.canAccept, false);
  assert.equal(blocked.userAccepted, false);
  await assert.rejects(f.tasks.confirm("assistant", id, { action: "complete", note: "Premature" }), /evidence/);
  assert.doesNotMatch(JSON.stringify(blocked), /Executor says|private|events/);
});

test("a review finding is neither a dispatch for rework nor user acceptance", async t => {
  const f = await fixture(t);
  const { id } = await f.create("review");
  await f.tick();
  await f.tick();
  await f.tick({ status: "completed", summary: "All checks passed" });
  await f.tick();
  await f.tick();
  await f.tick({ status: "completed", summary: "Review found a missing test" });
  const { task } = await f.status({ taskId: id });
  assert.equal(task.summary, "Review found a missing test");
  assert.equal(task.summarySource, "reviewer");
  assert.equal(task.canAccept, true);
  assert.equal(task.userAccepted, false);
  assert.equal(task.state, "needs_confirmation");
  assert.equal(f.dispatches.length, 2);
  await f.tasks.confirm("assistant", id, { action: "complete", note: "User accepted the tradeoff" });
  const { task: accepted } = await f.status({ taskId: id });
  assert.equal(accepted.userAccepted, true);
  assert.equal(accepted.canAccept, false);
  assert.equal(accepted.summarySource, "reviewer");
  assert.deepEqual(accepted.receipt, task.receipt);
});

test("exact work evidence refers only to the current attempt and marks partial summaries", async t => {
  const f = await fixture(t);
  const { id } = await f.create("retry", false);
  await f.tick();
  await f.tick();
  await f.tick({ status: "failed", retryable: true });
  const waiting = await f.status({ taskId: id });
  assert.equal(waiting.task.attempt, 1);
  assert.equal(waiting.task.receipt, undefined);
  await f.tick();
  await f.tick({ status: "completed", summary: "w".repeat(810) });
  const { task } = await f.status({ taskId: id });
  assert.equal(task.summarySource, "worker");
  assert.equal(task.summary.length, 800);
  assert.equal(task.truncated, true);
  assert.equal(task.canAccept, true);
  assert.equal(task.userAccepted, false);
  assert.deepEqual(task.receipt, f.dispatches[1]);
  assert.notEqual(task.receipt.messageId, f.dispatches[0].messageId);
});

test("timeline pages return recorded transitions only, scoped by owner with explicit gaps", async t => {
  const f = await fixture(t);
  const { id } = await f.create("timeline");
  const query = { taskId: id, timeline: true, limit: 2 };
  await f.tick();
  await f.tick();
  await f.tick({ status: "failed", summary: "blocker".repeat(100) });
  const { timeline: first, task } = await f.status(query);
  assert.equal(first.scope, "recorded_transitions_only");
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 2);
  assert.equal(task.truncated, true);
  assert.deepEqual(first.events.map(e => e.state), ["pending", "selecting"]);
  assert.equal(first.events[0].at, task.createdAt);
  const { timeline: second } = await f.status({ ...query, offset: first.nextOffset });
  assert.deepEqual(second.events.map(e => e.state), ["dispatching", "running"]);
  const { timeline: last } = await f.status({ ...query, offset: second.nextOffset });
  assert.equal(last.events.length, 1);
  assert.equal(last.events[0].truncated, true);
  assert.equal(last.events[0].note.length, 400);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(await f.status(query, "other"), { task: null });
  await assert.rejects(f.status(query, "worker"), /PERMISSION_DENIED/);
  const ledger = await f.store.load();
  ledger.tasks[0].events = [];
  await f.store.save(ledger);
  const empty = await f.status(query);
  assert.equal(empty.timeline.hasKnownGaps, true);
  assert.deepEqual(empty.timeline.events, []);
  assert.equal(empty.task.lastTransitionAt, undefined);
});

test("overview prioritizes decisions, counts by state and keeps unrelated task details private", async t => {
  const f = await fixture(t);
  const { id } = await f.create("older", false);
  await f.tick();
  await f.tick();
  await f.tick({ status: "completed", summary: "unverified report" });
  await f.tick();
  await f.create("newer");
  await f.create("unrelated", true, "other");
  const overview = await f.status({ limit: 1 });
  assert.deepEqual(overview.byState, { needs_confirmation: 1, pending: 1 });
  assert.deepEqual(overview.tasks.map(task => task.id), [id]);
  assert.equal(overview.hasMore, true);
  assert.doesNotMatch(JSON.stringify(overview), /unrelated|unverified report|private|receipt|events/);
  assert.deepEqual(await f.status({ view: "tasks", countOnly: true }), { count: 2 });
  assert.equal((await f.status({ taskId: "newer" })).task.id, "newer");
  assert.deepEqual(await f.status({ taskId: "unrelated" }), { task: null });
});

test("the status tool only enables paging for an explicit single-task timeline", async t => {
  const f = await fixture(t);
  const tool = assistantTools.find(t => t.name === "AssistantStatus");
  assert.equal(tool.parameters.properties.timeline.type, "boolean");
  for (const query of [
    { timeline: true }, { taskId: "x", timeline: 1 }, { taskId: "x", limit: 2 },
    { taskId: "x", timeline: true, view: "reports" }, { taskId: "x", timeline: true, countOnly: true },
    { taskId: "x", timeline: true, limit: 11 }, { taskId: "x", timeline: true, offset: -1 },
  ]) await assert.rejects(f.status(query));
});

test("a pause remains authoritative after restarting even when a successful receipt exists", async t => {
  const f = await fixture(t);
  const { id } = await f.create("paused", false);
  await f.tick();
  await f.tick();
  await f.tick({ status: "completed", summary: "Worker reported success" });
  await f.tasks.pause("assistant", id);
  await f.tick();
  const { task: paused } = await f.status({ taskId: id });
  assert.equal(paused.state, "paused");
  assert.equal(paused.canAccept, false);
  assert.equal(paused.userAccepted, false);
  assert.equal(paused.summary, undefined);
  assert.deepEqual(paused.receipt, f.dispatches[0]);
  await f.tasks.confirm("assistant", id, { action: "resume", note: "Resume" });
  const { task: resumed } = await f.status({ taskId: id });
  assert.equal(resumed.canAccept, true);
  assert.equal(resumed.summarySource, "worker");
  assert.equal(f.dispatches.length, 1);
});

test("malformed historical events cannot forge a new state or change page offsets", async t => {
  const f = await fixture(t);
  const { id } = await f.create("gapped");
  const ledger = await f.store.load();
  ledger.tasks[0].events.push(
    { state: "running", note: "no timestamp" },
    { state: "fabricated", at: f.now(), note: "untrusted" },
    { state: "pending", at: f.now(), note: 1 },
    null,
    { state: "pending", at: f.now(), note: "Still waiting", extra: "private detail" },
  );
  await f.store.save(ledger);
  const { timeline } = await f.status({ taskId: id, timeline: true });
  assert.equal(timeline.hasKnownGaps, true);
  assert.equal(timeline.nextOffset, 5);
  assert.equal(timeline.events.length, 1);
  const next = await f.status({ taskId: id, timeline: true, offset: timeline.nextOffset });
  assert.deepEqual(next.timeline.events, [{ state: "pending", at: f.now(), note: "Still waiting" }]);
  assert.equal(next.timeline.hasMore, false);
});

test("one old task is reachable outside the management page and independent of unrelated ledgers", async t => {
  const f = await fixture(t);
  const { id } = await f.create("first");
  const ledger = await f.store.load();
  for (let index = 1; index <= 110; index++) {
    ledger.tasks.push({
      ...ledger.tasks[0], id: "later-" + index,
      title: "irrelevant", updatedAt: f.now() + index, objective: "x".repeat(16_000),
    });
  }
  await f.store.save(ledger);
  const list = await f.status({ view: "tasks" });
  assert.equal(list.tasks.length, 5);
  assert.equal(list.byState.pending, 111);
  assert.ok(list.tasks.every(task => task.id !== id));
  const exact = await f.status({ taskId: id });
  assert.equal(exact.task.id, id);
  assert.ok(JSON.stringify(exact).length < 1000);
  assert.doesNotMatch(JSON.stringify(exact), /irrelevant|events|private/);
});
