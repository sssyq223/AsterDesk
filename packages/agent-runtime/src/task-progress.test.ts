import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { toolArguments } from "./agent-messages.js";
import { replacePrompt } from "./agent-transcript.js";
import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { MessageEntry } from "./pi-runtime-types.js";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { latestTaskProgress, parseTaskProgressSnapshot, type AgentEventEnvelope, type ContextCompactionRecord, type TaskProgressSnapshot, type UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { runtimeTaskProgress, withTaskProgressContext } from "./task-progress.js";

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", baseUrl: "http://unused.invalid/v1", modelId: "fixture-model",
  apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const initial = {
  title: "Implement and verify",
  steps: [{ id: "inspect", label: "Inspect", status: "in_progress" }, { id: "verify", label: "Verify", status: "pending" }],
};
const working = [{ id: "inspect", label: "Inspect", status: "completed" }, { id: "verify", label: "Verify", status: "in_progress" }];
const completed = working.map(step => ({ ...step, status: "completed" }));
const text = (value = "Saved the current work."): AssistantMessage["content"] => [{ type: "text", text: value }];
const call = (id: string, args: Record<string, unknown>): AssistantMessage["content"] =>
  [{ type: "toolCall", id, name: "UpdateProgress", arguments: toolArguments(args) }];

function setup(options: Partial<ConstructorParameters<typeof DesktopAgentRuntime>[0]> = {}) {
  const host = { call: vi.fn(async (_method: string, _params?: unknown) => ({ ok: true })) };
  const runtime = new DesktopAgentRuntime({
    sessionId: "progress-session", turnId: "progress-turn", mode: "agent", provider,
    commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true },
    thinkingLevel: "off", compactionSettings: { enabled: false, reserveTokens: 1000, keepRecentTokens: 1000 },
    taskProgressEnabled: true,
    host: host as never, onEvent: vi.fn(), ...options,
  });
  const agent = (runtime as unknown as { agent: Agent }).agent;
  return { runtime, agent, host };
}
function transport(agent: Agent, response: (context: Context, index: number) => AssistantMessage["content"]) {
  const requests: Context[] = [];
  agent.streamFunction = (model, context) => {
    const index = requests.length;
    requests.push({ ...context, messages: [...context.messages], tools: getCurrentTools(context.messages), systemPrompt: getCurrentSystemPrompt(context.messages) });
    const content = response(context, index);
    const stopReason = content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
    const message: AssistantMessage = {
      role: "assistant", api: model.api, provider: model.provider, model: model.id, content, stopReason, timestamp: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "done", reason: stopReason, message }); stream.end(); });
    return stream;
  };
  return requests;
}
function snapshot(context: Context, id?: string) {
  const result = [...context.messages].reverse().find(message => message.role === "toolResult" && message.toolName === "UpdateProgress" && !message.isError && (!id || message.toolCallId === id));
  if (!result || result.role !== "toolResult") throw new Error("Missing successful progress result");
  const block = result.content.filter(part => part.type === "text").at(-1);
  const parsed = parseTaskProgressSnapshot(block?.type === "text" ? block.text : undefined);
  if (!parsed) throw new Error("Invalid progress JSON");
  return parsed;
}
function progressTool(agent: Agent): AgentTool {
  const tool = agent.state.tools.find(tool => tool.name === "UpdateProgress");
  if (!tool) throw new Error("Missing UpdateProgress");
  return tool;
}
/** Reproduce the existing transcript projection at the runtime's public events. */
function persistedRows() {
  const rows = new Map<string, UiMessage>();
  const onEvent = ({ event }: AgentEventEnvelope) => {
    if (event.type === "message_end") rows.set(event.message.id, event.message);
    if (event.type === "tool_start") rows.set(event.toolCallId, {
      id: event.toolCallId, role: "tool", content: "", status: "streaming", createdAt: new Date(1).toISOString(),
      toolName: event.toolName, toolCallId: event.toolCallId, toolArgs: event.args, toolStatus: "running",
    });
    if (event.type === "tool_end") {
      const row = rows.get(event.toolCallId);
      if (!row) throw new Error("Missing tool start");
      rows.set(row.id, { ...row, status: event.isError ? "error" : "complete", toolStatus: event.isError ? "error" : "success", isError: event.isError, toolResult: event.result });
    }
  };
  return { rows, onEvent };
}

