import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");

const iso = (ts) => new Date(ts).toISOString();

let slice;

function fixture(activeSessionId = "s") {
  const toolStarts = new Map();
  const cacheCalls = [];
  let state = {
    activeSessionId,
    messages: [],
    retainedTranscripts: {},
    sessionHistory: {},
    runningSessions: {},
    agentStatuses: {},
    latestTurnResults: {},
    sessionOutcomes: {},
    pendingPermissions: {},
    pendingAsks: {},
    isRunning: false,
    // The frame batcher replays coalesced events through the store action.
    handleAgentEvent: (envelope) => slice.handleAgentEvent(envelope),
  };
  const runtime = {
    submittedComposerDrafts: new Map(),
    liveSessionTranscripts: new Set(),
    sessionTranscriptCache: new Map(),
    cacheBackgroundTranscriptEvent: (envelope) => cacheCalls.push(envelope),
    recordToolStart: (toolCallId, value) => toolStarts.set(toolCallId, value),
    getToolStart: (toolCallId) => toolStarts.get(toolCallId),
    removeToolStart: (toolCallId) => toolStarts.delete(toolCallId),
  };
  slice = createEventsSlice({
    get: () => state,
    set: (update) => {
      state = { ...state, ...(typeof update === "function" ? update(state) : update) };
    },
    runtime,
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
    sessionModeForPlanningState: () => "agent",
    openPlanArtifact() {},
    notifyInteractivePrompt() {},
    triggerAutoTitleSummarization: async () => {},
    flushPendingSessionConfiguration: async () => {},
    refreshSessionCompactions: async () => {},
    assistantErrorMessage: (error) => ({
      id: "error",
      role: "assistant",
      content: error.message,
      createdAt: iso(0),
      status: "error",
      isError: true,
      error,
    }),
    withCompactionMark: (marks, mark) => [...(marks ?? []), mark],
  });
  return {
    state: () => state,
    runtime,
    cacheCalls,
    emit: (event, ts) => slice.handleAgentEvent({ sessionId: "s", ts, event }),
  };
}

test("replayed tool lifecycle events keep one stable row per execution id", () => {
  const f = fixture();
  const start = {
    type: "tool_start",
    toolCallId: "call-1",
    toolName: "Bash",
    args: { command: "ls" },
  };

  f.emit(start, 1000);
  assert.equal(f.state().messages.length, 1);
  assert.equal(f.state().messages[0].createdAt, iso(1000));
  assert.equal(f.state().messages[0].toolStatus, "running");
  assert.equal(f.runtime.getToolStart("call-1").createdAt, iso(1000));

  // Redelivered start while the same execution is still running.
  f.emit(start, 2000);
  assert.equal(f.state().messages.length, 1, "replayed start must not append a row");
  assert.equal(f.state().messages[0].toolStatus, "running");
  assert.equal(
    f.state().messages[0].createdAt,
    iso(1000),
    "replayed start must not reset createdAt",
  );
  assert.equal(
    f.runtime.getToolStart("call-1").createdAt,
    iso(1000),
    "replayed start must not wipe the first start time",
  );

  const end = { type: "tool_end", toolCallId: "call-1", result: { ok: true } };
  f.emit(end, 4000);
  let row = f.state().messages[0];
  assert.equal(row.toolStatus, "success");
  assert.equal(row.status, "complete");
  assert.equal(row.toolCompletedAt, iso(4000));
  assert.equal(row.toolDurationMs, 3000);
  assert.equal(row.toolName, "Bash");
  assert.deepEqual(row.toolArgs, { command: "ls" });
  assert.equal(f.runtime.getToolStart("call-1"), undefined);

  // Redelivered end after completion must not recompute without the start row.
  f.emit(end, 9000);
  row = f.state().messages[0];
  assert.equal(f.state().messages.length, 1, "replayed end must not append a row");
  assert.equal(row.toolCompletedAt, iso(4000), "replayed end keeps first completion time");
  assert.equal(row.toolDurationMs, 3000, "replayed end keeps measured duration");
  assert.equal(row.toolName, "Bash");
  assert.deepEqual(row.toolArgs, { command: "ls" });

  // Redelivered start after completion must not revive or duplicate the row.
  f.emit(start, 10000);
  row = f.state().messages[0];
  assert.equal(f.state().messages.length, 1, "replayed start must not revive a completed row");
  assert.equal(row.toolStatus, "success");
  assert.equal(row.toolCompletedAt, iso(4000));
  assert.equal(f.runtime.getToolStart("call-1"), undefined);
});

test("a unique execution id remains independent of prior replayed calls", () => {
  const f = fixture();
  f.emit(
    { type: "tool_start", toolCallId: "call-1", toolName: "Read", args: { path: "a" } },
    1000,
  );
  f.emit({ type: "tool_end", toolCallId: "call-1", result: "first" }, 2000);

  f.emit(
    { type: "tool_start", toolCallId: "call-2", toolName: "Read", args: { path: "b" } },
    3000,
  );
  assert.equal(f.state().messages.length, 2);
  assert.equal(f.state().messages[0].toolStatus, "success");
  assert.equal(f.state().messages[1].toolCallId, "call-2");
  assert.equal(f.state().messages[1].toolStatus, "running");
  assert.equal(f.state().messages[1].createdAt, iso(3000));

  f.emit({ type: "tool_end", toolCallId: "call-2", result: "second" }, 5000);
  assert.equal(f.state().messages.length, 2);
  assert.equal(f.state().messages[1].toolStatus, "success");
  assert.equal(f.state().messages[1].toolDurationMs, 2000);
});

