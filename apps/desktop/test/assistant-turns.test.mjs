import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  assistantTurnContent,
  assistantTurnResponseOutputTokens,
  assistantTurnResponseOutputIsEstimated,
  assistantTurnUsage,
  buildTranscriptEntries,
  reuseTranscriptEntries,
  subagentRunsEqual,
} = await import("../src/lib/assistant-turns.ts");
const { contextCompactionMark, compactionProgressMark } = await import("../../../packages/shared/src/index.ts");

function message(id, role, content, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: `2026-07-28T00:00:0${id.length}.000Z`,
    ...extra,
  };
}

test("groups assistant fragments and tools into one conversational turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fix the issue"),
    message("intro", "assistant", "I will inspect the code."),
    message("read", "tool", "result", {
      toolName: "Read",
      toolCallId: "read",
    }),
    message("followup", "assistant", "The problem is in the renderer."),
    message("edit", "tool", "done", {
      toolName: "Edit",
      toolCallId: "edit",
    }),
    message("final", "assistant", "Fixed and verified."),
  ]);

  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, "message");
  assert.equal(entries[1].kind, "assistant-turn");
  assert.deepEqual(
    entries[1].parts.map((part) => part.kind),
    ["message", "activity", "message", "activity", "message"],
  );
  assert.equal(entries[1].anchorId, "intro");
  assert.equal(
    assistantTurnContent(entries[1]),
    "I will inspect the code.\n\nThe problem is in the renderer.\n\nFixed and verified.",
  );
});

test("assistant turn output prefers exact usage and falls back to stopped estimates", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Stop"),
    message("first", "assistant", "Partial", { responseOutputTokens: 7 }),
    message("second", "assistant", "Done", {
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      responseOutputTokens: 99,
    }),
  ]);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.equal(assistantTurnResponseOutputTokens(turn), 10);
  assert.equal(assistantTurnResponseOutputIsEstimated(turn), true);
});

test("keeps a recovered tool error inside one successful assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect the handlers"),
    message("read", "tool", "directory", {
      toolName: "Read",
      toolCallId: "read",
      toolStatus: "error",
      isError: true,
    }),
    message("recovery", "assistant", "I will list the directory instead."),
    message("glob", "tool", "router.go", {
      toolName: "Glob",
      toolCallId: "glob",
      toolStatus: "success",
    }),
    message("final", "assistant", "The handler is registered in router.go."),
  ]);

  assert.equal(entries.length, 2);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(
    turn.parts.map((part) => part.kind),
    ["activity", "message", "activity", "message"],
  );
  assert.equal(turn.parts[0].items[0].message.toolStatus, "error");
  assert.equal(turn.parts[0].items[0].message.isError, true);
  assert.equal(turn.parts[2].items[0].message.toolStatus, "success");
  assert.match(assistantTurnContent(turn), /registered in router\.go/);
});

test("starts a new assistant turn only after the next user message", () => {
  const { entries } = buildTranscriptEntries([
    message("user-1", "user", "First"),
    message("assistant-1", "assistant", "First response"),
    message("user-2", "user", "Second"),
    message("assistant-2", "assistant", "Second response"),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
});

test("keeps late stream frames anchored to the original turn and clears its transient error", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect the project"),
    message("working", "assistant", "I am checking the files."),
    message("context-error", "assistant", "", {
      status: "error",
      error: { code: "CONTEXT_TOO_LARGE", message: "context is too large" },
    }),
    message("late", "assistant", "A late stream update arrived."),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn"],
  );
  assert.equal(entries[1].kind, "assistant-turn");
  assert.match(assistantTurnContent(entries[1]), /A late stream update arrived\./);
});

test("keeps thinking and tool-only activity in the assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect"),
    message("thinking", "assistant", "", { thinking: "Planning" }),
    message("tool", "tool", "result", {
      toolName: "Read",
      toolCallId: "tool",
    }),
    message("answer", "assistant", "Done"),
  ]);

  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.equal(turn.parts[0].kind, "activity");
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.kind),
    ["thinking", "tool"],
  );
  assert.equal(turn.parts[0].endedAt, "2026-07-28T00:00:06.000Z");
});

