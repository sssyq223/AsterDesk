import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { subagentTranscriptEntries, findSubagentConversation, subagentProcessStepCount } = await import("../src/lib/subagent-transcript.ts");
const { buildTranscriptEntries, reuseTranscriptEntries, subagentRunsEqual } = await import("../src/lib/assistant-turns.ts");

const message = (id, role, content, extra = {}) => ({ id, role, content,
  createdAt: "2026-11-13T06:00:00Z", status: "complete", ...extra });
const task = (id, brief, resume) => message(id, "tool", "started", {
  toolName: "Task", toolCallId: id,
  toolArgs: { agent: "explorer", task: brief, ...(resume ? { resume } : {}) },
  toolResult: { details: { delegationId: `del-${id}`, status: "completed" } },
});
const child = (id, call, text, extra = {}) => message(id, "assistant", text, {
  parentToolCallId: call, agentName: "explorer", ...extra,
});

const toolItems = entries => entries.flatMap(entry => entry.kind === "assistant-turn"
  ? entry.parts.flatMap(part => part.kind === "activity" ? part.items.filter(item => item.kind === "tool") : []) : []);

test("resuming through any earlier id retains every successful round on the latest card", () => {
  const receipts = [task("one", "First brief"), task("two", "Second brief", "del-one"),
    task("three", "Third brief", "del-one"), task("four", "Fourth brief", "del-two")];
  const messages = receipts.flatMap((receipt, index) => [receipt,
    message(`read-${index}`, "tool", "file contents", { toolName: "Read", parentToolCallId: receipt.toolCallId }),
    child(`answer-${index}`, receipt.toolCallId, `Report ${index + 1}`)]);
  for (const receipt of receipts) {
    const selected = findSubagentConversation(messages, `del-${receipt.id}`);
    assert.equal(selected.item.message.id, "four");
    assert.deepEqual(selected.item.delegate.tasks.map(task => task.id), ["one", "two", "three", "four"]);
    const entries = subagentTranscriptEntries(selected.item.delegate);
    assert.deepEqual(entries.filter(entry => entry.kind === "message").map(entry => entry.message.content),
      receipts.map(receipt => receipt.toolArgs.task));
    assert.deepEqual(entries.filter(entry => entry.kind === "assistant-turn").flatMap(entry =>
      entry.parts.filter(part => part.kind === "message").map(part => part.message.content)),
    ["Report 1", "Report 2", "Report 3", "Report 4"]);
    assert.equal(subagentProcessStepCount(selected.item.delegate, false, false), 4);
  }
  const cards = toolItems(buildTranscriptEntries(messages).entries);
  for (let index = 0; index < receipts.length; index++) {
    const historical = cards.find(item => item.message.id === receipts[index].id);
    assert.ok(historical?.delegate, `card ${index + 1} retains its own summary`);
    assert.deepEqual(historical.delegate.tasks.map(row => row.id), receipts.slice(0, index + 1).map(row => row.id));
    assert.equal(historical.delegate.items.filter(item => item.kind === "tool").length, index + 1);
    assert.equal(subagentProcessStepCount(historical.delegate, false, false), index + 1);
  }
});

test("a rejected running resume leaves the original card and live conversation owning child history", () => {
  const first = task("one", "Inspect the files");
  const progress = child("progress", "one", "Still inspecting", { status: "streaming" });
  const rejected = { ...task("rejected", "Continue", "del-one"), toolStatus: "error", isError: true,
    content: "Delegation del-one is still running; call TaskWait first", toolResult: { isError: true } };
  const messages = [first, progress, rejected];
  const rows = toolItems(buildTranscriptEntries(messages).entries);
  assert.equal(rows.find(row => row.message.id === "rejected").delegate, undefined);
  const selected = findSubagentConversation(messages, "del-one");
  assert.equal(selected.item.message.id, "one");
  assert.deepEqual(selected.item.delegate.items.map(item => item.message.id), ["progress"]);
  assert.deepEqual(selected.item.delegate.tasks.map(task => task.id), ["one"]);
  const resumed = [...messages, task("two", "Continue after waiting", "del-one"), child("answer", "two", "Done")];
  assert.deepEqual(findSubagentConversation(resumed, "del-one").item.delegate.tasks.map(task => task.id), ["one", "two"]);
});

