import { summaryRequest } from "./pi-runtime-compaction-summary.js";
import { COMPACTION_MEMORY_DECAY_INSTRUCTIONS } from "./context-compaction-summary.js";
import { describe, expect, it, vi } from "vitest";
import type { CompactionPreparation } from "./pi-runtime-types.js";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { captureCompactionRequest, generateCachedCompaction, planCachedSummary, validateCompactionResponse } from "./compaction-cache.js";

const model = { id: "model", provider: "provider", api: "openai-completions", baseUrl: "https://invalid.test",
  reasoning: true, contextWindow: 256_000, maxTokens: 8_000 } as Model<Api>;
const response = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant", api: model.api, provider: model.provider, model: model.id,
  content: [{ type: "text", text: "  full summary\n" + "facts ".repeat(4_000) + " END  " }],
  stopReason: "stop", timestamp: 2,
  usage: { input: 123, output: 45, cacheRead: 67, cacheWrite: 8, totalTokens: 243,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, ...overrides,
});
function fixture() {
  const context: Context = {
    systemPrompt: "unchanged ordinary system",
    tools: [{ name: "Read", description: "Read file", parameters: { type: "object", properties: {} } as any }],
    messages: [
      { role: "user", content: [{ type: "text", text: "unique original history" },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=" }], timestamp: 1 },
      response({ content: [{ type: "thinking", thinking: "signed reasoning", thinkingSignature: "signature" },
        { type: "text", text: "evidence" }] }),
    ],
  };
  const preparation: CompactionPreparation = {
    messagesToSummarize: context.messages, turnPrefixMessages: [], retainedTail: [], isSplitTurn: false,
    tokensBefore: 100, fileOps: { read: new Set(), edited: new Set(), written: new Set() },
    previousSummary: "previous facts", settings: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 100 },
  };
  return { context, preparation, snapshot: captureCompactionRequest(model, context, {
    cacheRetention: "long", sessionId: "session", reasoning: "high", apiKey: "DO NOT RETAIN",
    headers: { Authorization: "DO NOT RETAIN" },
  }) };
}
async function plan(overrides: Partial<Parameters<typeof planCachedSummary>[0]> = {}) {
  const f = fixture();
  return planCachedSummary({ ...f, model, messages: f.context.messages,
    instructions: "DECAY INSTRUCTIONS", contextWindow: model.contextWindow, ...overrides });
}

describe("rolling checkpoint instructions", () => {
  it("protects open obligations and consolidates milestones on both initial and update requests", () => {
    const { preparation } = fixture();
    for (const previousSummary of [undefined, preparation.previousSummary]) {
      const request = summaryRequest(preparation.messagesToSummarize, model, 10_000, {
        previousSummary, customInstructions: COMPACTION_MEMORY_DECAY_INSTRUCTIONS,
      });
      const prompt = JSON.stringify(request.context.messages);
      expect(prompt).toContain("Keep every unresolved request");
      expect(prompt).toContain("Group completed work into milestones");
      expect(prompt).toContain("Reference Projects / Sources");
      expect(prompt.includes("complete replacement")).toBe(Boolean(previousSummary));
      expect(prompt.includes("<previous-summary>")).toBe(Boolean(previousSummary));
      expect(prompt).not.toContain("PRESERVE all existing information");
      expect(request.options.maxTokens).toBe(8_000);
    }
  });

  it("references the exact prior checkpoint once and keeps it inline for a rewritten prefix", async () => {
    const f = fixture();
    const previous = f.preparation.previousSummary!;
    const messages = [{ role: "user" as const, content: "Checkpoint: " + previous, timestamp: 0 }, ...f.context.messages];
    const snapshot = captureCompactionRequest(model, { messages }, {});
    const request = await plan({ messages, snapshot, checkpointAtStart: previous });
    const sent = request.plan!.context.messages;
    expect(sent.slice(0, -1)).toEqual(messages);
    expect(JSON.stringify(sent).split(previous)).toHaveLength(2);
    expect(JSON.stringify(sent.at(-1))).toContain("complete replacement");
    expect(JSON.stringify(sent.at(-1))).toContain("first user message");
    snapshot.context.messages[0] = { role: "user", content: "rewritten", timestamp: 0 };
    const rewritten = await plan({ messages, snapshot, checkpointAtStart: previous });
    expect(JSON.stringify(rewritten.plan!.context.messages.at(-1))).toContain(previous);
  });

  it("asks for the same replacement policy when reusing a request prefix", async () => {
    const result = await plan({ instructions: COMPACTION_MEMORY_DECAY_INSTRUCTIONS });
    const suffix = JSON.stringify(result.plan?.context.messages.at(-1));
    expect(suffix).toContain("Aim for stable size");
    expect(suffix).toContain("previous facts");
    expect(suffix).toContain("Reference Projects / Sources");
    expect(suffix).not.toContain("PRESERVE all existing information");
  });
});

describe("cache-friendly compaction request", () => {
  it("keeps chronological systems in the cached request but excludes every delta from durable lineage", async () => {
    const f = fixture();
    const source = structuredClone(f.context.messages);
    const sent = structuredClone(source);
    sent[0].content = "reduced evidence";
    const system = { role: "system" as const, content: "", sections: { runtime: "base" }, timestamp: 0 };
    const delta = { role: "system" as const, content: "", sections: { progress: "current" }, timestamp: 3 };
    const context: Context = { messages: [system, sent[0], delta, sent[1]] };
    const snapshot = captureCompactionRequest(model, context, {}, { source, sent });
    expect(snapshot.sourceMessages).toEqual(source);
    const tail = { role: "user" as const, content: "frozen tail", timestamp: 4 };
    const decision = await plan({ snapshot, messages: [...source, tail] });
    expect(decision.plan?.context.messages.slice(0, -1)).toEqual([...context.messages, tail]);
  });

  it("preserves exact system/tools/history/images/reasoning and only appends the production suffix", async () => {
    const f = fixture();
    const pending = plan({ snapshot: f.snapshot, messages: f.context.messages });
    const original = structuredClone(f.context);
    f.context.systemPrompt = "future system";
    f.context.messages.push({ role: "user", content: "future message", timestamp: 3 });
    f.snapshot.context.messages[0].content = "mutated snapshot";
    const decision = await pending;
    expect(decision.plan).toBeDefined();
    const request = decision.plan!;
    expect(request.context.systemPrompt).toBe(original.systemPrompt);
    expect(request.context.tools).toEqual(original.tools);
    expect(request.context.messages.slice(0, -1)).toEqual(original.messages);
    const suffix = JSON.stringify(request.context.messages.at(-1));
    expect(suffix).toContain("# Goal");
    expect(suffix).toContain("context summarization assistant");
    expect(suffix).toContain("DECAY INSTRUCTIONS");
    expect(suffix).toContain("previous facts");
    expect(suffix).toContain("do not call or execute any tools");
    expect(suffix).not.toContain("unique original history");
    expect(JSON.stringify(request)).not.toContain("future");
    expect(JSON.stringify(request.options)).not.toContain("DO NOT RETAIN");
    expect(request.options).toMatchObject({ cacheRetention: "long", sessionId: "session", reasoning: "high" });
  });

  it("appends only frozen boundary messages after an older cached prefix", async () => {
    const f = fixture();
    const tail = { role: "user" as const, content: "frozen tail", timestamp: 3 };
    const decision = await plan({ snapshot: f.snapshot, messages: [...f.context.messages, tail] });
    expect(decision.plan!.context.messages.slice(0, -1)).toEqual([...f.context.messages, tail]);
  });

  it.each([
    ["no snapshot", { snapshot: undefined }, "no_request_snapshot"],
    ["model changed", { model: { ...model, id: "other" } }, "model_mismatch"],
    ["provider changed", { model: { ...model, provider: "other" } }, "model_mismatch"],
    ["endpoint changed", { model: { ...model, baseUrl: "https://other.invalid" } }, "model_mismatch"],
    ["small capacity", { contextWindow: 10_000 }, "insufficient_capacity"],
    ["future snapshot", { messages: [] }, "snapshot_prefix_mismatch"],
  ] as const)("falls back for %s", async (_label, overrides, reason) => {
    expect(await plan(overrides as any)).toEqual({ fallbackReason: reason });
  });

  it("bounds large images, tool schemas and provider-reported occupancy", async () => {
    for (const kind of ["images", "tools", "usage"]) {
      const f = fixture();
      if (kind === "images") f.context.messages[0].content = [{ type: "image", mimeType: "image/png", data: "x".repeat(1_000_000) }];
      if (kind === "tools") f.context.tools![0].description = "x".repeat(1_000_000);
      const snapshot = captureCompactionRequest(model, f.context, {});
      if (kind === "usage") snapshot.inputTokens = 250_000;
      expect(await plan({ snapshot, messages: f.context.messages }))
        .toEqual({ fallbackReason: "insufficient_capacity" });
    }
  });

  it("fits the ordinary Responses ceiling only when safe and preserves explicit tool restrictions", async () => {
    const m = { ...model, api: "openai-responses" as const, maxTokens: 128_000, contextWindow: 1_000_000 };
    const { context } = fixture();
    const snapshot = captureCompactionRequest(m, context, {});
    snapshot.responses = { maxOutput: 128_000, parallelTools: true };
    const args = { model: m, snapshot, messages: context.messages, contextWindow: m.contextWindow };
    const ordinary = await plan(args);
    expect(ordinary.plan?.options.maxTokens).toBe(128_000);
    const disabled = { tools: [{}], parallel_tool_calls: false };
    expect(await ordinary.plan?.options.onPayload?.(disabled, m)).toEqual(disabled);
    snapshot.inputTokens = 900_000;
    expect((await plan(args)).plan?.options.maxTokens).toBe(8_000);
    snapshot.inputTokens = 999_999;
    expect((await plan(args)).fallbackReason).toBe("insufficient_capacity");
  });

  it.each([true, false])("keeps the local SDK timeout and respects an explicit timeout header (%s)", async explicit => {
    const m = { ...model, api: "openai-responses" as const };
    const { context, preparation } = fixture();
    const snapshot = captureCompactionRequest(m, context, {});
    snapshot.responses = { maxOutput: 8000, timeoutHeader: explicit };
    const decision = await plan({ model: m, snapshot, messages: context.messages });
    let sent: Headers | undefined;
    const completeSimple: Models["completeSimple"] = async (_model, _context, options) => {
      expect(options?.timeoutMs).toBe(120_000);
      await options?.fetch?.("https://fixture.invalid", { headers: { "x-stainless-timeout": "120", "x-session-id": "fixture" } });
      return response();
    };
    await generateCachedCompaction({ plan: decision.plan!, preparation, snapshot, model: m,
      models: { completeSimple } as Models, signal: new AbortController().signal,
      requestOptions: (_c, o) => ({ ...o, timeoutMs: 120_000, fetch: async (_url, init) => {
        sent = new Headers(init?.headers);
        return new Response();
      } }) });
    expect(sent?.has("x-stainless-timeout")).toBe(explicit);
    expect(sent?.get("x-session-id")).toBe("fixture");
  });

  it("uses normal completeSimple with original cache/session/reasoning and preserves full text/usage", async () => {
    const decision = await plan();
    const resultMessage = response();
    const completeSimple = vi.fn().mockResolvedValue(resultMessage);
    const hook = vi.fn((_context, options) => ({ ...options, headers: { "X-Team": "team" } }));
    const result = await generateCachedCompaction({ plan: decision.plan!, preparation: fixture().preparation,
      model, models: { completeSimple } as unknown as Models, signal: new AbortController().signal, requestOptions: hook });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.summary).toBe((resultMessage.content[0] as any).text);
      expect(result.value.usage).toEqual(resultMessage.usage);
    }
    expect(completeSimple).toHaveBeenCalledExactlyOnceWith(model, decision.plan!.context,
      expect.objectContaining({ sessionId: "session", cacheRetention: "long", reasoning: "high", headers: { "X-Team": "team" } }));
    expect(hook).toHaveBeenCalledOnce();
  });

  it.each(["length", "aborted", "error", "toolUse"] as const)("rejects %s", (stopReason) => {
    expect(() => validateCompactionResponse(response({ stopReason }))).toThrow();
  });
  it("rejects tool output even when marked stop, empty text, and a cancelled successful reply", () => {
    expect(() => validateCompactionResponse(response({ content: [
      { type: "text", text: "summary" }, { type: "toolCall", id: "call", name: "Read", arguments: {} },
    ] }))).toThrow("tool call");
    expect(() => validateCompactionResponse(response({ content: [{ type: "text", text: "  " }] }))).toThrow("empty");
    expect(() => validateCompactionResponse(response(), AbortSignal.abort())).toThrow("aborted");
  });

  it("never calls a provider after cancellation", async () => {
    const decision = await plan();
    const completeSimple = vi.fn();
    await expect(generateCachedCompaction({ plan: decision.plan!, preparation: fixture().preparation,
      model, models: { completeSimple } as unknown as Models, signal: AbortSignal.abort(), requestOptions: (_c, o) => o })).rejects.toThrow();
    expect(completeSimple).not.toHaveBeenCalled();
  });

  it("admits ordinary text at the production background threshold with output reserved", async () => {
    const context: Context = { systemPrompt: "system", messages: [{ role: "user",
      content: "a".repeat(Math.floor(256_000 * 0.8) * 4), timestamp: 1 }] };
    const decision = await plan({ messages: context.messages, snapshot: captureCompactionRequest(model, context, {}) });
    expect(decision.plan).toBeDefined();
  });

  it("retries transient failures without disabling cache or mixing failed usage", async () => {
    vi.useFakeTimers();
    try {
      const decision = await plan();
      const good = response();
      const completeSimple = vi.fn()
        .mockResolvedValueOnce(response({ stopReason: "error", errorMessage: "503 Service Unavailable" }))
        .mockResolvedValueOnce(good);
      const pending = generateCachedCompaction({ plan: decision.plan!, preparation: fixture().preparation,
        model, models: { completeSimple } as unknown as Models, signal: new AbortController().signal, requestOptions: (_c, o) => o });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(completeSimple).toHaveBeenCalledTimes(2);
      expect(completeSimple.mock.calls[0][2]).toBe(completeSimple.mock.calls[1][2]);
      expect(completeSimple.mock.calls[1][2].cacheRetention).toBe("long");
      expect(result.ok && result.value.usage).toEqual(good.usage);
    } finally { vi.useRealTimers(); }
  });

  it("preserves measured non-ASCII input calibration and sizes only newly appended text", async () => {
    const context: Context = { systemPrompt: "系统规则".repeat(5_000), messages: [
      { role: "user", content: "中文日本語한국어".repeat(10_000), timestamp: 1 },
    ] };
    const snapshot = captureCompactionRequest(model, context, {});
    const base = { snapshot, messages: context.messages, contextWindow: 20_000 };
    expect(await plan(base)).toEqual({ fallbackReason: "insufficient_capacity" });
    snapshot.inputTokens = 1_000;
    const measured = await plan(base);
    expect(measured.plan).toBeDefined();
    expect(measured.plan!.context.messages.slice(0, -1)).toEqual(context.messages);

    const appended = response({ content: [{ type: "toolCall", id: "write", name: "Write",
      arguments: { path: "資料.md", content: "中文".repeat(8_000) } }] });
    const original = JSON.stringify(snapshot);
    expect(await plan({ ...base, messages: [...context.messages, appended] }))
      .toEqual({ fallbackReason: "insufficient_capacity" });
    expect(JSON.stringify(snapshot)).toBe(original);
  });

  it("preserves the exact conservative non-ASCII capacity boundary", async () => {
    const context: Context = { systemPrompt: "规则", messages: [
      { role: "user", content: "English 中文 café 😀", timestamp: 1 },
    ] };
    const base = { snapshot: captureCompactionRequest(model, context, {}), messages: context.messages };
    const initial = await plan(base);
    expect(initial.plan).toBeDefined();
    const json = JSON.stringify(initial.plan!.context);
    const nonAscii = json.length - json.replace(/[^\x00-\x7f]/g, "").length;
    const boundary = Math.ceil((json.length - nonAscii) / 4) + nonAscii +
      initial.plan!.options.maxTokens! + 2_048;
    expect(await plan({ ...base, contextWindow: boundary })).toEqual({ fallbackReason: "insufficient_capacity" });
    expect((await plan({ ...base, contextWindow: boundary + 1 })).plan).toBeDefined();
  });

  it("counts 258K input, system/tools and reserved output only once in a 312K window", async () => {
    const largeModel = { ...model, contextWindow: 312_000, maxTokens: 32_000 };
    const context: Context = { systemPrompt: "s".repeat(8_000),
      tools: fixture().context.tools,
      messages: [{ role: "user", content: "h".repeat(250_000 * 4), timestamp: 1 }] };
    const snapshot = captureCompactionRequest(largeModel, context, {});
    snapshot.inputTokens = 258_000;
    const decision = await plan({ model: largeModel, contextWindow: 312_000, snapshot,
      messages: context.messages, preparation: { ...fixture().preparation,
        settings: { enabled: true, reserveTokens: 31_200, keepRecentTokens: 28_080 } } });
    expect(decision.plan).toBeDefined();
    expect(decision.plan!.options.maxTokens).toBe(24_960);
  });

  function measuredImageFixture(inputTokens: number | undefined = 112_781) {
    const imageModel = { ...model, contextWindow: 258_000 };
    const images = Array.from({ length: 12 }, () => ({ type: "image" as const,
      mimeType: "image/png", data: "x".repeat(24_000) }));
    const context: Context = { systemPrompt: "ordinary system", tools: fixture().context.tools,
      messages: [{ role: "user", content: images, timestamp: 1 }] };
    const snapshot = captureCompactionRequest(imageModel, context, { cacheRetention: "long" });
    snapshot.inputTokens = inputTokens;
    return { model: imageModel, contextWindow: 258_000, snapshot, messages: context.messages };
  }

  it("uses measured 112781 input for 12 old images in the unchanged 258000 window", async () => {
    const input = measuredImageFixture();
    const decision = await plan(input);
    expect(decision.plan).toBeDefined();
    expect(decision.plan!.context.messages.slice(0, -1)).toEqual(input.messages);
    expect(decision.plan!.context.messages).toHaveLength(2);
    expect(input.model.contextWindow).toBe(258_000);
  });

  it("still rejects excessive newly appended images with measured old-image usage", async () => {
    const input = measuredImageFixture();
    const newImages: Context["messages"][number] = { role: "user", timestamp: 2,
      content: Array.from({ length: 12 }, () => ({ type: "image" as const,
        mimeType: "image/png", data: "tiny-but-unknown-vision-cost" })) };
    expect(await plan({ ...input, messages: [...input.messages, newImages] }))
      .toEqual({ fallbackReason: "insufficient_capacity" });
  });

  it.each([undefined, NaN, Infinity, -Infinity, -1, 0])(
    "uses conservative whole-request image sizing for unusable measured input %s", async (inputTokens) => {
      const input = measuredImageFixture();
      input.snapshot.inputTokens = inputTokens;
      expect(await plan(input)).toEqual({ fallbackReason: "insufficient_capacity" });
    },
  );
});


it("sizes large image payloads without materializing them in a JSON estimate", async () => {
  const f = fixture();
  f.context.messages[0].content = [{ type: "image", mimeType: "image/png", data: "A".repeat(1_000_000) }];
  const snapshot = captureCompactionRequest(model, f.context, {});
  const original = JSON.stringify;
  let largestSerialization = 0;
  const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
    const serialized = original(...args);
    largestSerialization = Math.max(largestSerialization, serialized?.length ?? 0);
    return serialized;
  });
  try {
    expect(await plan({ snapshot, messages: f.context.messages })).toEqual({ fallbackReason: "insufficient_capacity" });
    expect(largestSerialization).toBeLessThan(100_000);
  } finally { spy.mockRestore(); }
});
