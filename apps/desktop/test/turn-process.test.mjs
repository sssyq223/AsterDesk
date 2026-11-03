import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const {
  projectTurnProcess,
  hasInterruptedTurnProcess,
  processPartHasVisibleContent,
  isTransientThinkingVisible,
  visibleProcessSteps,
  turnProcessStepCount,
  resolveThinkingDisplayMode,
  shouldAutoOpenTurnProcess,
  shouldGroupTurnProcess,
  turnProcessTiming,
  turnElapsedSeconds,
  turnProcessStatus,
  firstTurnRequest,
  projectRuntimeTurnTimings,
} = await import("../src/lib/turn-process.ts");

const message = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  createdAt: "2026-09-17T00:00:00.000Z",
  ...extra,
});
const turn = (messages) =>
  buildTranscriptEntries(messages).entries.find(
    (entry) => entry.kind === "assistant-turn",
  );

test("one turn groups thinking, tools and progress while retaining only the trailing answer", () => {
  const entry = turn([
    message("user", "user", "Inspect"),
    message("intro", "assistant", "I will inspect", { thinking: "Plan" }),
    message("read", "tool", "result", { toolName: "Read" }),
    message("progress", "assistant", "I found the cause"),
    message("edit", "tool", "updated", { toolName: "Edit" }),
    message("final", "assistant", "Fixed"),
  ]);
  const projected = projectTurnProcess(entry);
  assert.deepEqual(
    projected.responses.map((part) => part.message.id),
    ["final"],
  );
  assert.equal(visibleProcessSteps(projected.process, "detailed", false), 4);
  assert.equal(visibleProcessSteps(projected.process, "compact", false), 4);
});

test("streamed text stays readable until later work establishes it as progress", () => {
  const text = message("text", "assistant", "Inspecting", { status: "streaming" });
  assert.equal(projectTurnProcess(turn([text])).responses[0].message, text);
  const projected = projectTurnProcess(
    turn([text, message("tool", "tool", "", { toolName: "Read" })]),
  );
  assert.equal(projected.responses.length, 0);
  assert.equal(projected.process[0].message, text);
});

test("plain answers need no empty process disclosure", () => {
  const projected = projectTurnProcess(turn([message("final", "assistant", "Answer")]));
  assert.equal(projected.process.length, 0);
  assert.equal(projected.responses.length, 1);
});

test("errors and aborted partial replies remain outside the process", () => {
  const error = message("error", "assistant", "", {
    status: "error",
    error: { code: "INTERNAL", message: "failed" },
  });
  const partial = message("partial", "assistant", "Partial answer", {
    status: "aborted",
  });
  const entries = buildTranscriptEntries([
    error,
    message("tool", "tool", "result"),
    partial,
  ]).entries;
  const errorEntry = entries.find((entry) => entry.kind === "assistant-error");
  assert.equal(errorEntry?.kind, "assistant-error");
  assert.equal(errorEntry?.message.id, "error");
  const projected = projectTurnProcess(
    entries.find((entry) => entry.kind === "assistant-turn"),
  );
  assert.deepEqual(
    projected.responses.map((part) => part.message.id),
    ["partial"],
  );
});

test("an aborted tool keeps the interrupted process distinguishable from an ordinary failure", () => {
  const entry = turn([
    message("user", "user", "Build the package"),
    message("progress", "assistant", "The build has started", {
      status: "complete",
    }),
    message("build", "tool", "bash aborted", {
      toolName: "Bash",
      toolStatus: "error",
      isError: true,
      toolResult: {
        details: { code: "TOOL_ABORTED", error: "bash aborted" },
        isError: true,
      },
      status: "complete",
    }),
  ]);

  assert.equal(hasInterruptedTurnProcess(entry.parts), true);
  assert.equal(turnProcessStatus(entry.parts, false), "aborted");
});

test("a transient provider error is hidden when the same turn later has a completed answer", () => {
  const entries = buildTranscriptEntries([
    message("u", "user", "request"),
    message("busy", "assistant", "", {
      status: "error",
      error: { code: "AGENT_BUSY", message: "busy" },
    }),
    message("answer", "assistant", "Completed answer", { status: "complete" }),
  ]).entries;
  assert.equal(entries.some((entry) => entry.kind === "assistant-error"), false);
  assert.equal(entries.filter((entry) => entry.kind === "assistant-turn").length, 1);
});