test("a pending resume joins history only after acceptance or its first live child row", () => {
  const first = task("one", "First brief");
  const pending = { ...task("two", "Next brief", "del-one"), toolResult: undefined,
    toolStatus: "running", status: "streaming" };
  const messages = [first, child("answer", "one", "Earlier report"), pending];
  assert.equal(findSubagentConversation(messages, "del-one").item.message.id, "one");
  const streamed = [...messages, child("live", "two", "Continuing", { status: "streaming" })];
  const selected = findSubagentConversation(streamed, "del-one");
  assert.equal(selected.item.message.id, "two");
  assert.deepEqual(selected.item.delegate.tasks.map(task => task.id), ["one", "two"]);
  assert.deepEqual(selected.item.delegate.items.map(item => item.message.content), ["Earlier report", "Continuing"]);
});

test("live child updates invalidate reused cards while the parent Task receipt stays unchanged", () => {
  const receipt = task("one", "Inspect");
  const initial = buildTranscriptEntries([receipt]).entries;
  const streamed = child("live", "one", "Checking", { thinking: "Read the file", status: "streaming" });
  const update = messages => reuseTranscriptEntries(initial, buildTranscriptEntries(messages).entries);
  const first = update([receipt, streamed]);
  const firstRun = toolItems(first)[0].delegate;
  assert.equal(toolItems(first)[0].message, receipt);
  assert.equal(firstRun.items.at(-1).message.content, "Checking");
  const nextMessage = { ...streamed, content: "Checking the second file" };
  const next = reuseTranscriptEntries(first, buildTranscriptEntries([receipt, nextMessage]).entries);
  assert.notEqual(toolItems(next)[0], toolItems(first)[0]);
  assert.equal(toolItems(next)[0].delegate.items.at(-1).message.content, "Checking the second file");
  assert.equal(firstRun.items.at(-1).message.content, "Checking", "earlier stream snapshots stay immutable");
});

test("both resume entries open one conversation with each brief before its own replies", () => {
  const first = task("one", "Find Markdown files");
  const second = task("two", "Now find JSON files", "del-one");
  const a = child("a", "one", "First answer");
  const b = child("b", "two", "Second answer", { thinking: "Check the remembered context" });
  const messages = [message("u", "user", "Investigate"), first, a,
    message("parent", "assistant", "Continue that delegate"), second, b];
  const original = structuredClone(messages);
  const left = findSubagentConversation(messages, "del-one");
  const right = findSubagentConversation(messages, "del-two");
  assert.equal(left.item.message.id, "two");
  assert.deepEqual(left, right);
  const entries = subagentTranscriptEntries(right.item.delegate);
  assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn", "message", "assistant-turn"]);
  assert.equal(entries[0].message.content, first.toolArgs.task);
  assert.equal(entries[2].message.content, second.toolArgs.task);
  const parts = entries.filter(e => e.kind === "assistant-turn").flatMap(e => e.parts);
  assert.deepEqual(parts.filter(p => p.kind === "message").map(p => p.message.content), ["First answer", "Second answer"]);
  assert.equal(parts.filter(p => p.kind === "activity").flatMap(p => p.items).length, 1);
  assert.deepEqual(messages, original, "UI projection must preserve persisted parent attribution");
});

test("ordinary tool grouping preserves prose boundaries and renders no duplicate thinking/answer snapshot", () => {
  const read = message("read", "tool", "contents", { toolName: "Read", parentToolCallId: "one" });
  const shell = message("shell", "tool", "ok", { toolName: "Bash", parentToolCallId: "one" });
  const answer = child("answer", "one", "**Done**", { thinking: "Reasoning" });
  const run = { tasks: [task("one", "Inspect")], items: [
    { kind: "tool", message: read }, { kind: "tool", message: shell },
    { kind: "thinking", message: answer }, { kind: "answer", message: answer },
  ] };
  const parts = subagentTranscriptEntries(run)[1].parts;
  assert.deepEqual(parts.map(p => p.kind), ["activity", "message"]);
  assert.deepEqual(parts[0].items.map(i => i.kind), ["tool", "tool", "thinking"]);
  assert.equal(parts[1].message.content, "**Done**");
});

test("unrelated delegates stay separate and an empty resumed run still retains both briefs", () => {
  const one = task("one", "First");
  const two = task("two", "Second", "del-one");
  const other = task("other", "Unrelated");
  const messages = [one, child("a", "one", "Done"), other, child("x", "other", "Other result"), two];
  const selected = findSubagentConversation(messages, "del-one");
  assert.equal(selected.item.message.id, "two");
  const entries = subagentTranscriptEntries(selected.item.delegate);
  assert.deepEqual(entries.filter(e => e.kind === "message").map(e => e.message.content), ["First", "Second"]);
  assert.ok(!JSON.stringify(entries).includes("Other result"));
  assert.equal(findSubagentConversation(messages, "unknown"), null);
  assert.equal(findSubagentConversation(messages, "del-other").item.message.id, "other");
});