test("aggregates provider usage across response fragments", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 2,
    totalTokens: 14,
  };
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Count"),
    message("first", "assistant", "One", { usage }),
    message("tool", "tool", "result", { toolCallId: "tool" }),
    message("second", "assistant", "Two", { usage }),
  ]);
  const turn = entries[1];

  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(assistantTurnUsage(turn), {
    inputTokens: 20,
    outputTokens: 8,
    cacheReadTokens: 4,
    totalTokens: 28,
  });
});

test("nests delegate rows under the Task call that spawned them", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
    }),
    message("delegate-think", "assistant", "", {
      thinking: "Looking for the reducer",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-read", "tool", "file", {
      toolName: "Read",
      toolCallId: "read-1",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-report", "assistant", "Two dead branches.", {
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("final", "assistant", "Removed both."),
  ]);

  // The delegate's rows are not transcript rows: the minimap and the turn
  // stream only ever see the parent's `Task` call.
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task", "final"],
  );
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 1);
  assert.equal(activity.items[0].message.id, "task");
  assert.equal(activity.items[0].delegate.agentName, "code-reviewer");
  assert.deepEqual(
    activity.items[0].delegate.items.map((item) => item.kind),
    ["thinking", "tool", "answer"],
  );
});

test("parallel delegate nodes keep parent Task order when child rows interleave", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fan out"),
    message("task-a", "tool", "first report", {
      toolName: "Task",
      toolCallId: "task-a",
    }),
    message("task-b", "tool", "second report", {
      toolName: "Task",
      toolCallId: "task-b",
    }),
    message("b-read", "tool", "b", {
      toolName: "Read",
      parentToolCallId: "task-b",
      agentName: "scout-b",
    }),
    message("a-read", "tool", "a", {
      toolName: "Read",
      parentToolCallId: "task-a",
      agentName: "scout-a",
    }),
    message("final", "assistant", "Both finished."),
  ]);

  const activity = entries[1].parts[0];
  assert.equal(activity.kind, "activity");
  assert.deepEqual(
    activity.items.map((item) => item.message.id),
    ["task-a", "task-b"],
  );
  assert.deepEqual(
    activity.items.map((item) => item.delegate.agentName),
    ["scout-a", "scout-b"],
  );
});

test("a delegate turn with both reasoning and text keeps both rows", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Delegate"),
    message("task", "tool", "report", { toolName: "Task", toolCallId: "t" }),
    message("both", "assistant", "Here is the report.", {
      thinking: "Summarizing",
      parentToolCallId: "t",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.equal(delegate.agentName, undefined);
  assert.deepEqual(
    delegate.items.map((item) => item.kind),
    ["thinking", "answer"],
  );
});

test("a resumed delegation continues in the latest Task card (ADR 0279)", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-1", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
      toolArgs: { agent: "explorer", task: "Explore the parser." },
      toolResult: { details: { delegationId: "del-1" } },
    }),
    message("delegate-1", "assistant", "Found the parser.", {
      parentToolCallId: "task-1",
      agentName: "explorer",
    }),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "Now cover the lexer.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "Covered the lexer.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
    message("final", "assistant", "Both halves are covered."),
  ]);

  // Each `Task` call still owns its own row in the parent's turn stream…
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task-1", "task-2", "final"],
  );
  const turn = entries[1];
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 2);
  // …but the chain's rows all live on the latest card, in production order, so
  // a resumed run reads as one continuing conversation instead of a card that
  // starts from nothing.
  assert.equal(activity.items[0].delegate, undefined);
  assert.equal(activity.items[1].delegate.agentName, "explorer");
  assert.deepEqual(
    activity.items[1].delegate.items.map((item) => item.message.id),
    ["delegate-1", "delegate-2"],
  );
});

test("a resume link whose parent Task row is gone leaves the card intact", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "More.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "More.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.deepEqual(
    delegate.items.map((item) => item.message.id),
    ["delegate-2"],
  );
});

function mark(id, throughMessageId, overrides = {}) {
  const { generation = 1, summarized = true, ...recordOverrides } = overrides;
  return contextCompactionMark({
    id,
    throughMessageId,
    summary: "Checkpoint summary",
    tokensBefore: 1200,
    createdAt: "2026-07-28T00:00:00.000Z",
    details: { generation, ...(summarized ? {} : { strategy: "fresh_window" }) },
    ...recordOverrides,
  });
}