test("a failed manual retry keeps only the newest retriable error card", () => {
  const error = (id) => message(id, "assistant", "", {
    status: "error",
    error: {
      code: "PROVIDER_RATE_LIMITED",
      message: "Selected model is at capacity",
      retriable: true,
    },
  });
  const { entries } = buildTranscriptEntries([
    message("u", "user", "request"),
    error("first-error"),
    error("second-error"),
  ]);
  assert.deepEqual(
    entries.filter((entry) => entry.kind === "assistant-error").map((entry) => entry.message.id),
    ["second-error"],
  );
});

test("a completed answer settles a turn after a failed tool", () => {
  const entry = turn([
    message("user", "user", "Inspect"),
    message("tool", "tool", "failed", {
      toolStatus: "error",
      isError: true,
      status: "complete",
    }),
    message("final", "assistant", "Completed answer", { status: "complete" }),
  ]);
  assert.equal(turnProcessStatus(entry.parts, false), "settled");
});

test("compact thinking disappears after reasoning ends without removing stored data", () => {
  const thinking = message("think", "assistant", "", {
    thinking: "Private reasoning",
    status: "streaming",
  });
  const entry = turn([thinking]);
  assert.equal(visibleProcessSteps(entry.parts, "compact", true), 1);
  assert.equal(visibleProcessSteps(entry.parts, "compact", false), 0);
  const withAnswer = turn([{ ...thinking, content: "Answer" }]);
  assert.equal(
    visibleProcessSteps(projectTurnProcess(withAnswer).process, "compact", true),
    0,
  );
  assert.equal(thinking.thinking, "Private reasoning");
});

test("provider thinking stops being a step as soon as the answer starts", () => {
  const thinking = message("think", "assistant", "", {
    thinking: "Incorporating animation cleanup",
    status: "streaming",
  });
  const process = projectTurnProcess(turn([
    thinking,
    message("answer", "assistant", "The answer is streaming", {
      status: "streaming",
    }),
  ])).process;

  assert.equal(isTransientThinkingVisible(thinking, true, false), true);
  assert.equal(isTransientThinkingVisible(thinking, true, true), false);
  assert.equal(visibleProcessSteps(process, "compact", true, false), 1);
  assert.equal(visibleProcessSteps(process, "compact", true, true), 0);
});

test("the aggregate clock keeps a thinking step after streamed text starts", () => {
  const thinking = message("think", "assistant", "", {
    thinking: "Incorporating animation cleanup",
    status: "streaming",
  });
  const process = projectTurnProcess(turn([
    thinking,
    message("answer", "assistant", "The answer is streaming", {
      status: "streaming",
    }),
  ])).process;

  assert.equal(turnProcessStepCount(process, "compact", true, true), 1);
  assert.equal(turnProcessStepCount(process, "compact", false, true), 1);
});

test("an empty provider thinking frame cannot create a blank process step", () => {
  const emptyThinking = message("empty-thought", "assistant", "", {
    thinking: "",
    status: "complete",
  });
  const emptyPart = {
    kind: "activity",
    items: [{ kind: "thinking", message: emptyThinking }],
  };

  assert.equal(processPartHasVisibleContent(emptyPart), false);
  assert.equal(visibleProcessSteps([emptyPart], "detailed", false), 0);
});

test("missing and unknown display settings default to compact mode", () => {
  for (const value of [undefined, null, "hidden", false, "compact"]) {
    assert.equal(resolveThinkingDisplayMode(value), "compact");
  }
  assert.equal(resolveThinkingDisplayMode("detailed"), "detailed");
});

test("both modes show live work and collapse settled work including tool failures", () => {
  for (const mode of ["detailed", "compact"]) {
    assert.equal(shouldGroupTurnProcess(mode), true);
    for (const failure of [false, true]) {
      assert.equal(shouldAutoOpenTurnProcess(mode, true, failure), true);
      assert.equal(shouldAutoOpenTurnProcess(mode, false, failure), false);
    }
  }
});

test("history without terminal metadata does not invent a duration from throughput", () => {
  const entry = turn([
    message("u", "user", "request"),
    message("read", "tool", "", { toolCompletedAt: "2026-09-17T00:00:02.000Z" }),
    message("answer", "assistant", "Done", {
      createdAt: "2026-09-17T00:00:03.000Z", responseDurationMs: 1000,
    }),
  ]);
  assert.deepEqual(turnProcessTiming(entry.parts, entry), { startedAt: Date.parse(message().createdAt), endedAt: undefined });
  assert.equal(turnElapsedSeconds(entry, false, Date.now()), undefined);
  assert.deepEqual(turnProcessTiming([], { startedAt: NaN, endedAt: Infinity }), { startedAt: undefined, endedAt: undefined });
  assert.equal(turnElapsedSeconds({ startedAt: 1000, endedAt: 999 }, false, 9000), undefined);
});

