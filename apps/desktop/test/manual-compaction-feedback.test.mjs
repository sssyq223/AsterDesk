import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptSlice } = await import("../src/stores/slices/transcript-slice.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { api } = await import("../src/lib/api.ts");
const { mergeCompactionMark } = await import("@asterdesk/shared");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const toasts = [];
  const terminal = { turnId: "previous", status: "completed", finishedAt: 10 };
  let state = {
    activeSessionId: "s", isRunning: false, runningSessions: {}, manualCompactions: {},
    agentStatuses: {}, latestTurnResults: { s: terminal }, sessionOutcomes: {},
    sessionCompactions: {}, queuePaused: {}, pendingPermissions: {}, pendingAsks: {},
    messages: [], error: null, planningStates: {}, pendingPlans: {}, sessions: [],
    refreshQueuedPrompts: async () => {}, refreshSessions: async () => {},
    showToast: (...args) => toasts.push(args),
  };
  const get = () => state;
  const set = update => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; };
  const runtime = {
    submittedComposerDrafts: new Map(), liveSessionTranscripts: new Set(),
    cacheBackgroundTranscriptEvent() {},
  };
  const shared = { get, set, runtime, flushPendingSessionConfiguration: async () => {} };
  const transcript = createTranscriptSlice(shared);
  const events = createEventsSlice({
    ...shared,
    withoutRecordKey: (record, key) => Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
    withCompactionMark: mergeCompactionMark,
    refreshSessionCompactions: async () => {}, triggerAutoTitleSummarization: async () => {},
  });
  state = { ...state, ...transcript, ...events };
  return { get, set, toasts, terminal, compact: transcript.compactContext,
    emit: (event, turnId = "previous", ts = Date.now()) => events.handleAgentEvent({ sessionId: "s", turnId, ts, event }) };
}

function mockCompact(t, callback) {
  const original = api.compact;
  api.compact = callback;
  t.after(() => { api.compact = original; });
}
const progress = { version: 1, id: "manual-slot", throughMessageId: "answer", phase: "running", attempt: 1 };

test("manual admission is visible before events and clears busy state even without an end event", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  assert.equal(typeof f.get().manualCompactions.s.requestedAt, "number");
  assert.equal(typeof f.get().manualCompactions.s.requestId, "number");
  assert.equal(f.get().isRunning, true);
  assert.equal(f.get().runningSessions.s, true);
  assert.deepEqual(f.get().latestTurnResults.s, f.terminal);
  pending.resolve({ ok: true }); await request;
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.get().isRunning, false);
  assert.equal(f.get().runningSessions.s, false);
});

test("manual start after a settled turn accepts its old turn id without reopening the dialogue", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress });
  assert.equal(f.get().sessionCompactions.s?.[0]?.phase, "running");
  assert.deepEqual(f.get().latestTurnResults.s, f.terminal);
  f.emit({ type: "compaction_end", reason: "manual", ok: true,
    mark: { id: progress.id, throughMessageId: "answer", generation: 2, summaryTokens: 5, summarized: true } });
  assert.equal(f.get().sessionCompactions.s[0].phase, undefined);
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.get().isRunning, false);
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", 5);
  assert.equal(f.get().runningSessions.s, false, "late start cannot reopen completed compaction");
  pending.resolve({ ok: true }); await request;
});

test("manual compaction works after a confirmed abort while stale agent starts stay blocked", async t => {
  const f = fixture(); const pending = deferred();
  f.set({ latestTurnResults: { s: { ...f.terminal, errorCode: "TURN_ABORTED" } } });
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress });
  assert.equal(f.get().sessionCompactions.s?.[0]?.phase, "running");
  f.emit({ type: "agent_start" });
  assert.equal(f.get().latestTurnResults.s.errorCode, "TURN_ABORTED");
  pending.resolve({ ok: true }); await request;
});

test("busy and duplicate manual submissions give feedback without a second request", async t => {
  const f = fixture(); const pending = deferred(); let calls = 0;
  mockCompact(t, () => { calls++; return pending.promise; });
  f.set({ isRunning: true, runningSessions: { s: true } });
  await f.compact(); assert.equal(calls, 0); assert.equal(f.toasts.length, 1);
  f.set({ isRunning: false, runningSessions: {} });
  const request = f.compact(); await f.compact();
  assert.equal(calls, 1); assert.equal(f.toasts.length, 2);
  pending.resolve({ ok: true }); await request;
});

test("API failure clears pending state and preserves the compaction failure queue pause", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  pending.reject(Object.assign(new Error("failed"), { code: "CONTEXT_COMPACTION_FAILED" }));
  await request;
  assert.equal(f.get().isRunning, false);
  assert.equal(f.get().runningSessions.s, false);
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.get().queuePaused.s, "context-compaction-failed");
});

test("a rejected API call reports failure and does not change the selected session's busy state", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.set({ activeSessionId: "other", isRunning: true, runningSessions: { s: true, other: true } });
  pending.reject(new Error("transport unavailable")); await request;
  assert.equal(f.get().isRunning, true);
  assert.equal(f.get().runningSessions.other, true);
  assert.equal(f.get().runningSessions.s, false);
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.toasts[0][0], "transport unavailable");
});

test("an old API completion cannot clear a newer conversational turn", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_end", reason: "manual", ok: true });
  f.emit({ type: "agent_start" }, "next", 30);
  pending.resolve({ ok: true }); await request;
  assert.equal(f.get().runningSessions.s, true);
  assert.equal(f.get().isRunning, true);
});