test("completed terminal checkpoints move to the next assistant turn after the next user", () => {
  const checkpoint = mark("cp-1", "assistant-1");
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("assistant-1", "assistant", "First response"),
      message("user-2", "user", "Second"),
      message("assistant-2", "assistant", "Second response"),
    ],
    [checkpoint],
  );

  assert.deepEqual(entries.map((entry) => entry.kind), [
    "message", "assistant-turn", "message", "assistant-turn",
  ]);
  assert.equal(entries[1].parts.at(-1).message.id, "assistant-1");
  assert.equal(entries[2].message.id, "user-2");
  assert.equal(entries[3].parts[0].kind, "compaction");
  assert.equal(entries[3].parts[0].mark, checkpoint);
  assert.equal(entries.flatMap(entry => entry.kind === "assistant-turn"
    ? entry.parts.filter(part => part.kind === "compaction").map(part => part.mark.id)
    : []).length, 1);
});

test("completed checkpoints anchored to a user message lead the following assistant process", () => {
  const checkpoint = mark("user-cp", "user");
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Work"),
    message("answer", "assistant", "Answer"),
  ], [checkpoint]);

  assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn"]);
  assert.equal(entries[1].parts[0].kind, "compaction");
  assert.equal(entries[1].parts[0].mark, checkpoint);
  assert.equal(entries.filter(entry => entry.kind === "compaction").length, 0);
});

for (const phase of ["running", "failed", "interrupted"]) {
  test(phase + " checkpoint anchored to the prompt leads the turn it opened", () => {
    const checkpoint = compactionProgressMark({
      version: 1, id: "live-cp", throughMessageId: "user", phase, attempt: 1,
    });
    const { entries } = buildTranscriptEntries([
      message("user", "user", "Work"),
      message("answer", "assistant", "Working"),
    ], [checkpoint]);

    // The prompt is its own entry, so an anchored row used to land between it
    // and the turn: above the duration header while the compaction ran, then
    // inside the turn once it completed.
    assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn"]);
    assert.equal(entries[1].parts[0].kind, "compaction");
    assert.equal(entries[1].parts[0].mark, checkpoint);
  });
}

test("a live checkpoint keeps the slot it holds once it completes", () => {
  const messages = [
    message("user", "user", "Work"),
    message("answer", "assistant", "Working"),
  ];
  const live = buildTranscriptEntries(messages, [compactionProgressMark({
    version: 1, id: "cp", throughMessageId: "user", phase: "running", attempt: 1,
  })]).entries;
  const completed = buildTranscriptEntries(messages, [mark("cp", "user")]).entries;

  assert.deepEqual(
    live.map(entry => entry.kind),
    completed.map(entry => entry.kind),
  );
  assert.deepEqual(
    live[1].parts.map(part => part.kind),
    completed[1].parts.map(part => part.kind),
  );
});

test("a completed checkpoint after a middle tool stays inside its assistant turn", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user", "user", "Work"),
      message("before", "assistant", "Reading"),
      message("tool", "tool", "result", { toolName: "Read", toolCallId: "t" }),
      message("after", "assistant", "Done"),
    ],
    [mark("cp-1", "tool")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn"],
  );
  assert.deepEqual(
    entries[1].parts.map((part) => part.kind),
    ["message", "activity", "compaction", "message"],
  );
  assert.equal(entries[1].requestId, "user");
  assert.equal(entries[1].parts[1].items.at(-1).message.id, "tool");
  assert.equal(entries[1].parts[2].mark.id, "cp-1");
});

test("a completed checkpoint before the last item of the final activity stays inside the turn", () => {
  const checkpoint = mark("cp", "first-tool");
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Work"),
    message("first-tool", "tool", "one", { toolName: "Read", toolCallId: "one" }),
    message("last-tool", "tool", "two", { toolName: "Read", toolCallId: "two" }),
  ], [checkpoint]);
  assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn"]);
  const parts = entries[1].parts;
  assert.deepEqual(parts.map(part => part.kind), ["activity", "compaction", "activity"]);
  assert.equal(parts[0].items.at(-1).message.id, "first-tool");
  assert.equal(parts[1].mark, checkpoint);
  assert.equal(parts[2].items[0].message.id, "last-tool");
});

for (const phase of ["running", "failed", "interrupted"]) {
  for (const role of ["assistant", "tool"]) {
    test(phase + " compaction at a terminal " + role + " anchor stays inside the turn", () => {
      const checkpoint = compactionProgressMark({
        version: 1, id: "live-cp", throughMessageId: "tail", phase, attempt: 1,
      });
      const { entries } = buildTranscriptEntries([
        message("user", "user", "Work"),
        message("tail", role, "Done", role === "tool" ? { toolName: "Read", toolCallId: "tail" } : {}),
      ], [checkpoint]);
      assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn"]);
      assert.equal(entries[1].parts.at(-1).kind, "compaction");
      assert.equal(entries[1].parts.at(-1).mark, checkpoint);
    });
  }
}