test("user boundaries retain independent processes and delegation details stay attached", () => {
  const entries = buildTranscriptEntries([
    message("u1", "user", "one"),
    message("task", "tool", "started", { toolName: "Task", toolCallId: "call" }),
    message("nested", "assistant", "Delegate answer", { parentToolCallId: "call" }),
    message("a1", "assistant", "one done"),
    message("u2", "user", "two"),
    message("a2", "assistant", "two done"),
  ]).entries.filter((entry) => entry.kind === "assistant-turn");
  assert.equal(entries.length, 2);
  const first = projectTurnProcess(entries[0]);
  assert.equal(first.process[0].items[0].delegate.items[0].message.id, "nested");
  assert.equal(projectTurnProcess(entries[1]).process.length, 0);
});

test("settings writes validate the mode without changing other preferences", async () => {
  const { validateSettingsWrite } = await import("../src/lib/api.ts");
  const settings = {
    defaultMode: "agent",
    theme: "dark",
    enterToSend: true,
    onboardingDismissed: false,
  };
  assert.equal(validateSettingsWrite(settings), settings);
  for (const thinkingDisplayMode of ["detailed", "compact"]) {
    const next = { ...settings, thinkingDisplayMode };
    assert.equal(validateSettingsWrite(next), next);
  }
  assert.throws(
    () => validateSettingsWrite({ ...settings, thinkingDisplayMode: "unknown" }),
    /thinkingDisplayMode is invalid/,
  );
});

