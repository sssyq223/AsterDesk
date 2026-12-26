import { normalizeContext } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { buildProviderModel, createProviderModels } from "./provider-binding.js";

const usage = {
  input: 500, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 500,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const searchBlocks = [
  { type: "hostedSearch", phase: "web_search_call", blockId: "ws_1", status: "completed",
    wire: { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "fixture" } } },
  { type: "hostedSearch", phase: "server_tool_use", blockId: "srv_1", name: "web_search", input: { query: "fixture" } },
  { type: "hostedSearch", phase: "web_search_tool_result", blockId: "srv_1",
    wire: { type: "web_search_tool_result", tool_use_id: "srv_1", content: [{ type: "web_search_result", encrypted_content: "fixture" }] } },
];

function assistant(content: unknown[]): AssistantMessage {
  return { role: "assistant", api: "openai-responses", provider: "previous-provider",
    model: "previous-model", content, usage, stopReason: "stop", timestamp: 20 } as AssistantMessage;
}

describe("hosted search token estimation at the provider boundary", () => {
  it.each(searchBlocks)("counts $phase without treating it as a function call", (block) => {
    const message = assistant([block]);
    const before = JSON.stringify(message);
    expect(estimateMessageTokens(message)).toBe(Math.ceil(JSON.stringify(block).length / 3.5));
    expect(JSON.stringify(message)).toBe(before);
  });

  it("keeps ordinary text, thinking and tool argument accounting unchanged", () => {
    const args = { path: "fixture.txt" };
    expect(estimateMessageTokens(assistant([
      { type: "text", text: "answer" }, { type: "thinking", thinking: "reason" },
      { type: "toolCall", id: "call_1", name: "Read", arguments: args },
    ]))).toBe(Math.ceil((6 + 6 + 4 + JSON.stringify(args).length) / 3.5));
  });

  it("counts other extension blocks and images without inventing tool names", () => {
    const extension = { type: "providerExtension", wire: { result: "fixture" } };
    expect(estimateMessageTokens(assistant([extension]))).toBe(Math.ceil(JSON.stringify(extension).length / 3.5));
    expect(estimateMessageTokens(assistant([{ type: "image", mimeType: "image/png", data: "fixture" }]))).toBe(Math.ceil(4800 / 3.5));
  });

  it("can estimate retained search after compaction invalidates old usage", () => {
    const context: Context = { messages: [
      { role: "user", content: "New compaction summary", timestamp: 30 },
      assistant([searchBlocks[0], { type: "text", text: "Search findings" }]),
      { role: "user", content: "Continue", timestamp: 31 },
    ] };
    const estimate = estimateContextTokens(normalizeContext(context));
    expect(estimate.lastUsageIndex).toBeNull();
    expect(estimate.tokens).toBeGreaterThan(0);
    expect(Number.isFinite(estimate.tokens)).toBe(true);
  });

  it("sends a Completions request with retained search history and completes the reply", async () => {
    const provider = { id: "fixture-provider", name: "Fixture", type: "openai_compatible" as const,
      protocol: "openai_compatible" as const, vendorKey: "custom", apiKey: "fixture-only",
      modelId: "cn:deepseek-v4.1-flash", baseUrl: "http://fixture.invalid/v1",
      supportsReasoning: false, supportedThinkingLevels: [] };
    const model = buildProviderModel(provider);
    const context: Context = { messages: [
      { role: "user", content: "New compaction summary", timestamp: 30 },
      assistant([searchBlocks[0], { type: "text", text: "Search findings" }]),
      { role: "user", content: "Continue", timestamp: 31 },
    ], tools: [] };
    const before = JSON.stringify(context);
    let payload: { messages: { content: unknown }[] } | undefined;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      payload = await new Request(input, init).json() as typeof payload;
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "Continued" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } });
    });
    const result = await createProviderModels(provider, model).streamSimple(model, context, { fetch }).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toContainEqual({ type: "text", text: "Continued" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(payload?.messages.some((message) => message.content === "Search findings")).toBe(true);
    expect(JSON.stringify(context)).toBe(before);
  });
});