test("two completed checkpoints follow message order without duplication across entry and part slots", () => {
  const middle = mark("middle-cp", "first-tool");
  const terminal = mark("terminal-cp", "final");
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Work"),
    message("first-tool", "tool", "one", { toolName: "Read", toolCallId: "one" }),
    message("second-tool", "tool", "two", { toolName: "Read", toolCallId: "two" }),
    message("final", "assistant", "Done"),
    message("next-user", "user", "Next"),
  ], [terminal, middle]);
  assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn", "compaction", "message"]);
  const parts = entries[1].parts;
  assert.deepEqual(parts.map(part => part.kind), ["activity", "compaction", "activity", "message"]);
  assert.equal(parts[0].items.at(-1).message.id, "first-tool");
  assert.equal(parts[1].mark, middle);
  assert.equal(parts[2].items[0].message.id, "second-tool");
  const ids = entries.flatMap(entry => entry.kind === "compaction" ? [entry.mark.id]
    : entry.kind === "assistant-turn" ? entry.parts.filter(part => part.kind === "compaction").map(part => part.mark.id) : []);
  assert.deepEqual(ids, ["middle-cp", "terminal-cp"]);
  assert.equal(new Set(ids).size, 2);
});

test("completed terminal and user checkpoints share the next turn in checkpoint order", () => {
  const terminal = mark("terminal-cp", "previous-answer");
  const user = mark("user-cp", "next-user", { generation: 2 });
  const { entries } = buildTranscriptEntries([
    message("previous-user", "user", "First"),
    message("previous-answer", "assistant", "First response"),
    message("next-user", "user", "Second"),
    message("next-answer", "assistant", "Second response"),
  ], [user, terminal]);
  assert.deepEqual(entries.map(entry => entry.kind), [
    "message", "assistant-turn", "message", "assistant-turn",
  ]);
  const rows = entries[3].parts.filter(part => part.kind === "compaction");
  assert.deepEqual(rows.map(part => part.mark.id), ["terminal-cp", "user-cp"]);
  assert.equal(entries.flatMap(entry => entry.kind === "assistant-turn"
    ? entry.parts.filter(part => part.kind === "compaction").map(part => part.mark.id)
    : []).length, 2);
});

test("a completed user checkpoint stays standalone when no assistant turn follows", () => {
  const checkpoint = mark("pending-answer-cp", "user");
  const { entries } = buildTranscriptEntries([
    message("prior-user", "user", "First"),
    message("prior-answer", "assistant", "First response"),
    message("user", "user", "Still preparing"),
  ], [checkpoint]);
  assert.deepEqual(entries.map(entry => entry.kind), [
    "message", "assistant-turn", "message", "compaction",
  ]);
  assert.equal(entries[3].mark, checkpoint);
});


test("completed checkpoints sharing a terminal boundary retain checkpoint order exactly once", () => {
  const checkpoints = [mark("cp-1", "final"), mark("cp-2", "final", { generation: 2 })];
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Work"),
    message("final", "assistant", "Done"),
    message("next-user", "user", "Next"),
  ], checkpoints);
  assert.deepEqual(entries.map(entry => entry.kind), ["message", "assistant-turn", "compaction", "compaction", "message"]);
  assert.deepEqual(entries.filter(entry => entry.kind === "compaction").map(entry => entry.mark.id), ["cp-1", "cp-2"]);
  assert.ok(entries[1].parts.every(part => part.kind !== "compaction"));
});

test("a checkpoint whose covered message is outside the loaded page never enters the body", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("user-2", "user", "Second"),
    ],
    [
      mark("cp-1", "user-1"),
      mark("cp-2", "user-2", { generation: 2, summarized: false }),
      mark("cp-3", "gone"),
    ],
  );

  // cp-3 anchors a message this page never returns, so its checkpoint ended
  // before the page starts and no row on this page can place it. It stays out
  // of the body instead of being stacked above the first message: the session
  // level "this conversation was compacted" fact is reported outside the
  // scroll area, not as a paged transcript row.
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "message", "compaction"],
  );
  assert.deepEqual(
    entries.flatMap((entry) => entry.kind === "compaction" ? [entry.mark.id] : []),
    ["cp-1", "cp-2"],
  );
  assert.notEqual(entries[0].kind, "compaction");
  assert.equal(entries[0].message.id, "user-1");
});

