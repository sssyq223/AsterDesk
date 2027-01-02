import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateToolTokenUsage,
  calculateCacheRate,
  calculateTokenRate,
  responseGenerationTokenCount,
  calculateContextUsage,
  contextOccupancyTokens,
  contextUsageView,
  durableMessageContextTokens,
  estimateResponseOutputTokens,
  estimateToolTokenUsage,
  resolveContextUsageDisplay,
  resolveContextWindow,
  toolTokenUsage,
  usageTokenTotal,
  settleStoppedAssistantMetrics,
} from "../src/lib/context-usage.ts";

test("the inspector uses the working window and keeps actual token counts above it", () => {
  const usage = { inputTokens: 76_100, outputTokens: 0, totalTokens: 76_100 };
  assert.equal(calculateContextUsage(usage, 156_000, 76_100).usedPercent, 49);
  const over = calculateContextUsage(usage, 156_000, 162_000);
  assert.equal(over.usedPercent, 100);
  assert.equal(over.usedTokens, 162_000);
});

test("a non-empty checkpoint never renders as zero percent", () => {
  const context = calculateContextUsage(
    { inputTokens: 800, outputTokens: 200, totalTokens: 1_000 },
    312_000,
  );

  assert.equal(context.usedPercent, 1);
  assert.equal(context.remainingPercent, 99);
});

test("restore-time occupancy keeps the strongest request in one generation", () => {
  const messages = [
    {
      id: "full",
      role: "assistant",
      content: "full request",
      createdAt: new Date(1).toISOString(),
      usage: { inputTokens: 288_415, outputTokens: 1, totalTokens: 288_416 },
    },
    {
      id: "reduced",
      role: "assistant",
      content: "reduced request",
      createdAt: new Date(2).toISOString(),
      usage: { inputTokens: 73_678, outputTokens: 1, totalTokens: 73_679 },
    },
  ];

  assert.equal(durableMessageContextTokens(messages), 288_416);
});

test("context usage exposes the remaining ring percentage", () => {
  const context = calculateContextUsage(
    {
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    },
    128,
  );

  assert.equal(context.usedTokens, 100);
  assert.equal(context.remainingTokens, 28);
  assert.equal(context.usedPercent, 78);
  assert.equal(context.remainingPercent, 22);
  assert.equal(context.remainingRatio, 28 / 128);
});

test("active runtime context estimate overrides stale last-request occupancy", () => {
  const context = calculateContextUsage(
    { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
    128,
    96,
  );

  assert.equal(context.usedTokens, 96);
  assert.equal(context.remainingTokens, 32);
  assert.equal(context.usedPercent, 75);
  assert.equal(context.remainingPercent, 25);
});

test("context usage display preference picks the ring's leading figure", () => {
  const context = calculateContextUsage(
    { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    128,
  );

  const remaining = contextUsageView(context, "remaining");
  assert.equal(remaining.percent, 22);
  assert.equal(remaining.tokens, 28);
  assert.equal(remaining.ratio, 28 / 128);

  const used = contextUsageView(context, "used");
  assert.equal(used.percent, 78);
  assert.equal(used.tokens, 100);
  assert.equal(used.ratio, 100 / 128);
});

test("an absent or unrecognised display value keeps the remaining default", () => {
  assert.equal(resolveContextUsageDisplay(undefined), "remaining");
  assert.equal(resolveContextUsageDisplay("used"), "used");
  assert.equal(resolveContextUsageDisplay("remaining"), "remaining");
  assert.equal(resolveContextUsageDisplay("bogus"), "remaining");
  assert.equal(resolveContextUsageDisplay(null), "remaining");
});

test("context window prefers the selected model catalog over provider fallback", () => {
  const providerModels = {
    provider: [
      {
        modelId: "catalog-model",
        displayName: "Catalog model",
        providerId: "provider",
        contextWindow: 256_000,
        capabilities: ["text"],
        source: "discovered",
      },
      {
        modelId: "gpt-5.6-luna",
        displayName: "GPT-5.6 Luna",
        providerId: "provider",
        contextWindow: 1_050_000,
        capabilities: ["text"],
        source: "discovered",
      },
    ],
  };
  const providers = [
    {
      id: "provider",
      contextWindow: 64_000,
      models: [
        {
          id: "gpt-5.6-luna",
          contextWindow: 128_000,
          maxTokens: 8_192,
          thinkingLevels: [],
        },
      ],
    },
  ];

  assert.equal(
    resolveContextWindow("provider", "catalog-model", providerModels, providers),
    256_000,
  );
  assert.equal(
    resolveContextWindow("provider", "gpt-5.6-luna", providerModels, providers),
    1_050_000,
  );
  assert.equal(
    resolveContextWindow("provider", "unknown-model", providerModels, providers),
    64_000,
  );
});

test("context window uses the selected binding before the model list loads", () => {
  const providers = [
    {
      id: "provider",
      contextWindow: 128_000,
      models: [
        {
          id: "gpt-5.6-luna",
          contextWindow: 1_050_000,
          maxTokens: 128_000,
          thinkingLevels: [],
        },
      ],
    },
  ];

  assert.equal(
    resolveContextWindow("provider", "gpt-5.6-luna", {}, providers),
    1_050_000,
  );
});

test("context usage falls back to input and output when total is absent", () => {
  assert.equal(
    usageTokenTotal({ inputTokens: 12, outputTokens: 8, totalTokens: 0 }),
    20,
  );
});

test("occupancy sums last-request input, output, reasoning, and cache", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 80,
    cacheWriteTokens: 2,
    reasoningTokens: 3,
    totalTokens: 15,
  };
  assert.equal(contextOccupancyTokens(usage), 100);
  assert.equal(calculateContextUsage(usage, 200).usedTokens, 100);
  assert.equal(usageTokenTotal(usage), 15);
});

