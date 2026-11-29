import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { DesktopAgentRuntime } from "./runtime.js";

const transport = vi.hoisted(() => ({ stream: undefined as NonNullable<Agent["streamFunction"]> | undefined }));
vi.mock("./subagent-model-binding.js", async (original) => {
  const actual = await original<typeof import("./subagent-model-binding.js")>();
  return { ...actual, subagentModelBinding: (...args: Parameters<typeof actual.subagentModelBinding>) => ({
    ...actual.subagentModelBinding(...args),
    streamFn: ((...streamArgs) => {
      if (!transport.stream) throw new Error("The controlled delegate transport was not installed");
      return transport.stream(...streamArgs);
    }) satisfies NonNullable<Agent["streamFunction"]>,
  }) };
});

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
      contexts.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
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
    const delayed = (ready: Promise<void>, content: AssistantMessage["content"]) => {
      const stream = createAssistantMessageEventStream();
      void ready.then(async () => { for await (const event of response(content, "toolUse")) stream.push(event); stream.end(); });
      return stream;
    };
    transport.stream = (_model, context) => {
      childContexts.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
      if (childContexts.length === 1) return delayed(childMayStart, [{ type: "toolCall", id: "child-review", name: "Write", arguments: args }]);
      if (childContexts.length === 2) return response([{ type: "toolCall", id: "call_0", name: "Read", arguments: { path: "/external/R/hold.ts" } }], "toolUse");
      return response([{ type: "text", text: "Child completed its read." }], "stop");
    };
    internal.models.streamSimple = (_model, context) => {
      parentContexts.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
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
      const writes = call.mock.calls.filter(([method, params]) => method === "tools.execute" && (params as { toolName?: string }).toolName === "Write");
      expect(writes).toHaveLength(parentReviewed ? 2 : 0);
      if (parentReviewed) {
        const parent = writes.find(([, params]) => (params as { toolCallId?: string }).toolCallId === "call_0")?.[1];
        expect(parent).toMatchObject({ args });
        expect(parent).not.toHaveProperty("permissionScope");
      } else {
        expect(internal.agent.state.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "call_0", isError: true }));
      }
    } finally { allowChild(); release(); await runtime.dispose(); transport.stream = undefined; }
  });
});