test("compaction rows use the retained-message anchor when the covered prefix is not loaded", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("kept-user", "user", "Retained message"),
      message("kept-answer", "assistant", "Retained answer"),
    ],
    [mark("cp-1", "trimmed-answer", { firstKeptMessageId: "kept-user" })],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["compaction", "message", "assistant-turn"],
  );
});

test("a checkpoint anchored to a folded-away frame keeps its position", () => {
  // An asynchronous install can anchor to a frame the transcript does not
  // render: no content, no reasoning, nothing to show. Its position must still
  // come from the message order instead of the top of the transcript.
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("hidden", "assistant", "", { status: "complete" }),
      message("user-2", "user", "Second"),
    ],
    [mark("cp-1", "hidden")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "message"],
  );
});

test("a checkpoint anchored to a delegate row stays before the later answer", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "Work"),
      message("task-1", "tool", "report", {
        toolName: "Task",
        toolCallId: "task-1",
      }),
      message("delegate-1", "assistant", "Report", {
        parentToolCallId: "task-1",
        agentName: "explorer",
      }),
      message("answer-1", "assistant", "Done"),
    ],
    [mark("cp-1", "delegate-1")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn"],
  );
  assert.deepEqual(entries[1].parts.map(part => part.kind), ["activity", "compaction", "message"]);
  assert.equal(entries[1].parts[2].message.id, "answer-1");
});

test("delegate runs compare by rows so memoized groups still update", () => {
  const rowA = message("a", "tool", "one", { toolCallId: "a" });
  const rowB = message("b", "tool", "two", { toolCallId: "b" });
  const run = (items, agentName) => ({
    ...(agentName ? { agentName } : {}),
    items,
  });

  assert.equal(subagentRunsEqual(undefined, undefined), true);
  assert.equal(subagentRunsEqual(run([]), undefined), false);
  // Rebuilt on every render, so identity never matches: the rows must.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "reviewer"),
    ),
    true,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }]),
      run([{ kind: "tool", message: rowB }]),
    ),
    false,
  );
  // A streamed row grew: same length, same message, different kind.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "thinking", message: rowA }]),
      run([{ kind: "answer", message: rowA }]),
    ),
    false,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "planner"),
    ),
    false,
  );
});

test("parent tools after a Task fan-out stay out of the delegation card (D319)", () => {
  // A spawning Task has a running status; a settled Task carries the handle
  // proving it spawned a delegate. Display text alone proves neither.
  for (const toolStatus of ["running", "success"]) {
    const { entries } = buildTranscriptEntries([
      message("user", "user", "Investigate"),
      message("think-before", "assistant", "", { thinking: "I will delegate." }),
      message("task-a", "tool", toolStatus === "running" ? "running" : "done", {
        toolName: "Task",
        toolCallId: "task-a",
        toolStatus,
        ...(toolStatus === "success" ? {
          toolResult: { details: { delegationId: "delegation-task-a", status: "completed" } },
        } : {}),
      }),
      message("task-b", "tool", toolStatus === "running" ? "running" : "done", {
        toolName: "Task",
        toolCallId: "task-b",
        toolStatus,
        ...(toolStatus === "success" ? {
          toolResult: { details: { delegationId: "delegation-task-b", status: "completed" } },
        } : {}),
      }),
      message("think-after", "assistant", "", {
        thinking: "I will keep working in parallel.",
      }),
      message("read", "tool", "file", {
        toolName: "Read",
        toolCallId: "read",
      }),
      message("wait", "tool", "done", {
        toolName: "TaskWait",
        toolCallId: "wait",
      }),
    ]);

    const turn = entries[1];
    assert.equal(turn.kind, "assistant-turn");
    assert.deepEqual(
      turn.parts.map((part) => [
        part.kind,
        part.items.map((item) => item.message.id),
      ]),
      [
        ["activity", ["think-before"]],
        ["activity", ["task-a", "task-b"]],
        ["activity", ["think-after", "read", "wait"]],
      ],
      toolStatus,
    );
  }
});