test("orphan tool end still appends once and repeated delivery stays stable", () => {
  const f = fixture();
  const end = { type: "tool_end", toolCallId: "orphan", result: "late result" };

  f.emit(end, 500);
  assert.equal(f.state().messages.length, 1);
  assert.equal(f.state().messages[0].toolCallId, "orphan");
  assert.equal(f.state().messages[0].toolStatus, "success");
  assert.equal(f.state().messages[0].createdAt, iso(500));
  assert.equal(f.state().messages[0].toolCompletedAt, iso(500));
  assert.equal(f.state().messages[0].toolDurationMs, 0);
  assert.equal(f.state().messages[0].content, "late result");

  f.emit(end, 8000);
  assert.equal(f.state().messages.length, 1, "replayed orphan end must not append");
  assert.equal(f.state().messages[0].toolCompletedAt, iso(500));
  assert.equal(f.state().messages[0].content, "late result");
});

test("background replay never republishes an already tracked execution", () => {
  const f = fixture("other");
  const completed = {
    id: "call-1",
    role: "tool",
    content: "done",
    createdAt: iso(1000),
    toolCallId: "call-1",
    toolName: "Bash",
    toolArgs: { command: "ls" },
    toolStatus: "success",
    toolCompletedAt: iso(4000),
    toolDurationMs: 3000,
    status: "complete",
  };
  f.runtime.sessionTranscriptCache.set("s", [completed]);

  f.emit(
    { type: "tool_start", toolCallId: "call-1", toolName: "Bash", args: { command: "ls" } },
    9000,
  );
  assert.equal(f.cacheCalls.length, 0, "replayed background start must not republish");
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("s"), [completed]);

  f.emit({ type: "tool_end", toolCallId: "call-1", result: "done" }, 9500);
  assert.equal(f.cacheCalls.length, 0, "replayed background end must not republish");
  assert.deepEqual(f.runtime.sessionTranscriptCache.get("s"), [completed]);

  // Orphan ends and genuine new execution ids still reach the background cache.
  f.emit({ type: "tool_end", toolCallId: "orphan", result: "late" }, 10000);
  assert.equal(f.cacheCalls.length, 1);
  f.emit({ type: "tool_start", toolCallId: "call-2", toolName: "Read", args: {} }, 11000);
  assert.equal(f.cacheCalls.length, 2);

  // A retained transcript (no live cache entry) is tracked the same way.
  const retained = { ...completed, id: "call-9", toolCallId: "call-9" };
  f.runtime.sessionTranscriptCache.delete("s");
  f.state().retainedTranscripts.s = [retained];
  f.emit(
    { type: "tool_start", toolCallId: "call-9", toolName: "Bash", args: { command: "ls" } },
    12000,
  );
  f.emit({ type: "tool_end", toolCallId: "call-9", result: "done" }, 12500);
  assert.equal(f.cacheCalls.length, 2, "replay in a retained transcript must not republish");
  assert.deepEqual(f.state().retainedTranscripts.s, [retained]);
});

test("streamed tool arguments promote a provisional row into the running call", () => {
  const f = fixture();
  const preliminary = (command, ts) =>
    f.emit(
      { type: "tool_call_delta", toolCallId: "call-s", toolName: "Bash", args: { command } },
      ts,
    );

  // Deltas are batched until the next frame; nothing is painted synchronously.
  preliminary("pnpm", 1000);
  preliminary("pnpm test", 1100);
  assert.equal(f.state().messages.length, 0);

  // `tool_start` flushes the coalesced provisional row and then promotes it.
  f.emit(
    { type: "tool_start", toolCallId: "call-s", toolName: "Bash", args: { command: "pnpm test --runInBand" } },
    2000,
  );
  assert.equal(f.state().messages.length, 1);
  let row = f.state().messages[0];
  assert.equal(row.id, "call-s");
  assert.equal(row.toolStatus, "running");
  assert.equal(row.status, "streaming");
  assert.equal(row.toolArgsStreaming, undefined);
  assert.deepEqual(row.toolArgs, { command: "pnpm test --runInBand" });
  assert.equal(
    f.runtime.getToolStart("call-s").createdAt,
    iso(2000),
    "promotion records the real start even though a provisional row existed",
  );

  // A late argument delta must not revive the streaming flag once running.
  preliminary("pnpm test --watch", 2500);
  f.emit({ type: "tool_update", toolCallId: "call-s", partialResult: "line 1\nline 2" }, 3000);
  f.emit({ type: "tool_end", toolCallId: "call-s", result: "done" }, 4000);
  assert.equal(f.state().messages.length, 1);
  row = f.state().messages[0];
  assert.equal(row.toolStatus, "success");
  assert.equal(row.status, "complete");
  assert.equal(row.toolArgsStreaming, undefined);
  assert.deepEqual(row.toolArgs, { command: "pnpm test --runInBand" });
  assert.equal(row.content, "done");
  assert.equal(row.toolDurationMs, 2000);
  assert.equal(f.runtime.getToolStart("call-s"), undefined);
});
