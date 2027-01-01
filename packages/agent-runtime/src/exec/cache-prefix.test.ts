import { afterEach, expect, it, vi } from "vitest";
import { DesktopAgentRuntime } from "../runtime.js";
import type { RuntimeHost } from "../host-client.js";

afterEach(() => vi.unstubAllGlobals());

it.each([80_000, 120_000])("keeps exec prefixes stable across successive model requests at %s input tokens", async promptTokens => {
  const requests: Array<{ messages: unknown[]; tools: unknown[] }> = [];
  let reads = 0;
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    expect(String(input)).toBe("http://offline.invalid/v1/chat/completions");
    if (typeof init?.body !== "string") throw new Error("Expected fixture JSON");
    const request = JSON.parse(init.body) as typeof requests[number];
    requests.push(request);
    const round = requests.length;
    if (round > 6) throw new Error("Unexpected request");
    const delta = round <= 5
      ? { tool_calls: [{ index: 0, id: `exec_${round}`, type: "function", function: {
        name: "exec", arguments: JSON.stringify({ code: 'text(await tools.Read({path:"fixture.txt",offset:0,limit:1}));' }),
      } }] }
      : { content: "Finished reading." };
    const chunk = { id: `response_${round}`, object: "chat.completion.chunk", model: "fixture" };
    // Isolate durable usage from the structural estimate and the recent set.
    const body = `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: round <= 5 ? "tool_calls" : "stop" }], usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20 } })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const host: RuntimeHost = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      let result: unknown = {};
      if (method === "memory.settings.get") result = { active: false };
      if (method === "project.instructions.resolve") result = { entries: [] };
      if (method === "tools.exec.begin") result = { scope: "fixture" };
      if (method === "tools.execute") {
        expect(params).toMatchObject({ toolName: "Read", execScope: "fixture" });
        reads++;
        result = { ok: true, content: { content: `fixture ${reads}: ` + "evidence ".repeat(500), tag: "ABCD", totalLines: 1 } };
      }
      return result as T;
    },
  };
  const runtime = new DesktopAgentRuntime({
    host, sessionId: "cache-prefix", mode: "agent", thinkingLevel: "off",
    allowSubagents: false, taskProgressEnabled: false,
    // Explicit protection opt-out preserves history even above the boundary.
    // The 80K case keeps the production guard enabled.
    compactionSettings: { enabled: promptTokens === 80_000, reserveTokens: 0, keepRecentTokens: 0 },
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: "http://offline.invalid/v1", apiKey: "offline", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    onEvent: () => {},
  });
  try {
    await runtime.prompt("Read fixture.txt five times through exec, then report completion.");
    expect(reads).toBe(5);
    expect(requests).toHaveLength(6);
    expect(JSON.stringify(requests[1]).includes("older tool output shortened")).toBe(false);
    for (let index = 2; index < requests.length; index++) {
      const previous = requests[index - 1];
      expect(requests[index].tools).toEqual(previous.tools);
      expect(requests[index].messages.slice(0, previous.messages.length)).toEqual(previous.messages);
    }
  } finally { await runtime.dispose(); }
});
