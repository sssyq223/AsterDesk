import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { processCompletionMessage } = await import("../electron/main/runtime/process-completion-delivery.ts");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { isUserQueuedPrompt } = await import("../src/lib/queued-prompts.ts");
const { startingQueuedUserMessageId, queuedTurnStartingMessage } = await import("../src/lib/queued-turn-presentation.ts");
const { isBackgroundCompletionMessage } = await import("@asterdesk/shared");

const process = {
  processId: "cfaf9c3c-f640-4527-8b73-c321889ba08a", purpose: "task", status: "exited", exitCode: 0,
  command: 'python check.py > "results.txt"', completedAt: "2026-11-14T01:26:11Z",
  stdoutPath: "scratch/stdout.log", stderrPath: "scratch/stderr.log",
};
const row = (id, role, content, extra = {}) => ({ id, role, content, createdAt: "2026-11-14T01:34:36Z", ...extra });
const notice = row("notice", "user", processCompletionMessage({ process, sessionId: "session" }));

test("completion wakes are hidden without mutating model input or merging response clocks", () => {
  const messages = [row("human", "user", "Run checks"), row("before", "assistant", "Checks are running"), notice,
    row("tool", "tool", "logs", { toolName: "Read", toolCallId: "read" }), row("answer", "assistant", "All checks passed")];
  const original = JSON.stringify(messages);
  const { entries, visible } = buildTranscriptEntries(messages);
  assert.equal(JSON.stringify(messages), original);
  assert.deepEqual(visible.map(m => m.id), ["human", "before", "tool", "answer"]);
  assert.deepEqual(entries.map(e => e.kind), ["message", "assistant-turn", "assistant-turn"]);
  assert.equal(entries[2].requestId, notice.id);
  assert.equal(entries[2].startedAt, Date.parse(notice.createdAt));
  assert.deepEqual(entries[2].parts.map(p => p.kind), ["activity", "message"]);
  assert.equal(entries[2].parts[1].message.content, "All checks passed");
  assert.doesNotMatch(JSON.stringify(entries), /Background task completed|stdoutPath/);
  assert.equal(isUserQueuedPrompt({ content: notice.content }), false);
  assert.equal(startingQueuedUserMessageId([queuedTurnStartingMessage(notice)]), undefined);
});

test("failed completion notices are equally internal, including restored history", () => {
  const failed = { ...notice, content: processCompletionMessage({ process: { ...process, status: "failed", exitCode: 1 } }) };
  assert.equal(isBackgroundCompletionMessage(failed), true);
  assert.deepEqual(buildTranscriptEntries(JSON.parse(JSON.stringify([failed]))), { entries: [], visible: [] });
});

test("ordinary text, malformed envelopes, attachments and collaboration remain visible", () => {
  for (const candidate of [
    row("marker", "user", "[Background task completed]"),
    row("json", "user", JSON.stringify(process)),
    { ...notice, content: notice.content + "\nPlease explain this" },
    { ...notice, content: notice.content.replace('"purpose":"task"', '"purpose":"service"') },
    { ...notice, content: notice.content.replace(process.processId, "not-a-process") },
    { ...notice, content: notice.content.replace(JSON.stringify(process), "{broken}") },
    { ...notice, role: "assistant" },
    { ...notice, command: "/review" },
    { ...notice, attachments: [{ kind: "file", name: "log", ref: "log.txt" }] },
    { ...notice, sessionMessage: { kind: "message", messageId: "collab" } },
  ]) {
    assert.equal(isBackgroundCompletionMessage(candidate), false);
    assert.equal(buildTranscriptEntries([candidate]).visible.length, 1);
  }
  assert.equal(isUserQueuedPrompt({ content: "Please run checks" }), true);
  assert.equal(isUserQueuedPrompt({ sessionMessageId: "collab", content: "report" }), false);
  assert.equal(startingQueuedUserMessageId([queuedTurnStartingMessage(row("human", "user", "Run checks"))]), "human");
});
