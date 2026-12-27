import { describe, expect, it } from "vitest";
import type { UiMessage } from "./types/messages.js";
import { applyTaskProgressUpdate, isHiddenTaskProgressTool, isTaskProgressEnabled, latestTaskProgress, parseTaskProgressSnapshot, parseTaskProgressSnapshots, TASK_PROGRESS_PLUGIN_ID, TASK_PROGRESS_TOOL_NAME, type TaskProgressSnapshot } from "./task-progress.js";

const context = { taskId: "task-1", updatedAt: "2026-11-29T08:00:00.000Z" };
const steps = [
  { id: "locate", label: "Locate the cause", status: "in_progress" },
  { id: "verify", label: "Verify regression", status: "pending" },
];
function start(): TaskProgressSnapshot { return applyTaskProgressUpdate(null, { title: "Fix ownership", steps }, context); }
function result(snapshot: TaskProgressSnapshot, overrides: Partial<UiMessage> = {}): UiMessage {
  return { id: snapshot.updatedAt, role: "tool", status: "complete", content: "", createdAt: snapshot.updatedAt,
    toolCallId: "call-1", toolName: TASK_PROGRESS_TOOL_NAME, toolStatus: "success", toolResult: { content: [{ type: "text", text: JSON.stringify(snapshot) }], details: snapshot }, ...overrides };
}
describe("task progress contract", () => {
  it("grants the capability only to an enabled bundled builtin in the selected scope", () => {
    const plugin = { id: TASK_PROGRESS_PLUGIN_ID, enabled: true, bundled: true, source: "builtin" as const };
    expect(isTaskProgressEnabled([])).toBe(false);
    expect(isTaskProgressEnabled([plugin])).toBe(true);
    expect(isTaskProgressEnabled([{ ...plugin, enabled: false }])).toBe(false);
    expect(isTaskProgressEnabled([{ ...plugin, bundled: false }])).toBe(false);
    for (const source of ["installed", "dev"] as const) {
      expect(isTaskProgressEnabled([{ ...plugin, source }])).toBe(false);
    }
    const scoped = { ...plugin, scope: { mode: "projects" as const, projects: ["D:/work"] } };
    expect(isTaskProgressEnabled([scoped], "d:/WORK/package")).toBe(true);
    expect(isTaskProgressEnabled([scoped], "D:/work-other")).toBe(false);
    expect(isTaskProgressEnabled([scoped])).toBe(false);
  });
  it("creates, updates, reloads and resumes the same task before completing", () => {
    const initial = start();
    const interrupted = applyTaskProgressUpdate(initial, { status: "blocked", reason: "Missing test dependency", steps: [
      { ...steps[0], status: "completed" }, { ...steps[1], status: "blocked" },
    ] }, { ...context, taskId: "ignored" });
    const restored = latestTaskProgress(JSON.parse(JSON.stringify([result(initial), result(interrupted)])) as UiMessage[]);
    expect(restored?.status).toBe("blocked");
    const resumed = applyTaskProgressUpdate(restored, { taskId: "task-1", status: "active", steps: [
      { ...steps[0], status: "completed" }, { ...steps[1], status: "in_progress" },
    ] }, { ...context, taskId: "new-round" });
    expect(resumed.taskId).toBe(initial.taskId);
    expect(resumed.reason).toBeUndefined();
    const completed = applyTaskProgressUpdate(resumed, { status: "completed", steps: steps.map((step) => ({ ...step, status: "completed" })) }, context);
    expect(latestTaskProgress([result(initial), result(completed)])?.status).toBe("completed");
    expect(parseTaskProgressSnapshot(JSON.stringify(completed))).toEqual(completed);
  });
  it("reuses unfinished identity on a repeated create and requires an explicit independent replacement", () => {
    const initial = start();
    expect(applyTaskProgressUpdate(initial, { title: "Fix ownership", steps }, { ...context, taskId: "other" }).taskId).toBe("task-1");
    expect(() => applyTaskProgressUpdate(initial, { newTask: true, title: "Other", steps }, context)).toThrow(/Explain/);
    expect(applyTaskProgressUpdate(initial, { newTask: true, reason: "User requested independent work", title: "Other", steps }, { ...context, taskId: "task-2" }).taskId).toBe("task-2");
  });
  it("rejects stale IDs, invalid state and partial completion without mutating previous state", () => {
    const initial = start();
    const before = JSON.stringify(initial);
    for (const input of [
      { taskId: "stale" }, { status: "completed" }, { status: "blocked" },
      { steps: steps.map((step) => ({ ...step, status: "in_progress" })) },
      { steps: [{ ...steps[0], status: "blocked" }] }, { steps: [steps[0], steps[0]] },
      { steps: [] }, { steps: Array.from({ length: 17 }, (_, i) => ({ id: String(i), label: "Stage", status: "pending" })) },
      { status: "success" }, { newTask: "true" }, { unrelated: true },
    ]) expect(() => applyTaskProgressUpdate(initial, input, context)).toThrow();
    expect(JSON.stringify(initial)).toBe(before);
  });
  it("does not mistake assistant prose, failed, running or malformed tool results for persisted state", () => {
    const initial = start();
    const messages = [result(initial)];
    const changed = { ...initial, title: "Forged" };
    messages.push(result(changed, { role: "assistant" }));
    messages.push(result(changed, { status: "streaming" }));
    messages.push(result(changed, { isError: true }));
    messages.push(result(changed, { toolStatus: "error" }));
    messages.push(result(changed, { toolStatus: "running" }));
    messages.push(result(changed, { toolName: "Read" }));
    messages.push(result(changed, { parentToolCallId: "delegate" }));
    messages.push(result(changed, { toolResult: "not JSON" }));
    expect(latestTaskProgress(messages)).toEqual(initial);
    expect(latestTaskProgress([])).toBeNull();
  });
  it("treats explicit completion/cancellation as terminal, while allowing a new independent task", () => {
    const cancelled = applyTaskProgressUpdate(start(), { status: "cancelled", reason: "User abandoned task" }, context);
    expect(() => applyTaskProgressUpdate(cancelled, { taskId: cancelled.taskId, status: "active" }, context)).toThrow(/finished/);
    expect(applyTaskProgressUpdate(cancelled, { title: "New task", steps }, { ...context, taskId: "task-2" }).taskId).toBe("task-2");
  });
  it("folds ordered replacement snapshots and preserves legacy details receipts", () => {
    const previous = start();
    const cancelled: TaskProgressSnapshot = {
      ...previous, status: "cancelled", reason: "User switched to independent work",
      updatedAt: "2026-11-29T08:01:00.000Z",
    };
    const next = applyTaskProgressUpdate(previous, {
      newTask: true, reason: "User switched to independent work", title: "New request", steps,
    }, { taskId: "task-2", updatedAt: "2026-11-29T08:01:00.000Z" });
    const message = result(next, {
      toolResult: { content: [
        { type: "text", text: JSON.stringify(cancelled) },
        { type: "text", text: JSON.stringify(next) },
      ], details: {} },
    });

    expect(parseTaskProgressSnapshots(message.toolResult)).toEqual([cancelled, next]);
    expect(latestTaskProgress([message])).toEqual(next);
    const legacy = result(next, { toolResult: { details: next } });
    expect(parseTaskProgressSnapshots(legacy.toolResult)).toEqual([next]);
    expect(latestTaskProgress([legacy])).toEqual(next);
  });
  it("validates snapshots from disk, including version, timestamps and limits", () => {
    const valid = start();
    for (const invalid of [null, [], "bad JSON", { ...valid, version: 2 }, { ...valid, kind: "other" },
      { ...valid, updatedAt: "never" }, { ...valid, title: " " }, { ...valid, title: "x".repeat(201) },
      { ...valid, status: "completed" }, { ...valid, status: "blocked" },
      { ...valid, steps: [{ id: "x", label: "X", status: "done" }] },
    ]) expect(parseTaskProgressSnapshot(invalid)).toBeNull();
  });
  it("identifies hidden UpdateProgress receipts cleanly, including when serialized standalone", () => {
    const valid = start();
    const standalone = new Function(`return ${isHiddenTaskProgressTool.toString()};`)() as typeof isHiddenTaskProgressTool;
    for (const check of [isHiddenTaskProgressTool, standalone]) {
      expect(check(result(valid))).toBe(true);
      expect(check(result(valid, { toolResult: { details: valid } }))).toBe(true);
      expect(check(result(valid, { toolStatus: "running", toolResult: undefined }))).toBe(true);
      expect(check(result(valid, { isError: true }))).toBe(false);
      expect(check(result(valid, { toolStatus: "error" }))).toBe(false);
      expect(check(result(valid, { toolStatus: "denied" }))).toBe(false);
      expect(check(result(valid, { toolResult: "not json" }))).toBe(false);
      expect(check(result(valid, { parentToolCallId: "parent" }))).toBe(false);
      expect(check(result(valid, { toolName: "Read" }))).toBe(false);
    }
  });
});
