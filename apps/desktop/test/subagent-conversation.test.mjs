import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { subagentTranscriptEntries, findSubagentConversation, subagentProcessStepCount } = await import("../src/lib/subagent-transcript.ts");
const { subagentRunsEqual } = await import("../src/lib/assistant-turns.ts");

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