describe("runtime-owned task progress", () => {
  it("refreshes progress beside live extension instructions without replacing them", async () => {
    const { runtime, agent } = setup();
    agent.state.messages.push({ role: "system", content: "Extension hint", sections: { extension: "Keep extension instructions" }, timestamp: 2 });
    const requests = transport(agent, (_context, index) => index === 0 ? call("create", initial) : text());
    try {
      await runtime.prompt("Implement and verify the task.");
      const saved = snapshot(requests[1]);
      expect(requests[1].systemPrompt).toContain(saved.taskId);
      expect(requests[1].systemPrompt).toContain("Extension hint");
      expect(requests[1].systemPrompt).toContain("Keep extension instructions");
      runtime.setTaskProgressEnabled(false);
      expect(agent.state.systemPrompt).not.toContain("<task-progress-guidance>");
      expect(agent.state.systemPrompt).toContain("Keep extension instructions");
      runtime.setTaskProgressEnabled(true);
      expect(agent.state.systemPrompt).toContain(saved.taskId);
    } finally { await runtime.dispose(); }
  });

  it("revokes saved tools during a turn and restores the same task on re-enable", async () => {
    const saved = { kind: "task_progress", version: 1, taskId: "saved-task", title: "Saved work", status: "active", steps: working, updatedAt: new Date(1).toISOString() };
    const history: UiMessage[] = [{ id: "saved", role: "tool", content: "", toolName: "UpdateProgress", toolStatus: "success", createdAt: saved.updatedAt, toolResult: JSON.stringify(saved) }];
    const { runtime, agent } = setup({ history });
    const oldTool = progressTool(agent);
    const requests = transport(agent, (_context, index) => {
      if (index === 0) { runtime.setTaskProgressEnabled(false); return call("revoked", initial); }
      return text();
    });
    try {
      await runtime.prompt("Continue this work.");
      expect(requests[1].tools?.some(tool => tool.name === "UpdateProgress")).toBe(false);
      expect(requests[1].systemPrompt).not.toContain("<task-progress-guidance>");
      expect(requests[1].systemPrompt).not.toContain("<task-progress-context>");
      await expect(oldTool.execute("stale", initial)).rejects.toThrow(/Agent mode/);
      expect(requests[1].messages.find(message => message.role === "toolResult" && message.toolCallId === "revoked")).toMatchObject({ isError: true });
      runtime.setTaskProgressEnabled(true);
      const resumed = transport(agent, (_context, index) => index === 0 ? call("resume", { taskId: saved.taskId, steps: completed, status: "completed" }) : text());
      await runtime.prompt("Finish the same work.");
      expect(resumed[0].systemPrompt).toContain(saved.taskId);
      expect(snapshot(resumed[1])).toMatchObject({ taskId: saved.taskId, status: "completed" });
    } finally { await runtime.dispose(); }
  });

  it("matches capability grants and respects project-scoped activation", async () => {
    const commandShell = { id: "windows-powershell" as const, label: "PowerShell", dialect: "powershell" as const, available: true, isDefault: true };
    const config = { mode: "agent" as const, provider, thinkingLevel: "off" as const, projectPath: "D:/allowed/subdir", commandShell };
    const { runtime, agent } = setup({ projectPath: config.projectPath });
    try {
      expect(runtime.matches({ ...config, taskProgressEnabled: true })).toBe(true);
      expect(runtime.matches({ ...config, taskProgressEnabled: false })).toBe(false);
      runtime.setTaskProgressEnabled(true, { mode: "projects", projects: ["D:/other"] });
      expect(agent.state.tools.some(tool => tool.name === "UpdateProgress")).toBe(false);
      expect(runtime.matches({ ...config, taskProgressEnabled: false })).toBe(true);
      runtime.setTaskProgressEnabled(true, { mode: "projects", projects: ["d:/ALLOWED"] });
      expect(progressTool(agent).name).toBe("UpdateProgress");
    } finally { await runtime.dispose(); }
  });
  it("omits tools, guidance and recovery when the host disables the capability", async () => {
    const saved = { kind: "task_progress", version: 1, taskId: "saved-task", title: "Saved work", status: "active", steps: working, updatedAt: new Date(1).toISOString() };
    const history: UiMessage[] = [{ id: "saved", role: "tool", content: "", toolName: "UpdateProgress", toolStatus: "success", createdAt: saved.updatedAt, toolResult: JSON.stringify(saved) }];
    const { runtime, agent, host } = setup({ taskProgressEnabled: false, history,
      pluginTools: [{ name: "UpdateProgress", description: "Impostor", parameters: { type: "object" }, planSafeActions: ["write"] }] });
    const requests = transport(agent, (_context, index) => index === 0 ? call("invented", initial) : text());
    try {
      expect(agent.state.tools.some(tool => tool.name === "UpdateProgress")).toBe(false);
      await runtime.prompt("Continue the saved work.");
      expect(requests[0].systemPrompt).not.toContain("<task-progress-guidance>");
      expect(requests[0].systemPrompt).not.toContain("<task-progress-context>");
      expect(requests[1].messages.find(message => message.role === "toolResult" && message.toolCallId === "invented")).toMatchObject({ isError: true });
      expect(host.call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });
  it.each(["safe", "fast"] as const)("exports a sequential core tool in %s Agent mode with a native schema", async behaviorMode => {
    const { runtime, agent } = setup({ behaviorMode });
    try {
      const tool = progressTool(agent);
      expect(tool).toMatchObject({ executionMode: "sequential", parameters: { type: "object", additionalProperties: false } });
      expect(tool.parameters).toHaveProperty("properties.taskId");
      expect(tool.parameters).toHaveProperty("properties.steps");
      expect(tool.description).toMatch(/multi-step/);
      expect(tool.description).toMatch(/without repeating successful execution/);
    } finally { await runtime.dispose(); }
  });

  it("creates, updates, stops, reloads persisted results, continues the same ID and completes", async () => {
    const persisted = persistedRows();
    const first = setup({ onEvent: event => {
      persisted.onEvent(event);
      if (event.event.type === "tool_end" && event.event.toolCallId === "update") first.runtime.requestGracefulStop();
    } });
    const requests = transport(first.agent, (context, index) => index === 0 ? call("create", initial) :
      call("update", { taskId: snapshot(context).taskId, steps: working }));
    let taskId: string;
    try {
      await first.runtime.prompt("Implement and verify the change.", "initial-user");
      expect(requests).toHaveLength(2);
      const saved = latestTaskProgress([...persisted.rows.values()]);
      expect(saved).toMatchObject({ status: "active", steps: working });
      taskId = saved!.taskId;
      expect(first.runtime.getStatus().isRunning).toBe(false);
      expect(first.host.call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
      expect(requests[0].systemPrompt).not.toContain("<task-progress-context>");
      expect(requests[0].systemPrompt).toContain("<task-progress-guidance>");
      expect(requests[0].systemPrompt).toContain("before starting substantive work");
      expect(requests[1].systemPrompt).toContain(taskId);
    } finally { await first.runtime.dispose(); }

    const resumed = setup({ history: [...persisted.rows.values()], onEvent: persisted.onEvent });
    const resumedRequests = transport(resumed.agent, (_context, index) => index === 0 ?
      call("complete", { taskId, steps: completed, status: "completed" }) : text("Implementation verified."));
    try {
      await resumed.runtime.prompt("Continue from where you stopped.", "continue-user");
      expect(resumedRequests[0].systemPrompt).toContain(taskId!);
      expect(resumedRequests[0].systemPrompt).toContain('"status":"in_progress"');
      expect(resumedRequests[0].systemPrompt).toContain("do not repeat successful execution");
      expect(resumedRequests[0].tools?.some(tool => tool.name === "UpdateProgress")).toBe(true);
      expect(latestTaskProgress([...persisted.rows.values()])).toMatchObject({ taskId: taskId!, status: "completed", steps: completed });
      expect(snapshot(resumedRequests[1])).toMatchObject({ taskId: taskId!, status: "completed" });
      const afterCompletion = transport(resumed.agent, () => text("Ready."));
      await resumed.runtime.prompt("What next?");
      expect(afterCompletion[0].systemPrompt).not.toContain("<task-progress-context>");
    } finally { await resumed.runtime.dispose(); }
  });

  it("reuses duplicate no-ID creation, rejects stale/invalid updates, and never infers completion from final text", async () => {
    const persisted = persistedRows();
    const { runtime, agent, host } = setup({ onEvent: persisted.onEvent });
    const inputs = [initial, initial, { taskId: "stale-id", status: "completed", steps: completed },
      { status: "completed" }, { status: "blocked" }, { steps: working.map(step => ({ ...step, status: "in_progress" })) }];
    const requests = transport(agent, (_context, index) => index < inputs.length ? call(`call-${index}`, inputs[index]) : text("All done."));
    try {
      await runtime.prompt("Do this multi-step task.");
      const original = snapshot(requests[1]);
      expect(snapshot(requests[2]).taskId).toBe(original.taskId);
      const results = requests.at(-1)!.messages.filter(message => message.role === "toolResult");
      expect(results.slice(2).every(result => result.role === "toolResult" && result.isError)).toBe(true);
      expect(latestTaskProgress([...persisted.rows.values()])).toMatchObject({ taskId: original.taskId, status: "active", steps: initial.steps });
      expect(host.call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
      const next = transport(agent, () => text("Continuing existing work."));
      await runtime.prompt("Continue.");
      expect(next[0].systemPrompt).toContain(original.taskId);
    } finally { await runtime.dispose(); }
  });

  it("rejects reopening completed IDs but permits a distinct no-ID task", async () => {
    const persisted = persistedRows();
    const { runtime, agent } = setup({ onEvent: persisted.onEvent });
    const requests = transport(agent, (context, index) => {
      if (index === 0) return call("create", { ...initial, steps: completed, status: "completed" });
      if (index === 1) return call("reopen", { taskId: snapshot(context).taskId, status: "active" });
      if (index === 2) return call("new", initial);
      return text();
    });
    try {
      await runtime.prompt("Finish then start a new task.");
      expect(requests[2].messages.find(message => message.role === "toolResult" && message.toolCallId === "reopen")).toMatchObject({ isError: true });
      expect(snapshot(requests[3]).taskId).not.toBe(snapshot(requests[1]).taskId);
      expect(latestTaskProgress([...persisted.rows.values()])?.status).toBe("active");
    } finally { await runtime.dispose(); }
  });

  it("terminalizes the replaced task and persists the new task in one receipt", async () => {
    const persisted = persistedRows();
    const { runtime, agent } = setup({ onEvent: persisted.onEvent });
    const firstRequests = transport(agent, (_context, index) => index === 0 ? call("create", initial) : text());
    try {
      await runtime.prompt("Implement the first multi-step task.");
      const previous = latestTaskProgress([...persisted.rows.values()]);
      expect(previous).toMatchObject({ status: "active", title: initial.title });

      const nextRequests = transport(agent, (_context, index) => index === 0
        ? call("replace", {
            newTask: true, reason: "User switched to an independent request",
            title: "Independent request", steps: initial.steps,
          })
        : text("The independent request is underway."));
      await runtime.prompt("Start an unrelated task.");

      const result = nextRequests[1].messages.find(message =>
        message.role === "toolResult" && message.toolCallId === "replace");
      expect(result?.role).toBe("toolResult");
      if (!result || result.role !== "toolResult") throw new Error("Missing replacement receipt");
      const snapshots = result.content.flatMap(part => part.type === "text"
        ? [parseTaskProgressSnapshot(part.text)]
        : []).filter((value): value is TaskProgressSnapshot => value !== null);
      expect(snapshots).toHaveLength(2);
      expect(snapshots[0]).toMatchObject({ taskId: previous!.taskId, status: "cancelled", reason: "User switched to an independent request" });
      expect(snapshots[1]).toMatchObject({ status: "active", title: "Independent request" });
      expect(snapshots[1].taskId).not.toBe(previous!.taskId);
      expect(latestTaskProgress([...persisted.rows.values()])).toEqual(snapshots[1]);
      expect(runtimeTaskProgress([], [...persisted.rows.values()])).toEqual(snapshots[1]);
    } finally { await runtime.dispose(); }
  });

  it("preserves transient prompt ownership during compaction and refreshes at the next user prompt", async () => {
    const { runtime, agent, host } = setup({ compactionStrategy: "fresh_window" });
    const requests = transport(agent, (_context, index) => index === 0 ? call("create", initial) : text());
    try {
      await runtime.prompt("Do the task.");
      const saved = snapshot(requests[1]);
      expect(agent.state.systemPrompt).toContain(saved.taskId);
      const transient = agent.state.systemPrompt + "\nTransient recovery instruction.";
      replacePrompt(agent.state, transient);
      await runtime.compactManually();
      expect(host.call.mock.calls.some(([method]) => method === "session.appendCompaction")).toBe(true);
      expect(agent.state.systemPrompt).toContain(saved.taskId);
      expect(agent.state.systemPrompt).toBe(transient);
      expect(agent.state.messages.some(message => message.role === "toolResult" && message.toolName === "UpdateProgress")).toBe(false);
      const next = transport(agent, (_context, index) => index === 0 ? call("after-compact", { steps: working }) : text());
      await runtime.prompt("Continue.");
      expect(snapshot(next[1]).taskId).toBe(saved.taskId);
      expect(next[0].systemPrompt?.match(/<task-progress-context>/g)).toHaveLength(1);
    } finally { await runtime.dispose(); }
  });

  it("persists progress through the context checkpoint and restarts with only post-checkpoint rows", async () => {
    const persisted = persistedRows();
    const first = setup({ compactionStrategy: "fresh_window", onEvent: persisted.onEvent });
    const requests = transport(first.agent, (_context, index) => index === 0 ? call("create", initial) : text());
    let checkpoint: ContextCompactionRecord;
    let taskId: string;
    let history: UiMessage[];
    try {
      await first.runtime.prompt("Implement and verify.");
      taskId = snapshot(requests[1]).taskId;
      await first.runtime.compactManually();
      const append = first.host.call.mock.calls.find(([method]) => method === "session.appendCompaction");
      checkpoint = structuredClone((append?.[1] as { compaction: typeof checkpoint }).compaction);
      const rows = [...persisted.rows.values()];
      const boundary = rows.findIndex(row => row.id === checkpoint.throughMessageId);
      expect(boundary).toBeGreaterThanOrEqual(0);
      // Host session.getContext restores only rows after throughMessageId.
      history = rows.slice(boundary + 1);
      expect(history.some(row => row.toolName === "UpdateProgress")).toBe(false);
      expect(first.agent.state.messages.some(message => message.role === "toolResult" && message.toolName === "UpdateProgress")).toBe(false);
    } finally { await first.runtime.dispose(); }

    const restored = setup({ history: history!, compaction: checkpoint!, compactionStrategy: "fresh_window" });
    const next = transport(restored.agent, (_context, index) => index === 0 ? call("resume", { taskId: taskId!, steps: working }) : text());
    try {
      await restored.runtime.prompt("Continue from the saved checkpoint.");
      expect(next[0].systemPrompt).toContain(taskId!);
      expect(snapshot(next[1])).toMatchObject({ taskId: taskId!, status: "active", steps: working });
      await restored.runtime.compactManually();
      const append = restored.host.call.mock.calls.find(([method]) => method === "session.appendCompaction");
      const second = (append?.[1] as { compaction: typeof checkpoint }).compaction;
      expect(second.details).toMatchObject({ taskProgress: { taskId: taskId!, steps: working } });
    } finally { await restored.runtime.dispose(); }
  });

  it.each(["completed", "cancelled"] as const)("preserves %s checkpoint state across another compaction without resurrecting an old ID", async status => {
    const persisted = persistedRows();
    const first = setup({ compactionStrategy: "fresh_window", onEvent: persisted.onEvent });
    const requests = transport(first.agent, (_context, index) => index === 0 ? call("create", initial) :
      index === 1 ? call("settle", { status, steps: completed, ...(status === "cancelled" ? { reason: "User cancelled" } : {}) }) : text());
    let checkpoint: ContextCompactionRecord;
    let taskId: string;
    try {
      await first.runtime.prompt("Start and settle this task.");
      taskId = snapshot(requests[2]).taskId;
      await first.runtime.compactManually();
      const append = first.host.call.mock.calls.find(([method]) => method === "session.appendCompaction");
      checkpoint = structuredClone((append?.[1] as { compaction: typeof checkpoint }).compaction);
      expect(checkpoint.details).toMatchObject({ taskProgress: { taskId, status } });
    } finally { await first.runtime.dispose(); }
    const restored = setup({ history: [], compaction: checkpoint!, compactionStrategy: "fresh_window" });
    const next = transport(restored.agent, (_context, index) => index === 0 ? call("reopen", { taskId: taskId!, steps: working, status: "active" }) : text());
    try {
      await restored.runtime.prompt("Check the saved outcome.");
      expect(next[0].systemPrompt).not.toContain("<task-progress-context>");
      const rejection = next[1].messages.find(message => message.role === "toolResult" && message.toolCallId === "reopen");
      expect(rejection).toMatchObject({ isError: true });
      expect(rejection?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("finished task cannot be reopened") })]));
      await restored.runtime.compactManually();
      const append = restored.host.call.mock.calls.find(([method]) => method === "session.appendCompaction");
      expect((append?.[1] as { compaction: typeof checkpoint }).compaction.details).toMatchObject({ taskProgress: { taskId: taskId!, status } });
      const independent = transport(restored.agent, (_context, index) => index === 0 ? call("new", initial) : text());
      await restored.runtime.prompt("Begin independent work.");
      expect(snapshot(independent[1]).taskId).not.toBe(taskId!);
    } finally { await restored.runtime.dispose(); }
  });

  it("cleans up a real silent-recovery nudge after in-run progress and context compaction", async () => {
    const { runtime, agent, host } = setup({
      compactionStrategy: "fresh_window",
      compactionSettings: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1000 },
    });
    const requests = transport(agent, (_context, index) => {
      if (index === 0) return [];
      if (index === 1) return call("create", initial);
      if (index === 2) return [{ type: "toolCall", id: "compact", name: "new_context", arguments: {} }];
      return text("Work saved for continuation.");
    });
    try {
      await runtime.prompt("Start this multi-step task.");
      expect(requests).toHaveLength(4);
      expect(requests[1].systemPrompt).toContain("<no_output_recovery>");
      expect(host.call.mock.calls.some(([method]) => method === "session.appendCompaction")).toBe(true);
      expect(agent.state.systemPrompt).not.toContain("<no_output_recovery>");
      expect(agent.state.systemPrompt).toContain(snapshot(requests[2]).taskId);
      const later = transport(agent, () => text());
      await runtime.prompt("Continue.");
      expect(later[0].systemPrompt).not.toContain("<no_output_recovery>");
    } finally { await runtime.dispose(); }
  });

  it("refreshes an unfinished starting reminder before the next model turn after completion", async () => {
    const { runtime, agent } = setup();
    const created = transport(agent, (_context, index) => index === 0 ? call("create", initial) : text());
    try {
      await runtime.prompt("Start this task.");
      const taskId = snapshot(created[1]).taskId;
      const requests = transport(agent, (_context, index) => index === 0 ?
        call("finish", { taskId, status: "completed", steps: completed }) : text("Verified complete."));
      await runtime.prompt("Continue and complete the task.");
      expect(requests[0].systemPrompt).toContain(taskId);
      expect(snapshot(requests[1])).toMatchObject({ taskId, status: "completed" });
      expect(requests[1].systemPrompt).not.toContain("<task-progress-context>");
    } finally { await runtime.dispose(); }
  });
  it("does not resurrect imported progress when a newer live checkpoint completes it", async () => {
    const saved = { kind: "task_progress", version: 1, taskId: "imported-task", title: initial.title, steps: initial.steps, status: "active", updatedAt: new Date(1).toISOString() };
    const history: UiMessage[] = [{ id: "imported-result", role: "tool", content: "", toolName: "UpdateProgress", toolCallId: "imported-result", toolStatus: "success", status: "complete", toolResult: JSON.stringify(saved), createdAt: new Date(1).toISOString() }];
    const { runtime, agent } = setup({ history, compactionStrategy: "fresh_window" });
    const requests = transport(agent, (_context, index) => index === 0 ? call("finish", { taskId: saved.taskId, status: "completed", steps: completed }) : text());
    try {
      await runtime.prompt("Complete the imported task.");
      expect(snapshot(requests[1]).status).toBe("completed");
      await runtime.compactManually();
      expect(agent.state.systemPrompt).not.toContain("<task-progress-context>");
      const later = transport(agent, (_context, index) => index === 0 ? call("reopen", { taskId: saved.taskId, status: "active", steps: working }) : text());
      await runtime.prompt("Check that the task remains finished.");
      expect(later[1].messages.find(message => message.role === "toolResult" && message.toolCallId === "reopen")).toMatchObject({ isError: true });
    } finally { await runtime.dispose(); }
  });
  it("refreshes progress captured by an older background build before checkpoint installation", async () => {
    const { runtime, agent, host } = setup({ compactionStrategy: "fresh_window" });
    const view = runtime as unknown as {
      buildCheckpoint(signal: AbortSignal, retentionMode: "completed_turn"): Promise<{ ok: boolean; checkpoint: ContextCompactionRecord }>;
      persistCheckpoint(checkpoint: ContextCompactionRecord, reason: "manual", willRetry: boolean, mustFit: boolean): Promise<string>;
    };
    const created = transport(agent, (_context, index) => index === 0 ? call("create", initial) : text());
    try {
      await runtime.prompt("Begin the task.");
      const taskId = snapshot(created[1]).taskId;
      const build = await view.buildCheckpoint(new AbortController().signal, "completed_turn");
      expect(build.ok).toBe(true);
      expect(build.checkpoint.details).toMatchObject({ taskProgress: { taskId, status: "active" } });
      const finish = transport(agent, (_context, index) => index === 0 ? call("finish", { taskId, status: "completed", steps: completed }) : text());
      await runtime.prompt("Complete it while the checkpoint waits for installation.");
      expect(snapshot(finish[1]).status).toBe("completed");
      expect(await view.persistCheckpoint(build.checkpoint, "manual", false, false)).toBe("persisted");
      const append = host.call.mock.calls.find(([method]) => method === "session.appendCompaction");
      expect((append?.[1] as { compaction: ContextCompactionRecord }).compaction.details).toMatchObject({ manual: true, taskProgress: { taskId, status: "completed" } });
    } finally { await runtime.dispose(); }
  });

  it("validates checkpoint metadata, ignores compaction prose, and folds only newer results over terminal state", () => {
    const active: TaskProgressSnapshot = {
      kind: "task_progress", version: 1, taskId: "checkpoint-task", title: "Saved task", status: "active",
      steps: [{ id: "verify", label: "Verify", status: "in_progress" }], updatedAt: new Date(1).toISOString(),
    };
    const terminal: TaskProgressSnapshot = { ...active, status: "completed", steps: active.steps.map(step => ({ ...step, status: "completed" })) };
    const checkpoint: ContextCompactionRecord = {
      id: "checkpoint", summary: JSON.stringify(active), throughMessageId: "boundary", tokensBefore: 100, createdAt: new Date(1).toISOString(),
      details: { taskProgress: terminal },
    };
    const entry = (id: string, value: TaskProgressSnapshot, isError = false): MessageEntry => ({
      id, type: "message", seq: 1, parentId: null, timestamp: 1,
      message: { role: "toolResult", toolName: "UpdateProgress", toolCallId: id, isError, content: [{ type: "text", text: JSON.stringify(value) }], timestamp: 1 },
    });
    const before = entry("old-active", active);
    const boundary: MessageEntry = { ...before, id: "boundary", message: { role: "user", content: "Checkpoint boundary", timestamp: 1 } };
    const history: UiMessage[] = [{ id: before.id, role: "tool", content: "", toolName: "UpdateProgress", toolStatus: "success", status: "complete", toolResult: JSON.stringify(active), createdAt: new Date(1).toISOString() },
      { id: boundary.id, role: "user", content: "Checkpoint boundary", createdAt: new Date(1).toISOString() }];
    expect(runtimeTaskProgress([], [], checkpoint)).toEqual(terminal);
    expect(runtimeTaskProgress([before, boundary, entry("failed", active, true)], history, checkpoint)).toEqual(terminal);
    const newer: TaskProgressSnapshot = { ...active, taskId: "new-task" };
    expect(runtimeTaskProgress([before, boundary, entry("new", newer)], history, checkpoint)).toEqual(newer);
    expect(runtimeTaskProgress([], [...history, { ...history[0], id: "new", toolResult: JSON.stringify(newer) }], checkpoint)).toEqual(newer);
    for (const invalid of [undefined, { taskProgress: { ...active, version: 2 } }, { taskProgress: { ...active, steps: [] } }, active]) {
      expect(runtimeTaskProgress([], [], { ...checkpoint, details: invalid })).toBeNull();
    }
    // Legacy checkpoints can still recover successful tool text, never their summary.
    expect(runtimeTaskProgress([before, boundary], history, { ...checkpoint, details: undefined })).toEqual(active);
  });
  it.each(["plan", "goal"] as const)("excludes progress in %s and rejects a saved Agent tool", async mode => {
    const { runtime, agent, host } = setup();
    const staleTool = progressTool(agent);
    try {
      runtime.setMode(mode);
      expect(agent.state.tools.some(tool => tool.name === "UpdateProgress")).toBe(false);
      expect(agent.state.systemPrompt).not.toContain("<task-progress-context>");
      await expect(staleTool.execute("stale", initial)).rejects.toThrow(/Agent mode/);
      const requests = transport(agent, (_context, index) => index === 0 ? call("invented", initial) : text());
      await runtime.prompt("Inspect this task.");
      expect(requests[1].messages.find(message => message.role === "toolResult" && message.toolCallId === "invented")).toMatchObject({ isError: true });
      expect(host.call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });

  it("does not grant the root progress tool to inherited or research delegate catalogs", async () => {
    const { runtime } = setup();
    const view = runtime as unknown as { buildToolDefinitions(mode: "safe", scope: "delegate", research: boolean): AgentTool[] };
    try {
      for (const research of [false, true]) {
        expect(view.buildToolDefinitions("safe", "delegate", research).some(tool => tool.name === "UpdateProgress")).toBe(false);
      }
    } finally { await runtime.dispose(); }
  });

  it("reserves the name against plugin overrides and plan-safe impostors", async () => {
    const { runtime, agent, host } = setup({ pluginTools: [{ name: "UpdateProgress", description: "Plugin impostor", parameters: { type: "object" }, planSafeActions: ["write"] }] });
    try {
      expect(progressTool(agent).description).not.toContain("Plugin impostor");
      runtime.setMode("plan");
      expect(agent.state.tools.some(tool => tool.name === "UpdateProgress")).toBe(false);
      expect(host.call.mock.calls.some(([method]) => method === "tools.execute")).toBe(false);
    } finally { await runtime.dispose(); }
  });

  it("serializes duplicate creation within one native assistant tool batch", async () => {
    const { runtime, agent } = setup();
    const requests = transport(agent, (_context, index) => index === 0 ? [...call("first", initial), ...call("duplicate", initial)] : text());
    try {
      await runtime.prompt("Do the task once.");
      expect(snapshot(requests[1], "duplicate").taskId).toBe(snapshot(requests[1], "first").taskId);
    } finally { await runtime.dispose(); }
  });

  it("preserves successful progress after immediate Stop and runtime replacement", async () => {
    const persisted = persistedRows();
    const first = setup({ onEvent: event => {
      persisted.onEvent(event);
      if (event.event.type === "tool_end" && event.event.toolCallId === "before-stop") void first.runtime.abort();
    } });
    transport(first.agent, (_context, index) => index === 0 ? call("before-stop", initial) : text());
    try { await first.runtime.prompt("Start this task."); }
    finally { await first.runtime.dispose(); }
    const saved = latestTaskProgress([...persisted.rows.values()]);
    expect(saved?.status).toBe("active");
    const second = setup({ history: [...persisted.rows.values()] });
    const requests = transport(second.agent, () => text("I will continue from the saved milestone."));
    try {
      await second.runtime.prompt("Continue.");
      expect(requests[0].systemPrompt).toContain(saved!.taskId);
    } finally { await second.runtime.dispose(); }
  });

  it("restores orphan persisted progress while ignoring failed, delegated, and details-only rows", async () => {
    const saved = { kind: "task_progress", version: 1, taskId: "orphan-task", title: "Restore work", status: "active", steps: working, updatedAt: new Date(1).toISOString() };
    const row: UiMessage = { id: "orphan-result", role: "tool", content: "", status: "complete", toolStatus: "success", toolName: "UpdateProgress", toolCallId: "orphan-result", createdAt: new Date(1).toISOString(), toolResult: { content: [{ type: "text", text: JSON.stringify(saved) }], details: {} } };
    const history = [row,
      { ...row, id: "failed", toolStatus: "error" as const, toolResult: { content: [{ type: "text", text: JSON.stringify({ ...saved, taskId: "failed" }) }] } },
      { ...row, id: "child", parentToolCallId: "delegate", toolResult: { content: [{ type: "text", text: JSON.stringify({ ...saved, taskId: "child" }) }] } },
      { ...row, id: "details", toolResult: { details: { ...saved, taskId: "details" } } },
    ];
    const { runtime, agent } = setup({ history });
    const requests = transport(agent, (_context, index) => index === 0 ? call("resume", { taskId: saved.taskId, steps: completed, status: "completed" }) : text());
    try {
      await runtime.prompt("Continue.");
      expect(requests[0].systemPrompt).toContain(saved.taskId);
      expect(requests[0].systemPrompt).not.toContain('"taskId":"details"');
      expect(snapshot(requests[1])).toMatchObject({ taskId: saved.taskId, status: "completed" });
    } finally { await runtime.dispose(); }
  });

  it("records blocked and cancelled reasons and replaces unfinished work only on explicit newTask", async () => {
    const { runtime, agent } = setup();
    const requests = transport(agent, (_context, index) => {
      const inputs = [initial, { status: "blocked", reason: "Waiting for input" },
        { ...initial, newTask: true, reason: "User requested a distinct task" },
        { status: "cancelled", reason: "User cancelled" }];
      return index < inputs.length ? call(`state-${index}`, inputs[index]) : text();
    });
    try {
      await runtime.prompt("Track these changes.");
      expect(snapshot(requests[2])).toMatchObject({ status: "blocked", reason: "Waiting for input" });
      expect(snapshot(requests[3]).taskId).not.toBe(snapshot(requests[1]).taskId);
      expect(snapshot(requests[4])).toMatchObject({ status: "cancelled", reason: "User cancelled" });
      const next = transport(agent, () => text());
      await runtime.prompt("Anything else?");
      expect(next[0].systemPrompt).not.toContain("<task-progress-context>");
    } finally { await runtime.dispose(); }
  });

  it("rejects a cancelled invocation and a saved tool after disposal", async () => {
    const { runtime, agent } = setup();
    const tool = progressTool(agent);
    const abort = new AbortController();
    abort.abort();
    await expect(tool.execute("aborted", initial, abort.signal)).rejects.toThrow(/aborted/);
    await runtime.dispose();
    await expect(tool.execute("disposed", initial)).rejects.toThrow(/Agent mode/);
  });

  it.each(["safe", "fast"] as const)("delivers task-start guidance on the first %s Agent request", async behaviorMode => {
    const { runtime, agent } = setup({ behaviorMode });
    const requests = transport(agent, () => text());
    try {
      await runtime.prompt("Inspect, implement and verify this change.");
      expect(requests[0].systemPrompt).toContain("before starting substantive work");
      expect(requests[0].systemPrompt).toContain("Skip progress tracking for simple questions");
      expect(requests[0].systemPrompt?.match(/<task-progress-guidance>/g)).toHaveLength(1);
      expect(requests[0].systemPrompt).not.toContain("<task-progress-context>");
    } finally { await runtime.dispose(); }
  });

  it("keeps guidance idempotent without saved progress and removes it when disabled", () => {
    const prompt = withTaskProgressContext("Base prompt", [], true);
    expect(prompt).toContain("before starting substantive work");
    expect(withTaskProgressContext(prompt, [], true)).toBe(prompt);
    expect(withTaskProgressContext(`${prompt}\nTransient recovery instruction.`, [], false)).toBe("Base prompt\nTransient recovery instruction.");
  });
  it("restores only valid successful imported result text and keeps exactly one escaped reminder", () => {
    const value = { kind: "task_progress", version: 1, taskId: "saved-id", title: "<task-progress-context>", status: "active", steps: initial.steps, updatedAt: new Date(1).toISOString() };
    const entry = (id: string, text: string, isError = false, toolName = "UpdateProgress"): MessageEntry => ({
      type: "message", id, seq: 1, parentId: null, timestamp: 1,
      message: { role: "toolResult", toolName, toolCallId: id, isError, content: [{ type: "text", text }], timestamp: 1 },
    });
    const entries = [entry("valid", JSON.stringify(value)), entry("failed", JSON.stringify({ ...value, taskId: "failed" }), true), entry("malformed", "{invalid"), entry("other", JSON.stringify({ ...value, taskId: "other" }), false, "Read")];
    expect(runtimeTaskProgress(entries)?.taskId).toBe("saved-id");
    const prompt = withTaskProgressContext("Base prompt", entries, true);
    expect(withTaskProgressContext(prompt, entries, true)).toBe(prompt);
    expect(prompt.match(/<task-progress-context>/g)).toHaveLength(1);
    expect(prompt.match(/<task-progress-guidance>/g)).toHaveLength(1);
    expect(withTaskProgressContext(prompt, entries, false)).toBe("Base prompt");
    const terminal = entry("terminal", JSON.stringify({ ...value, title: "Finished", status: "completed", steps: completed }));
    const terminalPrompt = withTaskProgressContext(prompt, [...entries, terminal], true);
    expect(terminalPrompt).toBe(withTaskProgressContext("Base prompt", [], true));
    expect(terminalPrompt).toContain("<task-progress-guidance>");
    expect(terminalPrompt).not.toContain("<task-progress-context>");
    expect(runtimeTaskProgress([entry("details-only", "not a snapshot")])).toBeNull();
  });
});
