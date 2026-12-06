import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AgentEventEnvelope, UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import { SubagentRun } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const provider: RuntimeProviderConfig = { id: "fixture", name: "Fixture", modelId: "model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] };
afterEach(() => vi.restoreAllMocks());
function serve(name: string, malformed: boolean | string = false) {
  let request = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    request++;
    // Reuse the ID across responses. Repeating it at two wire indices would
    // make the adapter concatenate "{}{}", which is not valid argument JSON.
    const invalidArguments = typeof malformed === "string" ? malformed : "null";
    const tool_calls = request <= 2 ? (malformed ? [0, 1] : [0]).map((index) => ({
      index,
      id: index === 0 && malformed ? typeof malformed === "string" ? "invalid" : "" : "reused",
      type: "function",
      function: { name, arguments: index === 0 && malformed ? invalidArguments : "{}" },
    })) : undefined;
    const chunks = [{ choices: [{ index: 0, delta: { role: "assistant", ...(tool_calls ? { tool_calls } : { content: "done" }) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }];
    return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
}

describe("tool identity public runtime entry points", () => {
  it.each([false, true, "garbage", '{"value":1'])("main preserves valid siblings and unique durable ids (malformed=%s)", async (malformed) => {
    serve("TaskList", malformed);
    const events: AgentEventEnvelope[] = [];
    const rows = new Map<string, UiMessage>();
    const runtime = new DesktopAgentRuntime({ sessionId: "identity", mode: "agent", provider, thinkingLevel: "off",
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
        if (method === "session.appendMessage") {
          const { message } = params as { message: UiMessage };
          const id = message.toolCallId ?? message.id;
          rows.set(id, { ...message, id });
        }
        return undefined as T;
      }, onNotification: () => () => {} }, onEvent: (envelope) => {
        events.push(envelope);
        const event = envelope.event;
        // The Host/UI project runtime tool events by toolCallId, not appendMessage.
        if (event.type === "tool_end") rows.set(event.toolCallId, {
          id: event.toolCallId, role: "tool", content: "", createdAt: new Date(1).toISOString(), toolCallId: event.toolCallId,
        });
      } });
    try {
      await runtime.prompt("List twice", undefined, "turn");
      await runtime.waitForSettlement();
      const starts = events.flatMap(({ event }) => event.type === "tool_start" ? [event] : []);
      expect(starts).toHaveLength(2);
      expect(new Set(starts.map((event) => event.toolCallId)).size).toBe(2);
      expect(starts.every((event) => event.toolCallId !== "invalid" && JSON.stringify(event.args) === "{}")).toBe(true);
      expect([...rows.values()].filter((row) => row.role === "tool")).toHaveLength(2);
      if (typeof malformed === "string") expect(JSON.stringify(events)).toContain("Malformed tool call");
    } finally { await runtime.dispose(); }
  });
  it.each([false, true, "garbage", '{"value":1'])("child executes valid batches once per response (malformed=%s)", async (malformed) => {
    serve("Read", malformed);
    const execute = vi.fn(async (_id: string) => ({ content: [{ type: "text" as const, text: "read" }], details: {} }));
    const events: AgentEventEnvelope[] = [];
    const run = new SubagentRun({ sessionId: "identity", parentToolCallId: "parent", task: "Read twice", provider, thinkingLevel: "off", systemPrompt: "fixture",
      definition: { name: "explorer", description: "Explore", tools: ["Read"], prompt: "Explore", source: "builtin" },
      tools: [{ name: "Read", label: "Read", description: "Read", parameters: Type.Object({}), execute }],
      onEvent: (event) => events.push(event), compactionPolicy: { enabled: false, strategy: "summary" } });
    const result = await run.run();
    expect(result.status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(new Set(execute.mock.calls.map((args) => args[0])).size).toBe(2);
    const starts = events.flatMap(({ event }) => event.type === "tool_start" ? [event] : []);
    expect(starts).toHaveLength(2);
    expect(starts.every((event) => event.toolCallId !== "invalid" && JSON.stringify(event.args) === "{}")).toBe(true);
    if (typeof malformed === "string") expect(JSON.stringify(events)).toContain("Malformed tool call");
  });
});