test("reuses unchanged activity parts when only the tail thinking token changes", () => {
  const history = [
    message("user", "user", "Work through the files"),
  ];
  for (let index = 0; index < 40; index += 1) {
    history.push(
      message(`read-${index}`, "tool", "ok", {
        toolName: "Read",
        toolCallId: `read-${index}`,
      }),
    );
  }
  history.push(message("mid", "assistant", "Continuing."));
  const thinking = message("think-live", "assistant", "", {
    thinking: "Looking at step 1",
    status: "streaming",
  });
  const first = buildTranscriptEntries([...history, thinking]);
  const nextThinking = {
    ...thinking,
    thinking: "Looking at step 1 and 2",
  };
  const rebuilt = buildTranscriptEntries([...history, nextThinking]);
  const shared = reuseTranscriptEntries(first.entries, rebuilt.entries);
  const firstTurn = first.entries[1];
  const sharedTurn = shared[1];
  assert.equal(firstTurn.kind, "assistant-turn");
  assert.equal(sharedTurn.kind, "assistant-turn");
  const firstTools = firstTurn.parts[0];
  const sharedTools = sharedTurn.parts[0];
  assert.equal(firstTools.kind, "activity");
  assert.equal(sharedTools.kind, "activity");
  assert.equal(sharedTools, firstTools);
  assert.equal(sharedTools.items[0], firstTools.items[0]);
  assert.equal(sharedTools.items[39], firstTools.items[39]);
  const firstMid = firstTurn.parts[1];
  const sharedMid = sharedTurn.parts[1];
  assert.equal(firstMid.kind, "message");
  assert.equal(sharedMid, firstMid);
  const firstThink = firstTurn.parts[2];
  const sharedThink = sharedTurn.parts[2];
  assert.equal(firstThink.kind, "activity");
  assert.equal(sharedThink.kind, "activity");
  assert.notEqual(sharedThink, firstThink);
  assert.equal(sharedThink.items[0].message, nextThinking);
});


test("paging ten conversations renders only the checkpoints its page anchors", () => {
  const messages = Array.from({ length: 40 }, (_, i) => [
    message(`page-user-${i}`, "user", `Question ${i}`),
    message(`page-answer-${i}`, "assistant", `Answer ${i}`),
  ]).flat();
  const marks = Array.from({ length: 40 }, (_, i) => mark(`page-cp-${i}`, `page-answer-${i}`));
  const ids = entries => entries.flatMap(entry => entry.kind === "compaction" ? [entry.mark.id]
    : entry.kind === "assistant-turn" ? entry.parts.filter(p => p.kind === "compaction").map(p => p.mark.id) : []);
  assert.deepEqual(buildTranscriptEntries([], marks).entries, [], "empty loading window must not render a column of marks");
  for (const first of [30, 20, 10, 0]) {
    const { entries } = buildTranscriptEntries(messages.slice(first * 2), marks);
    // A page renders exactly the checkpoints anchored inside it, in checkpoint
    // order and once each. The older compactions stay with the older pages, so
    // nothing is stacked above the first message and nothing is duplicated.
    const expected = marks.slice(first).map(m => m.id);
    assert.deepEqual(ids(entries), expected, `page starting at conversation ${first}`);
    assert.equal(new Set(ids(entries)).size, expected.length);
    assert.equal(entries[0].kind, "message");
    assert.equal(entries[0].message.id, `page-user-${first}`);
    // Only the newest checkpoint has no following turn to attach to, so it is
    // the one row that renders as a standalone entry at the tail.
    assert.deepEqual(
      entries.filter(entry => entry.kind === "compaction").map(entry => entry.mark.id),
      [`page-cp-${39}`],
    );
  }
});

test("a heavily compacted session pages in without a column of earlier compaction rows", () => {
  // Shape of the reported conversation: twenty-four compactions across the
  // session, and a loaded page that starts long after all of them.
  const marks = Array.from({ length: 24 }, (_, i) =>
    mark(`old-cp-${i}`, `old-answer-${i}`, { generation: i + 1 }));
  const page = Array.from({ length: 10 }, (_, i) => [
    message(`new-user-${i}`, "user", `Later question ${i}`),
    message(`new-answer-${i}`, "assistant", `Later answer ${i}`),
  ]).flat();

  const { entries } = buildTranscriptEntries(page, marks);
  const compactionIds = entries.flatMap(entry => entry.kind === "compaction" ? [entry.mark.id]
    : entry.kind === "assistant-turn"
      ? entry.parts.filter(part => part.kind === "compaction").map(part => part.mark.id)
      : []);

  assert.notEqual(entries[0].kind, "compaction");
  assert.equal(entries[0].message.id, "new-user-0");
  assert.deepEqual(compactionIds, []);
  assert.deepEqual(entries.map(entry => entry.kind).slice(0, 2), ["message", "assistant-turn"]);
});

