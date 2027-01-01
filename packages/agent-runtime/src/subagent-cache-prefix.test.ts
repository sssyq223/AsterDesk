import { afterEach, expect, it, vi } from "vitest";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { genericModelConfig } from "./model-capabilities.js";
import { SubagentRun } from "./subagent.js";

afterEach(() => vi.restoreAllMocks());

type WireRequest = {
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools: unknown[];
};

async function readRun(options: { error?: boolean; owner?: string; pressure?: boolean } = {}) {
  const requests: WireRequest[] = [];
  const results: AgentMessage[] = [];
  const toolResults: unknown[] = [];
  const source = "fixture evidence ".repeat(300);
  let reads = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
    if (typeof init?.body !== "string") throw new Error("Expected fixture JSON");
    requests.push(JSON.parse(init.body) as WireRequest);
    const round = requests.length;
    if (round > 6) throw new Error("Unexpected child request");
    const delta = round <= 5
      ? { tool_calls: [{ index: 0, id: `read_${round}`, type: "function", function: {
        name: "Read", arguments: JSON.stringify({ path: "fixture.txt" }),
      } }] }
      : { content: "Finished reading." };
    const promptTokens = options.pressure === false ? 80_000 : 120_000;
    const body = [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: round <= 5 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 } },
    ].map(chunk => `data: ${JSON.stringify({ id: `response_${round}`, model: "child", ...chunk })}\n\n`)
      .join("") + "data: [DONE]\n\n";
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const tool: AgentTool = {
    name: "Read", label: "Read", description: "Read fixture",
    parameters: Type.Object({ path: Type.String() }),
    execute: async () => { reads++; return { content: [{ type: "text", text: source }], details: {} }; },
  };
  const run = new SubagentRun({
    definition: { name: "explorer", description: "Explore", tools: ["Read"], prompt: "Finish", source: "builtin" },
    sessionId: "cache-prefix", parentToolCallId: options.owner ?? "child", task: "Read five times and report.",
    systemPrompt: "Finish the delegated work.", thinkingLevel: "off", tools: [tool],
    // Exercise explicit protection opt-out above the safe boundary. Enabled
    // waiting and checkpoint installation are covered in lifecycle tests.
    compactionPolicy: { enabled: options.pressure === false, strategy: "summary" },
    provider: { id: "fixture", name: "Fixture", modelId: "child", apiKey: "fixture-only",
      baseUrl: "https://fixture.invalid/v1", apiStyle: "openai-chat", supportsReasoning: false,
      supportedThinkingLevels: ["off"], modelConfig: {
        ...genericModelConfig("child", "https://fixture.invalid/v1"), contextWindow: 128_000, maxTokens: 4_000,
      } },
    resolveToolOutcome: () => options.error ? { isError: true } : undefined,
    onEvent: ({ event }) => {
      if (event.type === "tool_end") toolResults.push(event.result);
    },
    onModelContext: context => {
      // Capture projected results independently of the adapter's wire encoding.
      for (const message of context.messages) if (message.role === "toolResult") results.push(message);
    },
  });
  const result = await run.run();
  expect(result.status).toBe("completed");
  expect(reads).toBe(5);
  expect(toolResults).toHaveLength(5);
  for (const toolResult of toolResults) {
    expect(toolResult).toMatchObject({ content: [{ type: "text", text: source }] });
  }
  expect(requests).toHaveLength(6);
  return { requests, results, source };
}

it("keeps child tool-result prefixes stable as five reads age out of the recent window", async () => {
  const { requests, results, source } = await readRun();
  expect(source.length).toBeGreaterThan(1_200);
  expect(requests[1].messages.find(message => message.tool_call_id === "read_1")?.content)
    .toBe(source);
  for (let index = 2; index < requests.length; index++) {
    const previous = requests[index - 1];
    expect(requests[index].tools).toEqual(previous.tools);
    expect(requests[index].messages.slice(0, previous.messages.length)).toEqual(previous.messages);
  }
  expect(results.filter(message => message.role === "toolResult" && message.toolCallId === "read_1"))
    .toHaveLength(5);
});

it("preserves full error and ordinary evidence across child runs sharing tool-call ids", async () => {
  const errors = await readRun({ error: true, owner: "first-child" });
  expect(errors.requests[1].messages.find(message => message.tool_call_id === "read_1")?.content)
    .toBe(errors.source);
  vi.restoreAllMocks();
  const next = await readRun({ owner: "second-child" });
  expect(next.requests[1].messages.find(message => message.tool_call_id === "read_1")?.content)
    .toBe(next.source);
});

it("leaves child tool text intact above the former 65% trigger and below the hard limit", async () => {
  const { requests, source } = await readRun({ pressure: false });
  for (const request of requests.slice(1)) {
    expect(request.messages.find(message => message.tool_call_id === "read_1")?.content).toBe(source);
  }
});
