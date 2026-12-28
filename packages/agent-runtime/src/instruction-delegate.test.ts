import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Models } from "@earendil-works/pi-ai";
import { genericModelConfig } from "./model-capabilities.js";
import { REQUEST_REDUCTION_SUMMARY_MARKER } from "./request-context-reduction.js";
import { DesktopAgentRuntime } from "./runtime.js";

const transport = vi.hoisted(() => ({
  stream: undefined as Models["streamSimple"] | undefined,
  payloads: [] as Array<{ messages: unknown[] }>,
}));
beforeEach(() => { transport.payloads.length = 0; });
vi.mock("./subagent-model-binding.js", async (original) => {
  const actual = await original<typeof import("./subagent-model-binding.js")>();
  return { ...actual, subagentModelBinding: (...args: Parameters<typeof actual.subagentModelBinding>) => {
    const binding = actual.subagentModelBinding(...args);
    // Keep requestOptions/review hooks and provider serialization in the real binding.
    installPayloadTransport(binding.models);
    binding.models.streamSimple = (...streamArgs) => {
      if (!transport.stream) throw new Error("The controlled delegate transport was not installed");
      return transport.stream(...streamArgs);
    };
    return binding;
  } };
});

function installPayloadTransport(models: { streamSimple: NonNullable<Agent["streamFunction"]> }): void {
  const serialize = models.streamSimple.bind(models);
  let driver = models.streamSimple;
  Object.defineProperty(models, "streamSimple", {
    configurable: true,
    get: () => (model: Parameters<typeof driver>[0], context: Parameters<typeof driver>[1], options: Parameters<typeof driver>[2]) => serialize(model, context, {
      ...options,
      apiKey: "fixture-only",
      // Mock only the network edge: onPayload sees the adapter's actual wire payload.
      fetch: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as { messages: unknown[] };
        transport.payloads.push(payload);
        const message = await (await driver(model, context, { ...options, onPayload: undefined })).result();
        const toolCalls = message.content.flatMap((block, index) => block.type === "toolCall" ? [{
          index, id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.arguments) },
        }] : []);
        const delta = { role: "assistant", content: message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join(""),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
        return new Response(`data: ${JSON.stringify({ id: "fixture", model: model.id, choices: [{ index: 0, delta,
          finish_reason: message.stopReason === "toolUse" ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
      },
    }),
    set: (next: typeof driver) => { driver = next; },
  });
}

function response(content: AssistantMessage["content"], stopReason: "stop" | "toolUse") {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: "assistant", content, api: "openai-completions", provider: "fixture", model: "fixture",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: Date.now() };
  stream.push({ type: "done", reason: stopReason, message });
  stream.end();
  return stream;
}

describe("delegate instruction visibility through the real Task loop", () => {
  it("reviews a discovered chain and rechecks retained receipts on resume before unchanged Writes", async () => {
    const chain = { entries: [{ source: "external/AGENTS.md", content: "DELEGATE MUST REVIEW THIS CHAIN BEFORE WRITING" }] };
    const contexts: Context[] = [];
    const executions: unknown[] = [];
    const args = { path: "/external/repo/new.ts", content: "exact delegated source\n" };
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "project.instructions.resolve") return (params as { path: string }).path === "/other/rules.txt" ? { entries: [] } : chain;
      if (method === "tools.execute") executions.push({ params, context: JSON.stringify(contexts.at(-1)) });
      return { ok: true, content: "done" };
    });
    const runtime = new DesktopAgentRuntime({
      host: { call: call as never }, sessionId: "delegate-session", mode: "agent", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture",
        apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      scratchDir: "/scratch/delegate-session", onEvent() {},
      subagents: [{ name: "fixer", description: "Apply the scoped edit", tools: ["Write"], prompt: "Perform the authorized source edit.", source: "builtin" }],
    });
    const internal = runtime as unknown as { toolCatalog: Map<string, AgentTool> };
    transport.stream = (_model, context) => {
      contexts.push({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) });
      return contexts.length <= 2 || contexts.length === 4
        ? response([{ type: "toolCall", id: `delegate-write-${contexts.length}`, name: "Write", arguments: args }], "toolUse")
        : response([{ type: "text", text: "Applied the authorized edit after reviewing its rules." }], "stop");
    };
    try {
      const started = await internal.toolCatalog.get("Task")!.execute("delegate-task", { agent: "fixer", task: "Write the authorized external source file." });
      expect(started.details).toMatchObject({ status: "running" });
      const finished = await internal.toolCatalog.get("TaskWait")!.execute("delegate-wait", {});
      expect(finished.details).toMatchObject({ status: "completed", delegations: [expect.objectContaining({ status: "completed" })] });
      expect(contexts, JSON.stringify({ started, finished })).toHaveLength(3);
      expect(JSON.stringify(contexts[0])).not.toContain(chain.entries[0].content);
      expect(JSON.stringify(contexts[1])).toContain(chain.entries[0].content);
      expect(transport.payloads[1].messages).toContainEqual(expect.objectContaining({
        role: "tool", tool_call_id: "delegate-write-1", content: expect.stringContaining(chain.entries[0].content),
      }));
      expect(contexts[1].messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "delegate-write-1", isError: true }));
      expect(executions).toEqual([{ params: expect.objectContaining({ sessionId: "delegate-session", toolCallId: "delegate-write-2", toolName: "Write", args }), context: expect.stringContaining(chain.entries[0].content) }]);
      await internal.toolCatalog.get("Read")!.execute("clear-parent-chain", { path: "/other/rules.txt" });
      const resume = (started.details as { delegationId: string }).delegationId;
      const resumed = await internal.toolCatalog.get("Task")!.execute("resume-task", { agent: "fixer", task: "Continue the same authorized edit.", resume });
      expect(resumed.details).toMatchObject({ status: "running", resumedFrom: resume });
      await internal.toolCatalog.get("TaskWait")!.execute("resume-wait", {});
      expect(contexts).toHaveLength(5);
      expect(contexts[3].systemPrompt).not.toContain(chain.entries[0].content);
      expect(contexts[3].messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "delegate-write-1", isError: true }));
      expect(executions).toHaveLength(3); // first Write, clearing Read, resumed Write
      expect(executions.at(-1)).toMatchObject({ params: { toolName: "Write", toolCallId: "delegate-write-4", args } });
    } finally { await runtime.dispose(); transport.stream = undefined; }
  });

  it("keeps the resumed delegate's Bash review receipt intact under request reduction", async () => {
    const rules = "Review the worktree before running commands.\n".repeat(60).trim();
    const args = { command: "git -C /external/repo status --short" };
    const shells: unknown[] = [];
    const call = async (method: string, params: unknown) => {
      if (method === "project.instructions.resolve") return { entries: (params as { path: string }).path === "/external/repo"
        ? [{ source: "external/AGENTS.md", content: rules }] : [] };
      if (method === "tools.execute") {
        const { toolName } = params as { toolName: string };
        // Keep the retained Read near the reduction threshold, below hard compaction.
        if (toolName === "Read") return { ok: true, content: "history ".repeat(2_500) };
        if (toolName === "Bash") shells.push(params);
      }
      return { ok: true, content: "done" };
    };
    const runtime = new DesktopAgentRuntime({
      host: { call: call as never }, sessionId: "pressured-child", mode: "agent", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture",
        apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
        modelConfig: { ...genericModelConfig("fixture", "https://fixture.invalid/v1"), contextWindow: 16_000, maxTokens: 2_000 } },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      scratchDir: "/scratch/pressured-child", onEvent() {},
      subagents: [{ name: "fixer", description: "Inspect source", tools: ["Read", "Bash"], prompt: "Inspect the authorized target.", source: "builtin" }],
    });
    const { toolCatalog } = runtime as unknown as { toolCatalog: Map<string, AgentTool> };
    let turn = 0;
    transport.stream = () => {
      turn++;
      if (turn === 1) return response([{ type: "toolCall", id: "history", name: "Read", arguments: { path: "/scratch/history" } }], "toolUse");
      if (turn === 3 || turn === 4) return response([{ type: "toolCall", id: `shell-${turn}`, name: "Bash", arguments: args }], "toolUse");
      return response([{ type: "text", text: "Inspection finished." }], "stop");
    };
    try {
      const started = await toolCatalog.get("Task")!.execute("start", { agent: "fixer", task: "Read the prior report." });
      await toolCatalog.get("TaskWait")!.execute("wait", {});
      const resume = (started.details as { delegationId: string }).delegationId;
      const resumed = await toolCatalog.get("Task")!.execute("resume", { agent: "fixer", task: "Check the worktree status.", resume });
      expect(resumed.details).toMatchObject({ resumedFrom: resume });
      await toolCatalog.get("TaskWait")!.execute("finish", {});
      const retry = transport.payloads[3].messages;
      expect(retry).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "history", content: expect.stringContaining(REQUEST_REDUCTION_SUMMARY_MARKER) }));
      expect(retry).toContainEqual(expect.objectContaining({ role: "tool", tool_call_id: "shell-3", content: expect.stringContaining(rules) }));
      expect(shells).toEqual([expect.objectContaining({ toolCallId: "shell-4", args })]);
    } finally { await runtime.dispose(); transport.stream = undefined; }
  });

  it.each([false, true])("isolates same-id parent/delegate calls (parent reviewed=%s)", async (parentReviewed) => {
    const chain = { entries: [{ source: "AGENTS.md", content: "RULE R MUST BE REVIEWED BY THIS ACTOR" }] };
    const args = { path: "/external/R/new.ts", content: "unchanged parent source" };
    let allowChild!: () => void;
    let held!: () => void;
    let release!: () => void;
    const childMayStart = new Promise<void>((resolve) => { allowChild = resolve; });
    const childHeld = new Promise<void>((resolve) => { held = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const parentContexts: Context[] = [];
    const childContexts: Context[] = [];
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method === "project.instructions.resolve") {
        if ((params as { path: string }).path.endsWith("hold.ts")) { held(); await released; }
        return chain;
      }
      return { ok: true, content: "done" };
    });
    const runtime = new DesktopAgentRuntime({
      host: { call: call as never }, sessionId: "collision", mode: "agent", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture",
        apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      scratchDir: "/scratch/collision", onEvent() {}, projectInstructions: parentReviewed ? chain : undefined,
      subagents: [{ name: "fixer", description: "Inspect the scoped source", tools: ["Read", "Write"], permission: "auto", prompt: "Work independently.", source: "builtin" }],
    });
    const internal = runtime as unknown as { agent: Agent; models: { streamSimple: NonNullable<Agent["streamFunction"]> } };
    installPayloadTransport(internal.models);
    const delayed = (ready: Promise<void>, content: AssistantMessage["content"]) => {
      const stream = createAssistantMessageEventStream();
      void ready.then(async () => { for await (const event of response(content, "toolUse")) stream.push(event); stream.end(); });
      return stream;
    };
    transport.stream = (_model, context) => {
      childContexts.push({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) });
      if (childContexts.length === 1) return delayed(childMayStart, [{ type: "toolCall", id: "child-review", name: "Write", arguments: args }]);
      if (childContexts.length === 2) return response([{ type: "toolCall", id: "call_0", name: "Read", arguments: { path: "/external/R/hold.ts" } }], "toolUse");
      return response([{ type: "text", text: "Child completed its read." }], "stop");
    };
    internal.models.streamSimple = (_model, context) => {
      parentContexts.push({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) });
      if (parentContexts.length === 1) return response([{ type: "toolCall", id: "start-child", name: "Task", arguments: { agent: "fixer", task: "Inspect the authorized source." } }], "toolUse");
      if (parentContexts.length === 2) { allowChild(); return delayed(childHeld, [{ type: "toolCall", id: "call_0", name: "Write", arguments: args }]); }
      release();
      return response([{ type: "text", text: "Parent stopped after the review response." }], "stop");
    };
    try {
      await runtime.prompt("Delegate inspection while independently preparing the authorized change.");
      if (!parentReviewed) expect(JSON.stringify(parentContexts[1])).not.toContain(chain.entries[0].content);
      expect(JSON.stringify(childContexts[1])).toContain(chain.entries[0].content);
      expect(childContexts.at(-1)?.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "call_0", toolName: "Read", isError: false }));
      // Both providers emit raw call_0; the shared identity owner normalizes the parent's later call.
      const parentWrites = internal.agent.state.messages.flatMap((message) => message.role === "assistant"
        ? message.content.flatMap((block) => block.type === "toolCall" && block.name === "Write" ? [block] : []) : []);
      expect(parentWrites).toHaveLength(1);
      const parentCall = parentWrites[0]!;
      expect(parentCall).toMatchObject({ arguments: args });
      expect(parentCall.id).not.toBe("call_0");
      const parentResults = internal.agent.state.messages.filter((message) => message.role === "toolResult" && message.toolCallId === parentCall.id);
      expect(parentResults).toHaveLength(1);
      expect(parentResults[0]).toMatchObject({ role: "toolResult", toolCallId: parentCall.id, toolName: "Write", isError: !parentReviewed });
      const writes = call.mock.calls.filter(([method, params]) => method === "tools.execute" && (params as { toolName?: string }).toolName === "Write");
      expect(writes).toHaveLength(parentReviewed ? 2 : 0);
      if (parentReviewed) {
        const parent = writes.find(([, params]) => (params as { toolCallId?: string }).toolCallId === parentCall.id)?.[1];
        expect(parent).toMatchObject({ args });
        expect(parent).not.toHaveProperty("permissionScope");
      } else {
        expect(parentResults[0]).toMatchObject({ details: { errorCode: "INSTRUCTIONS_REVIEW_REQUIRED" } });
      }
    } finally { allowChild(); release(); await runtime.dispose(); transport.stream = undefined; }
  });

  it("keeps delegate target rules out of the parent's next request and future delegates", async () => {
    const parentRules = { entries: [{ source: "parent/AGENTS.md", content: "PARENT REPOSITORY RULES" }] };
    const childRules = { entries: [{ source: "child/AGENTS.md", content: "CHILD REPOSITORY RULES" }] };
    const contexts: Context[] = [];
    const parentContexts: Context[] = [];
    const call = vi.fn(async (method: string, _params: unknown) => method === "project.instructions.resolve" ? childRules : { ok: true, content: "done" });
    const runtime = new DesktopAgentRuntime({
      host: { call: call as never }, sessionId: "scope", mode: "agent", thinkingLevel: "off", projectInstructions: parentRules,
      provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true }, scratchDir: "/scratch/scope", onEvent() {},
      subagents: [{ name: "fixer", description: "Inspect source", tools: ["Read", "Bash"], prompt: "Inspect the authorized target.", source: "builtin" }],
    });
    const internal = runtime as unknown as { toolCatalog: Map<string, AgentTool>; models: { streamSimple: NonNullable<Agent["streamFunction"]> } };
    installPayloadTransport(internal.models);
    transport.stream = (_model, context) => {
      contexts.push({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) });
      if (contexts.length === 1) return response([{ type: "toolCall", id: "child-read", name: "Read", arguments: { path: "/child/repo/file.ts" } }], "toolUse");
      if (contexts.length <= 3) return response([{ type: "toolCall", id: "child-shell-" + contexts.length, name: "Bash", arguments: { command: "echo authorized" } }], "toolUse");
      return response([{ type: "text", text: "Inspection finished." }], "stop");
    };
    internal.models.streamSimple = (_model, context) => { parentContexts.push({ systemPrompt: getCurrentSystemPrompt(context.messages), messages: structuredClone(context.messages) }); return response([{ type: "text", text: "Parent continued." }], "stop"); };
    try {
      await internal.toolCatalog.get("Task")!.execute("scope-task", { agent: "fixer", task: "Inspect the child repository." });
      await internal.toolCatalog.get("TaskWait")!.execute("scope-wait", {});
      await runtime.prompt("Continue in the parent repository.");
      expect(parentContexts[0].systemPrompt).toContain(parentRules.entries[0].content);
      expect(parentContexts[0].systemPrompt).not.toContain(childRules.entries[0].content);
      expect(contexts[2].messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "child-shell-2", isError: true }));
      const shells = call.mock.calls.filter(([method, params]) => method === "tools.execute" && (params as { toolName?: string }).toolName === "Bash");
      expect(shells).toHaveLength(1);
      await internal.toolCatalog.get("Task")!.execute("unrelated-task", { agent: "fixer", task: "Inspect a different target." });
      await internal.toolCatalog.get("TaskWait")!.execute("unrelated-wait", {});
      expect(contexts.at(-1)?.systemPrompt).toContain(parentRules.entries[0].content);
      expect(contexts.at(-1)?.systemPrompt).not.toContain(childRules.entries[0].content);
    } finally { await runtime.dispose(); transport.stream = undefined; }
  });

  it("TaskStop cancels only its pending instruction approval and ignores the late response", async () => {
    const pending = new Map<string, { path: string; resolve: (value: { entries: [] }) => void }>();
    const cancelled: string[] = [];
    let bothReady!: () => void;
    const ready = new Promise<void>((resolve) => { bothReady = resolve; });
    const call = vi.fn(async (method: string, params: unknown) => {
      const request = params as { requestId: string; path: string };
      if (method === "project.instructions.resolve") return new Promise<{ entries: [] }>((resolve) => {
        pending.set(request.requestId, { path: request.path, resolve });
        if (call.mock.calls.filter(([method]) => method === "project.instructions.resolve").length === 2) bothReady();
      });
      if (method === "project.instructions.cancel") { cancelled.push(request.requestId); return { cancelled: pending.delete(request.requestId) }; }
      return { ok: true, content: "done" };
    });
    const runtime = new DesktopAgentRuntime({
      host: { call: call as never }, sessionId: "cancel-child", mode: "agent", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", baseUrl: "https://fixture.invalid/v1", modelId: "fixture", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true }, scratchDir: "/scratch/cancel-child", onEvent() {},
      subagents: [{ name: "fixer", description: "Inspect source", tools: ["Read"], prompt: "Inspect the authorized target.", source: "builtin" }],
    });
    const internal = runtime as unknown as { toolCatalog: Map<string, AgentTool>; agent: Agent };
    transport.stream = (_model, context) => {
      const user = context.messages.find((message) => message.role === "user");
      const side = JSON.stringify(user).includes("left") ? "left" : "right";
      return context.messages.some((message) => message.role === "toolResult")
        ? response([{ type: "text", text: "Inspection finished." }], "stop")
        : response([{ type: "toolCall", id: "read-" + side, name: "Read", arguments: { path: "/external/" + side + "/file.ts" } }], "toolUse");
    };
    try {
      const left = await internal.toolCatalog.get("Task")!.execute("start-left", { agent: "fixer", task: "Inspect left." });
      await internal.toolCatalog.get("Task")!.execute("start-right", { agent: "fixer", task: "Inspect right." });
      await ready;
      const requests = call.mock.calls.filter(([method]) => method === "project.instructions.resolve").map(([, params]) => params as { requestId: string; path: string });
      expect(requests.every((request) => typeof request.requestId === "string" && request.requestId.length > 20)).toBe(true);
      expect(new Set(requests.map((request) => request.requestId)).size).toBe(2);
      const leftRequest = requests.find((request) => request.path.includes("/left/"))!;
      const late = pending.get(leftRequest.requestId)!;
      await internal.toolCatalog.get("TaskStop")!.execute("stop-left", { delegationIds: [(left.details as { delegationId: string }).delegationId] });
      expect(cancelled).toEqual([leftRequest.requestId]);
      expect(pending.size).toBe(1);
      late.resolve({ entries: [] });
      pending.values().next().value!.resolve({ entries: [] });
      await internal.toolCatalog.get("TaskWait")!.execute("wait-right", {});
      const executed = call.mock.calls.filter(([method]) => method === "tools.execute");
      expect(executed).toHaveLength(1);
      expect(executed[0][1]).toMatchObject({ toolCallId: "read-right" });
      expect(call.mock.calls.filter(([method]) => method === "project.instructions.cancel")).toEqual([["project.instructions.cancel", { sessionId: "cancel-child", requestId: leftRequest.requestId }]]);
    } finally { for (const request of pending.values()) request.resolve({ entries: [] }); await runtime.dispose(); transport.stream = undefined; }
  });
});