for (const suffix of [[], [message("after", "assistant", "Continued output")], [
  message("after", "assistant", "Continued output"),
  message("next-tool", "tool", "more", { toolName: "Bash", toolCallId: "next" }),
  message("final", "assistant", "Finished"),
]]) {
  test(`hidden command-time compaction stays before ${suffix.length} later rows`, () => {
    const checkpoint = mark("command-cp", "hidden-command-frame");
    const { entries } = buildTranscriptEntries([
      message("user", "user", "Run commands"),
      message("command", "tool", "result", { toolName: "Bash", toolCallId: "cmd" }),
      message("hidden-command-frame", "assistant", "", { status: "complete" }),
      ...suffix,
    ], [checkpoint]);
    const parts = entries[1].parts;
    assert.equal(parts[0].kind, "activity");
    assert.equal(checkpoint.throughMessageId, "hidden-command-frame");
    if (suffix.length) {
      assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn"]);
      assert.equal(parts[1].kind, "compaction");
      assert.equal(parts[1].mark, checkpoint);
      assert.equal(parts[2].message.id, "after");
    } else {
      assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn", "compaction"]);
      assert.equal(parts.length, 1);
      assert.equal(entries[2].mark, checkpoint);
    }
  });
}

test("hidden compaction splits a command group without dropping tools or timing", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Run"),
    message("first", "tool", "one", { toolName: "Bash", toolCallId: "one" }),
    message("hidden", "assistant", "", { status: "complete" }),
    message("second", "tool", "two", { toolName: "Bash", toolCallId: "two" }),
    message("answer", "assistant", "Done"),
  ], [mark("cp", "hidden")]);
  const parts = entries[1].parts;
  assert.deepEqual(parts.map(p => p.kind), ["activity", "compaction", "activity", "message"]);
  assert.deepEqual(parts[0].items.map(i => i.message.id), ["first"]);
  assert.deepEqual(parts[2].items.map(i => i.message.id), ["second"]);
  assert.equal(parts[0].endedAt, undefined);
  assert.ok(parts[2].endedAt);
});

test("a loaded hidden covered anchor wins over the retained-tail fallback", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Run"),
    message("before", "assistant", "Before compaction"),
    message("hidden", "assistant", "", { status: "complete" }),
    message("after", "assistant", "After compaction"),
  ], [mark("cp", "hidden", { firstKeptMessageId: "after" })]);
  assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn"]);
  assert.deepEqual(entries[1].parts.map(p => p.kind), ["message", "compaction", "message"]);
});

test("consecutive hidden checkpoints sharing a rendered boundary retain their order", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Run"),
    message("command", "tool", "result", { toolName: "Bash", toolCallId: "cmd" }),
    message("hidden-1", "assistant", "", { status: "complete" }),
    message("hidden-2", "assistant", "", { status: "complete" }),
    message("after", "assistant", "Continued"),
  ], [mark("cp-1", "hidden-1"), mark("cp-2", "hidden-2", { generation: 2 })]);
  assert.deepEqual(entries[1].parts.map(p => p.kind), ["activity", "compaction", "compaction", "message"]);
  assert.deepEqual(entries[1].parts.filter(p => p.kind === "compaction").map(p => p.mark.id), ["cp-1", "cp-2"]);
});

test("group roles speaking back to back keep one turn each", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Say hello"),
    message("analyst", "assistant", "Hello from Analyst.", { agentName: "Analyst" }),
    message("writer", "assistant", "Hello from Writer.", { agentName: "Writer" }),
  ]);
  assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn", "assistant-turn"]);
  assert.equal(entries[1].parts[0].message.agentName, "Analyst");
  assert.equal(entries[1].parts.length, 1);
  assert.equal(entries[2].parts[0].message.agentName, "Writer");
  assert.equal(entries[2].parts.length, 1);
});

test("unnamed assistant fragments still share one turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Run it"),
    message("first", "assistant", "Starting."),
    message("second", "assistant", "Finished."),
  ]);
  assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn"]);
  assert.equal(entries[1].parts.length, 2);
});