test("manual progress from an old turn cannot take ownership of a newer running turn", () => {
  const f = fixture();
  f.emit({ type: "agent_start" }, "next", 30);
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", 20);
  assert.equal(f.get().sessionCompactions.s, undefined);
  assert.equal(f.get().runningSessions.s, true);
});

test("late manual starts after API settlement cannot reopen a completed operation", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  pending.resolve({ accepted: true }); await request;
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", 30);
  assert.equal(f.get().sessionCompactions.s, undefined);
  assert.equal(f.get().runningSessions.s, false);
  assert.equal(f.get().isRunning, false);
});


test("an old manual end cannot settle the next admitted compaction", async t => {
  const f = fixture(); const first = deferred(); const second = deferred();
  let calls = 0;
  mockCompact(t, () => (++calls === 1 ? first : second).promise);
  const a = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress });
  f.emit({ type: "compaction_end", reason: "manual", ok: true,
    mark: { id: progress.id, throughMessageId: "answer", generation: 2, summaryTokens: 5, summarized: true } });
  const b = f.compact();
  const nextProgress = { ...progress, id: "next-slot" };
  f.emit({ type: "compaction_start", reason: "manual", progress: nextProgress });
  const owner = f.get().manualCompactions.s;
  f.emit({ type: "compaction_end", reason: "manual", ok: true,
    mark: { id: progress.id, throughMessageId: "answer", generation: 2, summaryTokens: 5, summarized: true } });
  assert.deepEqual(f.get().manualCompactions.s, owner);
  assert.equal(f.get().isRunning, true);
  first.resolve({ accepted: true }); await a;
  assert.equal(f.get().runningSessions.s, true);
  second.resolve({ accepted: true }); await b;
});

test("a delayed failed API cannot pause or report an error against a newer turn", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_end", reason: "manual", ok: true });
  f.emit({ type: "agent_start" }, "next", Date.now() + 1);
  const toastCount = f.toasts.length;
  pending.reject(Object.assign(new Error("old failure"), { code: "CONTEXT_COMPACTION_FAILED" }));
  await request;
  assert.equal(f.get().queuePaused.s, undefined);
  assert.equal(f.get().isRunning, true);
  assert.equal(f.toasts.length, toastCount);
});

test("API settlement without an end event interrupts its owned prepared draft", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress });
  f.emit({ type: "status", status: { isRunning: true, compactionProgress: { ...progress, phase: "prepared", preview: { summary: "Adopted prepared draft" } } } });
  assert.equal(f.get().sessionCompactions.s[0].phase, "prepared");
  assert.equal(f.get().sessionCompactions.s[0].preview?.summary, "Adopted prepared draft");
  pending.resolve({ accepted: true }); await request;
  assert.equal(f.get().sessionCompactions.s[0].phase, "interrupted");
  assert.equal(f.get().sessionCompactions.s[0].preview, undefined, "manual interruption discards reader");
  assert.equal(f.get().isRunning, false);
});

test("a start predating admission cannot acquire the current request", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const beforeAdmission = Date.now() - 1000;
  const request = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", beforeAdmission);
  assert.equal(f.get().sessionCompactions.s, undefined);
  pending.resolve({ accepted: true }); await request;
});

test("a new user boundary releases manual ownership before the next agent start", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "message_start", message: {
    id: "next-user", role: "user", content: "Continue", createdAt: "2026-12-06T00:00:00Z",
  } }, "next", Date.now() + 1);
  pending.reject(Object.assign(new Error("old failure"), { code: "CONTEXT_COMPACTION_FAILED" }));
  await request;
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.get().queuePaused.s, undefined, "old failure cannot pause the newly admitted turn");
  assert.equal(f.get().isRunning, true);
});

test("a superseding turn interrupts the old manual row before its API settles", async t => {
  const f = fixture(); const pending = deferred();
  mockCompact(t, () => pending.promise);
  const request = f.compact();
  f.emit({ type: "compaction_start", reason: "manual", progress });
  f.emit({ type: "agent_start" }, "next", Date.now() + 1);
  pending.resolve({ accepted: true }); await request;
  assert.equal(f.get().sessionCompactions.s[0].phase, "interrupted");
  assert.equal(f.get().runningSessions.s, true);
  assert.equal(f.get().isRunning, true);
});

test("remote-initiated manual compaction on an idle session displays live progress and settles cleanly on desktop", () => {
  const f = fixture();
  const startedAt = Date.now();
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", startedAt);
  assert.equal(f.get().sessionCompactions.s?.[0]?.phase, "running");
  assert.equal(f.get().runningSessions.s, true);
  assert.equal(f.get().isRunning, true);
  assert.equal(f.get().manualCompactions.s?.compactionId, progress.id);
  f.emit(
    {
      type: "compaction_end",
      reason: "manual",
      ok: true,
      mark: { id: progress.id, throughMessageId: "answer", generation: 2, summaryTokens: 5, summarized: true },
    },
    "previous",
    startedAt + 1000,
  );
  assert.equal(f.get().sessionCompactions.s[0].phase, undefined);
  assert.equal(f.get().manualCompactions.s, undefined);
  assert.equal(f.get().runningSessions.s, false);
  assert.equal(f.get().isRunning, false);
  // A late duplicate start from the same or earlier timestamp must not reopen compaction.
  f.emit({ type: "compaction_start", reason: "manual", progress }, "previous", startedAt);
  assert.equal(f.get().runningSessions.s, false);
  assert.equal(f.get().isRunning, false);
});