test("generation throughput includes provider reasoning tokens", () => {
  const generationTokens = responseGenerationTokenCount({ outputTokens: 1_200, reasoningTokens: 300 });
  assert.equal(generationTokens, 1_500);
  assert.equal(calculateTokenRate(generationTokens, 4_000), 375);
  assert.equal(calculateTokenRate(0, 4_000), undefined);
  assert.equal(calculateTokenRate(1_200, undefined), undefined);
});

test("stopped responses estimate both thinking and answer text", () => {
  const message = {
    id: "assistant-1",
    role: "assistant",
    content: "Partial answer",
    thinking: "Reasoning",
    createdAt: "2026-08-11T00:00:00.000Z",
    status: "streaming",
  };
  assert.equal(estimateResponseOutputTokens(message), 6);
  assert.deepEqual(
    settleStoppedAssistantMetrics(message, Date.parse("2026-08-11T00:00:02.500Z")),
    {
      ...message,
      responseDurationMs: 2_500,
      responseOutputTokens: 6,
    },
  );

  const reasoningUsage = {
    ...message,
    usage: { inputTokens: 10, outputTokens: 0, reasoningTokens: 8, totalTokens: 18 },
  };
  assert.deepEqual(
    settleStoppedAssistantMetrics(reasoningUsage, Date.parse("2026-08-11T00:00:02.500Z")),
    {
      ...reasoningUsage,
      responseDurationMs: 2_500,
      responseOutputTokens: undefined,
    },
  );
});

test("cache rate measures cached prompt tokens against the full prompt", () => {
  assert.equal(calculateCacheRate(100, 300), 75);
  assert.equal(calculateCacheRate(100, 300, 200), 50);
  assert.equal(calculateCacheRate(100, 300, -1), undefined);
  assert.equal(calculateCacheRate(100, 300, NaN), undefined);
  assert.equal(calculateCacheRate(100, 0), 0);
  assert.equal(calculateCacheRate(0, 100), 100);
  assert.equal(calculateCacheRate(100, undefined), undefined);
  assert.equal(calculateCacheRate(0, 0), undefined);
});

test("tool usage exposes argument and result estimates", () => {
  const message = {
    id: "tool-1",
    role: "tool",
    content: "result text",
    createdAt: new Date().toISOString(),
    toolName: "read",
    toolArgs: { path: "src/index.ts" },
    toolResult: { content: [{ type: "text", text: "result text" }] },
  };
  const usage = estimateToolTokenUsage(message);

  assert.ok(usage.argumentTokens > 0);
  assert.ok(usage.resultTokens > 0);
  assert.equal(usage.totalTokens, usage.argumentTokens + usage.resultTokens);
  assert.equal(usage.estimated, true);
  assert.deepEqual(toolTokenUsage({ ...message, toolUsage: usage }), usage);
});

test("tool usage aggregates repeated calls in first-seen order", () => {
  const messages = [
    {
      id: "tool-1",
      role: "tool",
      content: "first result",
      createdAt: new Date().toISOString(),
      toolName: "read",
      toolUsage: {
        argumentTokens: 10,
        resultTokens: 20,
        totalTokens: 30,
        estimated: true,
      },
      toolDurationMs: 100,
    },
    {
      id: "tool-2",
      role: "tool",
      content: "second result",
      createdAt: new Date().toISOString(),
      toolName: "bash",
      toolUsage: {
        argumentTokens: 4,
        resultTokens: 6,
        totalTokens: 10,
        estimated: true,
      },
      toolDurationMs: 250,
    },
    {
      id: "tool-3",
      role: "tool",
      content: "third result",
      createdAt: new Date().toISOString(),
      toolName: "read",
      toolUsage: {
        argumentTokens: 7,
        resultTokens: 13,
        totalTokens: 20,
        estimated: true,
      },
      toolDurationMs: 300,
    },
  ];

  assert.deepEqual(aggregateToolTokenUsage(messages), [
    {
      toolName: "read",
      callCount: 2,
      argumentTokens: 17,
      resultTokens: 33,
      totalTokens: 50,
      durationMs: 400,
      estimated: true,
    },
    {
      toolName: "bash",
      callCount: 1,
      argumentTokens: 4,
      resultTokens: 6,
      totalTokens: 10,
      durationMs: 250,
      estimated: true,
    },
  ]);
});