test("fake clock spans pre-token wait, stream fragments, tool batches and steering", (t) => {
  const start = Date.parse("2026-09-17T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const rows = [message("u", "user", "Inspect")];
  let timings = projectRuntimeTurnTimings(new Map(), firstTurnRequest(rows), "runtime-1");
  t.mock.timers.tick(84000);
  assert.equal(turnElapsedSeconds(timings.get("u"), true, Date.now()), 84);
  rows.push(message("empty", "assistant", "", { status: "streaming", createdAt: new Date().toISOString() }));
  const initial = turn(rows);
  assert.equal(initial.startedAt, start);
  rows.push(message("steer", "user", "also test", { steering: true, createdAt: new Date().toISOString() }));
  rows.push(message("tool", "tool", "read", { toolName: "Read" }));
  rows.push(message("middle", "assistant", "Found it", { responseDurationMs: 2000 }));
  rows.push(message("tool2", "tool", "edit", { toolName: "Edit" }));
  rows.push(message("final", "assistant", "Fixed", { status: "complete", responseDurationMs: 3000 }));
  const entry = turn(rows);
  assert.equal(entry.requestId, "u");
  assert.equal(entry.startedAt, initial.startedAt);
  assert.equal(buildTranscriptEntries(rows).entries.filter((entry) => entry.kind === "assistant-turn").length, 1);
  assert.ok(projectTurnProcess(entry).process.some((part) => part.message?.id === "steer"));
  assert.deepEqual(projectTurnProcess(entry).responses.map((part) => part.message.id), ["final"]);
  assert.equal(firstTurnRequest(rows).id, "u");
  assert.equal(projectRuntimeTurnTimings(timings, firstTurnRequest(rows), "runtime-1"), timings);
  t.mock.timers.tick(44000);
  timings = projectRuntimeTurnTimings(timings, rows[0], undefined,
    { turnId: "runtime-1", finishedAt: Date.now(), status: "completed" });
  assert.equal(turnElapsedSeconds(timings.get("u"), false, Date.now()), 128);
  t.mock.timers.tick(60000);
  assert.equal(turnElapsedSeconds(timings.get("u"), false, Date.now()), 128);
});


test("turn elapsed time rounds positive fractions up instead of showing zero", () => {
  assert.equal(turnElapsedSeconds({ startedAt: 1_000, endedAt: 1_001 }, false, 9_000), 1);
  assert.equal(turnElapsedSeconds({ startedAt: 1_000, endedAt: 1_999 }, false, 9_000), 1);
  assert.equal(turnElapsedSeconds({ startedAt: 1_000, endedAt: 2_001 }, false, 9_000), 2);
});

test("a compaction checkpoint is visible without becoming a process step", () => {
  const checkpoint = {
    kind: "compaction",
    mark: { id: "cp", throughMessageId: "tool", generation: 1 },
  };
  assert.equal(processPartHasVisibleContent(checkpoint), true);
  assert.equal(visibleProcessSteps([checkpoint], "compact", true), 0);
});

test("runtime ID retains the clock across request hydration and rejects unrelated results", () => {
  const u = message("optimistic", "user", "request");
  const first = projectRuntimeTurnTimings(new Map(), u, "r1");
  const persisted = { ...u, id: "persisted", createdAt: "2026-09-17T00:00:03.000Z" };
  const second = projectRuntimeTurnTimings(first, persisted, "r1", undefined, undefined, [persisted], u.id);
  assert.equal(second.get("persisted"), first.get("optimistic"));
  const unrelated = { turnId: "old", finishedAt: Date.parse(persisted.createdAt), status: "completed" };
  assert.equal(projectRuntimeTurnTimings(second, persisted, undefined, unrelated), second);
  const provisional = projectRuntimeTurnTimings(new Map(), persisted, undefined, unrelated);
  assert.equal(provisional.size, 1);
  assert.equal(provisional.get("persisted").startedAt, Date.parse(persisted.createdAt));
  const connected = projectRuntimeTurnTimings(provisional, persisted, "r2");
  assert.equal(connected.get("persisted").startedAt, provisional.get("persisted").startedAt);
  assert.equal(connected.get("persisted").turnId, "r2");
});

test("runtime start timestamp wins over a late persisted user row", () => {
  const sent = message("u", "user", "request", {
    createdAt: "2026-09-17T00:00:04.000Z",
  });
  const timings = projectRuntimeTurnTimings(
    new Map(),
    sent,
    "turn-1",
    undefined,
    Date.parse("2026-09-17T00:00:00.000Z"),
  );
  assert.equal(
    timings.get("u").startedAt,
    Date.parse("2026-09-17T00:00:00.000Z"),
  );
});

test("a new prompt does not inherit the previous settled runtime clock", () => {
  const oldRequest = message("old-request", "user", "old", {
    createdAt: "2026-09-17T00:00:00.000Z",
  });
  const nextRequest = message("next-request", "user", "next", {
    createdAt: "2026-09-17T00:02:00.000Z",
  });
  const old = projectRuntimeTurnTimings(new Map(), oldRequest, "old-turn");
  const duringSend = projectRuntimeTurnTimings(old, nextRequest, "old-turn", {
    turnId: "old-turn",
    finishedAt: Date.parse("2026-09-17T00:01:00.000Z"),
    status: "completed",
  });
  assert.equal(duringSend.get("next-request").startedAt, Date.parse(nextRequest.createdAt));
  assert.equal(duringSend.get("next-request").turnId, "pending:next-request");
  const connected = projectRuntimeTurnTimings(duringSend, nextRequest, "next-turn");
  assert.equal(connected.get("next-request").startedAt, Date.parse(nextRequest.createdAt));
  assert.equal(connected.get("next-request").turnId, "next-turn");
});

test("steering is not included in copied assistant content or throughput statistics", async () => {
  const { assistantTurnContent, assistantTurnResponseDuration } = await import("../src/lib/assistant-turns.ts");
  const entry = turn([message("u", "user", "request"),
    message("a", "assistant", "progress", { responseDurationMs: 2000 }),
    message("s", "user", "steer", { steering: true }),
    message("b", "assistant", "answer", { responseDurationMs: 3000 })]);
  assert.equal(assistantTurnContent(entry), "progress\n\nanswer");
  assert.equal(assistantTurnResponseDuration(entry), 5000);
});

test("a later provider error does not overwrite a completed tool process", () => {
  const completedTool = [{
    kind: "activity",
    items: [{
      kind: "tool",
      message: message("read", "tool", "result", {
        toolName: "Read",
        toolStatus: "success",
      }),
    }],
  }];
  assert.equal(
    turnProcessStatus(completedTool, false, {
      turnId: "runtime-1",
      status: "failed",
    }),
    "settled",
  );
  assert.equal(
    turnProcessStatus([], false, { turnId: "runtime-2", status: "failed" }),
    "failed",
  );
});

test("failed and aborted turns are never labelled successful, including empty replies", () => {
  for (const status of ["error", "aborted", "streaming"]) {
    const parts = [{ kind: "message", message: message("a", "assistant", "", { status }) }];
    assert.equal(turnProcessStatus(parts, false), { error: "failed", aborted: "aborted", streaming: "stopped" }[status]);
  }
  assert.equal(turnProcessStatus([], false, { turnId: "r", status: "failed" }), "failed");
});
