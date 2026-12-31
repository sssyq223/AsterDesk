import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { hostedSearchFromMessage, type AgentEventEnvelope, type ContextCompactionRecord, type UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { usageToPi } from "./agent-messages.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { captureAssistantProviderReplay } from "./assistant-provider-replay.js";
import { chainRowsToMessages } from "./delegation-history.js";
import { buildProviderModel } from "./provider-binding.js";

const provider: RuntimeProviderConfig = { id: "fixture", name: "Fixture", modelId: "parent",
  baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", supportsReasoning: true,
  supportedThinkingLevels: ["off"], apiStyle: "openai-chat" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); vi.restoreAllMocks(); });
function fixture(history: UiMessage[] = [], child = false, binding = provider, compaction?: ContextCompactionRecord) {
  const rows = new Map(history.map((row) => [row.id, structuredClone(row)]));
  const runtime = new DesktopAgentRuntime({
    sessionId: "replay", mode: "agent", provider: binding, thinkingLevel: "off", history, compaction,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    ...(child ? { subagents: [{ name: "explorer", description: "Explore", tools: ["Read"], prompt: "Explore", source: "builtin" as const,
      model: { providerId: "fixture", modelId: "child" } }], subagentProviders: { "fixture/child": { ...provider, modelId: "child" } } } : {}),
    host: { call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
      if (method === "session.appendMessage") {
        const row = (params as { message: UiMessage }).message;
        rows.set(row.id, structuredClone(row));
      }
      return (method === "tools.execute" ? { ok: true, content: "fixture tool result" } : undefined) as T;
    }, onNotification: () => () => {} },
    onEvent: ({ event, parentToolCallId, agentName }: AgentEventEnvelope) => {
      if (event.type === "message_end") rows.set(event.message.id, structuredClone({ ...event.message, parentToolCallId, agentName }));
      if (event.type === "tool_start") rows.set(event.toolCallId, { id: event.toolCallId, role: "tool", content: "", createdAt: new Date(1).toISOString(),
        toolCallId: event.toolCallId, toolName: event.toolName, toolArgs: event.args, parentToolCallId, agentName });
      if (event.type === "tool_end") {
        const row = rows.get(event.toolCallId);
        if (row) rows.set(row.id, { ...row, toolResult: event.result, toolStatus: event.isError ? "error" : "success" });
      }
    },
  });
  cleanups.push(() => runtime.dispose());
  return { runtime, rows, agent: (runtime as unknown as { agent: Agent }).agent };
}
function drive(agent: Agent, next: (context: Parameters<NonNullable<Agent["streamFunction"]>>[1], turn: number) => AssistantMessage["content"]) {
  let turn = 0;
  agent.streamFunction = (model, context) => {
    const content = next(context, ++turn);
    const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content, timestamp: 1, usage: usageToPi(undefined), stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop" };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message }); stream.end(); });
    return stream;
  };
}

