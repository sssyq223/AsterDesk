import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");

const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { collectDelegationStatuses, subagentOutcome } = await import("../src/lib/subagent-topology.ts");

const iso = (ts) => new Date(ts).toISOString();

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
  const slice = createEventsSlice({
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
  state = {
    ...state,
    handleAgentEvent: (envelope) => slice.handleAgentEvent(envelope),
    refreshQueuedPrompts: () => {},
    refreshSessions: () => {},
  };
  return {
    state: () => state,
    runtime,
    cacheCalls,
    emit: (event, ts, extra = {}) => slice.handleAgentEvent({ sessionId: "s", ts, ...extra, event }),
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

test("a settled turn still accepts its Task snapshot and live delegate rows", () => {
  const f = fixture();
  f.emit({ type: "agent_start" }, 1000, { turnId: "old" });
  f.emit({ type: "tool_start", toolCallId: "task", toolName: "Task", args: { prompt: "work" } }, 1100, { turnId: "old" });
  f.emit({ type: "tool_update", toolCallId: "task", partialResult: { delegationId: "d1", status: "running" } }, 1200, { turnId: "old" });
  f.emit({ type: "agent_end", messageIds: [] }, 2000, { turnId: "old" });
  assert.equal(f.state().runningSessions.s, false);

  // A late ordinary status from the settled turn is still ignored.
  f.emit({ type: "status", status: { sessionId: "s", isRunning: true, activity: { phase: "waiting-model", since: 1 } } }, 2100, { turnId: "old" });
  assert.equal(f.state().runningSessions.s, false);

  f.emit({ type: "tool_start", toolCallId: "child-tool", toolName: "Read", args: { path: "a" } }, 2200, {
    turnId: "old", parentToolCallId: "task", agentName: "explorer",
  });
  assert.ok(f.state().messages.some((row) => row.toolCallId === "child-tool" && row.parentToolCallId === "task"));
  const taskMessage = {
    id: "task", role: "tool", content: "done", createdAt: iso(1100), status: "complete",
    toolCallId: "task", toolName: "Task", toolResult: { details: { delegationId: "d1", status: "completed" } },
  };
  f.emit({ type: "message_end", message: taskMessage }, 2300, { turnId: "old" });
  const task = f.state().messages.find((row) => row.toolCallId === "task");
  assert.equal(task.status, "complete");
  assert.equal(f.state().runningSessions.s, false);
  assert.equal(f.state().latestTurnResults.s.turnId, "old");
});

for (const outcome of ["completed", "failed", "stopped"]) {
  test("a late running Task snapshot cannot replace its " + outcome + " receipt", () => {
    const f = fixture();
    const emit = (event, ts) => f.emit(event, ts, { turnId: "parent" });
    const projectedOutcome = () => {
      const items = buildTranscriptEntries(f.state().messages).entries.flatMap(entry =>
        entry.kind === "assistant-turn" ? entry.parts.flatMap(part => part.kind === "activity" ? part.items : []) : []);
      const task = items.find(item => item.kind === "tool" && item.message.toolCallId === "task");
      assert.ok(task, "the original Task remains projected without lifecycle polling rows");
      return subagentOutcome(task.message, collectDelegationStatuses(items, { turnLive: false }));
    };
    emit({ type: "agent_start" }, 1000);
    emit({ type: "tool_start", toolCallId: "task", toolName: "Task", args: { agent: "explorer", task: "work" } }, 1100);
    emit({ type: "tool_end", toolCallId: "task", result: { details: { delegationId: "d1", status: "running" } } }, 1200);
    const stale = f.state().messages.find(row => row.toolCallId === "task");
    assert.equal(projectedOutcome(), "running");
    emit({ type: "agent_end", messageIds: [] }, 1300);
    assert.equal(projectedOutcome(), "running", "parent completion does not settle background work");
    const terminal = { ...stale, content: outcome,
      toolResult: { details: { delegationId: "d1", status: outcome, completedAt: 1400 } } };
    emit({ type: "message_end", message: terminal }, 1400);
    assert.equal(projectedOutcome(), outcome);
    emit({ type: "message_end", message: { ...stale } }, 1500);
    assert.equal(projectedOutcome(), outcome, "replacement must not erase the only terminal evidence");
    assert.strictEqual(f.state().messages.find(row => row.toolCallId === "task"), terminal);
    assert.equal(f.state().runningSessions.s, false);

    // A new turn/resume is a new invocation and must still admit running work.
    f.emit({ type: "agent_start" }, 1600, { turnId: "next" });
    f.emit({ type: "tool_start", toolCallId: "resume", toolName: "Task",
      args: { resume: "d1", task: "continue" } }, 1700, { turnId: "next" });
    f.emit({ type: "tool_end", toolCallId: "resume",
      result: { details: { delegationId: "d2", status: "running" } } }, 1800, { turnId: "next" });
    emit({ type: "message_end", message: { ...stale } }, 1900);
    assert.equal(projectedOutcome(), outcome, "old snapshot stays terminal during a different turn too");
    const resumed = f.state().messages.find(row => row.toolCallId === "resume");
    assert.equal(subagentOutcome(resumed), "running");
    assert.equal(f.state().runningSessions.s, true);
  });
}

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