test("changed task briefs invalidate memoized delegates even before a child emits output", () => {
  const receipt = task("one", "Old brief");
  const previous = { items: [], tasks: [receipt] };
  assert.ok(subagentRunsEqual(previous, { items: [], tasks: [receipt] }));
  assert.ok(!subagentRunsEqual(previous, { items: [], tasks: [task("one", "New brief")] }));
});

test("completed progress does not suppress a later failure, but a successful retry does", () => {
  const progress = child("progress", "one", "Checking the files");
  const tool = message("read", "tool", "ok", { toolName: "Read", parentToolCallId: "one" });
  const failed = child("failed", "one", "Partial result", {
    status: "error", error: { code: "MODEL_ERROR", message: "Provider failed" },
  });
  const items = [progress, tool, failed].map(message => ({
    kind: message.role === "tool" ? "tool" : "answer", message,
  }));
  const project = rows => subagentTranscriptEntries({ tasks: [task("one", "Inspect")], items: rows });
  assert.deepEqual(project(items).filter(entry => entry.kind === "assistant-error")
    .map(entry => entry.message.id), ["failed"]);
  const recovered = [...items, { kind: "answer", message: child("final", "one", "Verified final conclusion") }];
  assert.equal(project(recovered).some(entry => entry.kind === "assistant-error"), false);
});

test("step totals follow actual process tools and progress across resumes, excluding reports and duplicate snapshots", () => {
  const read = message("read", "tool", "contents", { toolName: "Read", parentToolCallId: "one" });
  const answer = child("answer", "one", "Final report", { thinking: "Reasoning" });
  const run = { tasks: [task("one", "Inspect")], items: [
    { kind: "tool", message: read }, { kind: "thinking", message: answer }, { kind: "answer", message: answer },
  ] };
  assert.equal(subagentProcessStepCount(run, false, false), 1);
  assert.equal(subagentProcessStepCount(run, false, true), 2);
  const resumed = { tasks: [...run.tasks, task("two", "Continue", "del-one")], items: [...run.items,
    { kind: "answer", message: child("progress", "two", "Checking") },
    { kind: "tool", message: { ...read, id: "next-read", parentToolCallId: "two" } },
    { kind: "answer", message: child("final", "two", "Final answer") },
  ] };
  assert.equal(subagentProcessStepCount(resumed, false, false), 3);
  assert.equal(subagentProcessStepCount(resumed, true, true), 4);
  assert.equal(subagentProcessStepCount({ items: [{ kind: "answer", message: answer }] }, false, false), 0);
  assert.equal(subagentProcessStepCount({ items: [] }, true, false), 0);
});

test("step totals count one running tool receipt through settlement and respect live thinking", () => {
  const thought = child("thinking", "one", "", { thinking: "Check the file", status: "streaming" });
  const tool = message("read", "tool", "", { toolName: "Read", toolStatus: "running", parentToolCallId: "one" });
  const makeRun = items => ({ tasks: [task("one", "Inspect")], items });
  assert.equal(subagentProcessStepCount(makeRun([{ kind: "thinking", message: thought }]), true, false), 1);
  assert.equal(subagentProcessStepCount(makeRun([{ kind: "thinking", message: { ...thought, status: "complete" } }]), false, false), 0);
  assert.equal(subagentProcessStepCount(makeRun([{ kind: "tool", message: tool }]), true, false), 1);
  assert.equal(subagentProcessStepCount(makeRun([{ kind: "tool", message: { ...tool, toolStatus: "success" } }]), false, false), 1);
});
test("a completed checkpoint at a launch boundary stays before the resumed brief", () => {
  const first = task("one", "First brief");
  first.toolResult.details.delegateCompactions = [
    { id: "checkpoint", throughMessageId: "one:tool:read", generation: 2, summaryTokens: 4, summarized: true },
  ];
  const entries = subagentTranscriptEntries({
    tasks: [first, task("two", "Next brief", "del-one")],
    items: [
      { kind: "tool", message: message("read", "tool", "", { toolName: "Read", parentToolCallId: "one" }) },
      { kind: "answer", message: child("report", "two", "Done") },
    ],
  });
  const brief = entries.findIndex(entry => entry.kind === "message" && entry.message.content === "Next brief");
  assert.equal(entries[brief - 1].mark?.id, "checkpoint");
});