describe("provider replay public runtime lifecycle", () => {

  it("continues after a Pi 0.85.1 manual checkpoint without losing or duplicating evidence", async () => {
    const raw = readFileSync(
      new URL("../test/fixtures/pi-0.85.1/host.json", import.meta.url), "utf8",
    );
    const compaction: ContextCompactionRecord = JSON.parse(raw);
    const history: UiMessage[] = [
      { id: "input", role: "user", content: "I studied literature. Short answers work best for me.", createdAt: "2026-10-01T00:00:00Z" },
      { id: "evidence", role: "assistant", content: "x".repeat(62_000), status: "complete", createdAt: "2026-10-01T00:00:01Z" },
    ];
    const f = fixture(history, false, { ...provider, modelId: "model" }, compaction);
    let request = "";
    drive(f.agent, (context) => {
      request = JSON.stringify(context.messages);
      return [{ type: "text", text: "continued" }];
    });
    await f.runtime.prompt("Resume", undefined, "resume-checkpoint");
    await f.runtime.waitForSettlement();
    expect(request.split(compaction.summary)).toHaveLength(2);
    const retained = JSON.parse(raw);
    const evidence: string = retained.retainedTail[0].content[0].text;
    expect(request.split(JSON.stringify(evidence))).toHaveLength(2);
    expect(request).not.toContain(history[1].content);
    expect(request).toContain("Resume");
  });

  it.each(["signed", "search"])("continues frozen Pi 0.85.1 %s history through a new tool turn", async (name) => {
    const history: UiMessage[] = JSON.parse(readFileSync(
      new URL("../test/fixtures/pi-0.85.1/" + name + ".json", import.meta.url), "utf8",
    ));
    const binding = name === "signed" ? provider : { ...provider, apiStyle: "anthropic_messages" as const };
    const first = fixture(history, false, binding);
    const requests: Parameters<NonNullable<Agent["streamFunction"]>>[1]["messages"][] = [];
    drive(first.agent, (context, turn) => {
      requests.push(structuredClone(context.messages));
      return turn === 1
        ? [{ type: "toolCall", id: "new-search", name: "ToolSearch", arguments: { query: "BrowserPreview" } }]
        : [{ type: "text", text: "continued" }];
    });
    await first.runtime.prompt("Continue", undefined, "new-turn");
    await first.runtime.waitForSettlement();
    expect(requests[0].find((m) => m.role === "assistant")?.content).toEqual(history[0].providerReplay?.content);
    if (name === "signed") {
      expect(requests[0].filter((m) => m.role !== "system")[1]).toMatchObject({ role: "toolResult", toolCallId: "task-list", isError: true });
    }
    expect(requests[1].filter(message => message.role !== "system").at(-1)).toMatchObject({ role: "toolResult", toolCallId: "new-search", isError: false, addedToolNames: ["BrowserPreview"] });
    const restarted = fixture(JSON.parse(JSON.stringify([...first.rows.values()])), false, binding);
    let restored: typeof requests[number] = [];
    drive(restarted.agent, (context) => {
      restored = structuredClone(context.messages);
      return [{ type: "text", text: "done" }];
    });
    await restarted.runtime.prompt("Resume", undefined, "resume-turn");
    await restarted.runtime.waitForSettlement();
    expect(restored.filter((m) => m.role === "toolResult" && m.toolCallId === "new-search")).toHaveLength(1);
    expect(restored.filter(message => message.role !== "system").at(-2)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "continued" }] });
  });

  it.each(["matching", "provider", "model", "api", "row-provider", "row-model", "known-legacy", "legacy-provider", "legacy-model", "unknown-legacy"])(
    "gates hosted search against recorded identity on main restore: %s", async (scenario) => {
      const binding: RuntimeProviderConfig = { ...provider, apiStyle: "anthropic_messages" };
      const blocks = [
        { type: "thinking", thinking: "plan", thinkingSignature: "genuine" },
        { type: "hostedSearch", phase: "server_tool_use", blockId: "search", name: "web_search", input: { query: "query" } },
        { type: "hostedSearch", phase: "web_search_tool_result", blockId: "search", isError: false,
          wire: { type: "web_search_tool_result", tool_use_id: "search", content: [] } },
        { type: "text", text: "answer" },
      ] as unknown as AssistantMessage["content"];
      const source: AssistantMessage = { role: "assistant", content: blocks, provider: binding.id, model: binding.modelId,
        api: "anthropic-messages", stopReason: "stop", timestamp: 1, usage: usageToPi(undefined) };
      const row: UiMessage = { id: "assistant", role: "assistant", content: "answer", thinking: "plan", status: "complete",
        createdAt: new Date(1).toISOString(), hostedSearch: hostedSearchFromMessage(source), providerReplay: captureAssistantProviderReplay(source) };
      let current = binding;
      if (scenario === "provider") current = { ...binding, id: "other" };
      if (scenario === "model") current = { ...binding, modelId: "other" };
      if (scenario === "api") current = { ...binding, apiStyle: "responses" };
      if (scenario === "row-provider") row.providerId = "other";
      if (scenario === "row-model") row.modelId = "other";
      if (scenario.startsWith("legacy-") || scenario.endsWith("-legacy")) {
        delete row.providerReplay;
        if (scenario !== "unknown-legacy") { row.providerId = binding.id; row.modelId = binding.modelId; }
        if (scenario === "legacy-provider") current = { ...binding, id: "other" };
        if (scenario === "legacy-model") current = { ...binding, modelId: "other" };
      }
      const f = fixture([row], false, current);
      let restored: AssistantMessage["content"] | undefined;
      drive(f.agent, (context) => {
        restored = context.messages.find((entry) => entry.role === "assistant")?.content;
        return [{ type: "text", text: "continued" }];
      });
      await f.runtime.prompt("Continue", undefined, "search-turn");
      await f.runtime.waitForSettlement();
      expect(restored).toContainEqual({ type: "text", text: "answer" });
      if (scenario === "matching") expect(restored).toEqual(blocks);
      else expect(JSON.stringify(restored).includes('"type":"hostedSearch"'))
        .toBe(scenario === "unknown-legacy" || scenario === "known-legacy");
    });
  it("saves and reloads signed ordered blocks with the matching tool rows before the next prompt", async () => {
    const blocks: AssistantMessage["content"] = [
      { type: "thinking", thinking: "plan", thinkingSignature: "genuine" },
      { type: "text", text: "before", textSignature: "text-id" },
      { type: "toolCall", id: "task-list", name: "TaskList", arguments: {}, thoughtSignature: "call-sig" },
      { type: "thinking", thinking: "", redacted: true, thinkingSignature: "encrypted" },
      { type: "text", text: "after" },
    ];
    const first = fixture();
    drive(first.agent, (_context, turn) => turn === 1 ? blocks : [{ type: "text", text: "done" }]);
    await first.runtime.prompt("Work", undefined, "turn-1");
    await first.runtime.waitForSettlement();
    const saved = JSON.parse(JSON.stringify([...first.rows.values()])) as UiMessage[];
    expect(saved.find((row) => row.providerReplay)?.providerReplay?.content).toEqual(blocks);
    const second = fixture(saved);
    let observed = false;
    drive(second.agent, (context) => {
      const restored = context.messages.find((message) => message.role === "assistant" && message.content.some((block) => block.type === "toolCall"));
      expect(restored?.content).toEqual(blocks);
      observed = true;
      return [{ type: "text", text: "continued" }];
    });
    await second.runtime.prompt("Continue", undefined, "turn-2");
    await second.runtime.waitForSettlement();
    expect(observed).toBe(true);
  });

  it.each(["provider", "model", "api", "display", "malformed", "duplicate-tool"])("falls back safely for %s metadata on main restore", async (reason) => {
    const call = { type: "toolCall" as const, id: "call", name: "TaskList", arguments: {}, thoughtSignature: "genuine-call" };
    const content: AssistantMessage["content"] = [{ type: "text", text: "answer", textSignature: "genuine-text" }, call];
    const replay = captureAssistantProviderReplay({ role: "assistant", content, provider: provider.id, model: provider.modelId,
      api: "openai-completions", stopReason: "toolUse", timestamp: 1, usage: usageToPi(undefined) });
    const row: UiMessage = { id: "assistant", role: "assistant", content: "answer", status: "complete", createdAt: new Date(1).toISOString(), providerReplay: replay };
    const tool: UiMessage = { id: "tool", role: "tool", content: "", createdAt: new Date(2).toISOString(), toolCallId: "call", toolName: "TaskList", toolArgs: {}, toolResult: "done", toolStatus: "success" };
    let binding = provider;
    if (reason === "provider") binding = { ...provider, id: "other" };
    if (reason === "model") binding = { ...provider, modelId: "other" };
    if (reason === "api") binding = { ...provider, apiStyle: "responses" };
    if (reason === "display") row.content = "edited answer";
    if (reason === "malformed") row.providerReplay = { ...replay, version: 2 } as unknown as UiMessage["providerReplay"];
    const history = [row, tool, ...(reason === "duplicate-tool" ? [{ ...tool, id: "duplicate" }] : [])];
    const f = fixture(history, false, binding);
    let observed = false;
    drive(f.agent, (context) => {
      const assistant = context.messages.find((message) => message.role === "assistant");
      expect(assistant?.content).toContainEqual({ type: "text", text: row.content });
      expect(JSON.stringify(context.messages)).not.toContain("genuine-");
      expect(context.messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
      observed = true;
      return [{ type: "text", text: "continued" }];
    });
    await f.runtime.prompt("Continue", undefined, "fallback-turn");
    await f.runtime.waitForSettlement();
    expect(observed).toBe(true);
  });

  it("restores repeated historical ids as separate nearest batches in parent and child projections", async () => {
    const rows: UiMessage[] = [1, 2].flatMap((n) => [
      { id: `assistant-${n}`, role: "assistant" as const, content: `batch ${n}`, createdAt: new Date(n * 2).toISOString() },
      { id: `tool-${n}`, role: "tool" as const, content: "", toolCallId: "repeated", toolName: "TaskList", toolArgs: {}, toolResult: `result ${n}`, createdAt: new Date(n * 2 + 1).toISOString() },
    ]);
    const raw = structuredClone(rows);
    const check = (messages: Array<{ role: string; content: unknown; toolCallId?: string }>) => {
      const results = messages.filter((message) => message.role === "toolResult");
      expect(results).toHaveLength(2);
      expect(new Set(results.map((message) => message.toolCallId)).size).toBe(2);
      expect(results.map((message) => message.content)).toEqual([
        [{ type: "text", text: "result 1" }], [{ type: "text", text: "result 2" }],
      ]);
    };
    check(chainRowsToMessages(rows, provider, buildProviderModel(provider)));
    const f = fixture(rows);
    let observed = false;
    drive(f.agent, (context) => { check(context.messages); observed = true; return [{ type: "text", text: "done" }]; });
    await f.runtime.prompt("Continue", undefined, "historical");
    await f.runtime.waitForSettlement();
    expect(observed).toBe(true);
    expect(rows).toEqual(raw);
  });

  it("joins child tool rows before restoring signed order and rejects stale child arguments", () => {
    const content: AssistantMessage["content"] = [{ type: "text", text: "before", textSignature: "text-id" },
      { type: "toolCall", id: "read", name: "Read", arguments: { path: "file" }, thoughtSignature: "call-id" },
      { type: "thinking", thinking: "after", thinkingSignature: "reasoning_content" }];
    const row: UiMessage = { id: "child", role: "assistant", content: "before", thinking: "after", status: "complete",
      parentToolCallId: "task", agentName: "explorer", createdAt: new Date(1).toISOString(),
      providerReplay: captureAssistantProviderReplay({ role: "assistant", content, provider: provider.id, model: provider.modelId,
        api: "openai-completions", stopReason: "toolUse", timestamp: 1, usage: usageToPi(undefined) }) };
    const tool: UiMessage = { id: "tool", role: "tool", content: "", createdAt: new Date(2).toISOString(),
      parentToolCallId: "task", agentName: "explorer", toolCallId: "read", toolName: "Read", toolArgs: { path: "file" }, toolResult: "result" };
    const messages = chainRowsToMessages([row, tool], provider, buildProviderModel(provider));
    expect(messages[0]?.content).toEqual(content);
    const fallback = chainRowsToMessages([row, { ...tool, toolArgs: { path: "changed" } }], provider, buildProviderModel(provider));
    expect(JSON.stringify(fallback)).not.toContain("text-id");
    expect(JSON.stringify(fallback)).not.toContain("call-id");
    const duplicated = chainRowsToMessages([row, tool, { ...tool, id: "duplicate" }], provider, buildProviderModel(provider));
    expect(duplicated.filter((message) => message.role === "toolResult")).toHaveLength(1);
    expect(duplicated.flatMap((message) => message.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : [])).toHaveLength(1);
    expect(JSON.stringify(duplicated)).not.toContain("call-id");
  });

  it.each(["current", "0.85.1"])("restores a signed child response on explicit Task resume after restart: %s", async (version) => {
    const requests: Array<{ messages: Array<{ role: string; reasoning_content?: string }> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const delta = { role: "assistant", reasoning_content: "child thinking", content: "child answer" };
      const chunks = [{ choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }];
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    });
    const first = fixture([], true);
    drive(first.agent, (_context, turn) => turn === 1 ? [{ type: "toolCall", id: "task", name: "Task", arguments: {
      agent: "explorer", task: "Explore once" } }] : [{ type: "text", text: "parent done" }]);
    await first.runtime.prompt("Delegate", undefined, "turn-1");
    await first.runtime.waitForSettlement();
    // The parent settles independently; wait for the background child row.
    await vi.waitFor(() => {
      const delegates = (first.runtime as unknown as { delegations: Map<string, { status: string }> }).delegations;
      expect([...delegates.values()].map((record) => record.status)).toEqual(["completed"]);
      expect([...first.rows.values()].some((row) => row.parentToolCallId === "task" && row.role === "assistant")).toBe(true);
    });
    const saved = JSON.parse(JSON.stringify([...first.rows.values()])) as UiMessage[];
    const child = saved.find((row) => row.parentToolCallId === "task" && row.role === "assistant");
    expect(child, JSON.stringify({ saved, requests })).toBeDefined();
    expect(child?.providerReplay?.content).toContainEqual({ type: "thinking", thinking: "child thinking", thinkingSignature: "reasoning_content" });
    const history: UiMessage[] = version === "current" ? saved : JSON.parse(readFileSync(
      new URL("../test/fixtures/pi-0.85.1/child.json", import.meta.url), "utf8",
    ));
    const receipt = history.find((row) => row.toolCallId === "task");
    const delegationId = (receipt?.toolResult as { details: { delegationId: string } }).details.delegationId;
    const second = fixture(history, true);
    drive(second.agent, (_context, turn) => turn === 1 ? [{ type: "toolCall", id: "resume", name: "Task", arguments: {
      agent: "explorer", task: "Continue", resume: delegationId } }] : [{ type: "text", text: "done again" }]);
    await second.runtime.prompt("Resume", undefined, "turn-2");
    await second.runtime.waitForSettlement();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ role: "assistant", reasoning_content: "child thinking" }));
  });
});
