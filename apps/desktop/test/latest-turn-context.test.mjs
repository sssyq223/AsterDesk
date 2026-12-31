import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { latestTurnContextInspector, composerContextStyle } = await import(
  "../src/lib/latest-turn-context.ts"
);
const { calculateTokenRate } = await import("../src/lib/context-usage.ts");

test("the theme gets only the inspector's used fraction, never request totals or a pending estimate", () => {
  const style = (status) => composerContextStyle(latestTurnContextInspector([], {}, [], [], {
    isRunning: true, contextWindow: 1000, ...status,
  }));
  const ratio = value => ({ "--pi-context-used-ratio": value });
  assert.equal(composerContextStyle(undefined), undefined);
  assert.equal(composerContextStyle({ contextWindow: 0, contextTokens: 1 }), undefined);
  assert.equal(composerContextStyle({ contextWindow: 1000, contextTokens: NaN }), undefined);
  assert.equal(style({ contextUsageState: "estimated", contextTokens: 500 }), undefined);
  assert.equal(style({ contextUsageState: "awaiting", contextTokens: 10 }), undefined);
  assert.deepEqual(style({ contextUsageState: "awaiting", contextTokens: 10, contextDisplayTokens: 460 }), ratio(0.46));
  assert.deepEqual(style({ contextUsageState: "actual", contextTokens: 125 }), ratio(0.125));
  assert.deepEqual(style({ contextTokens: 0 }), ratio(0));
  assert.deepEqual(style({ contextTokens: 1001 }), ratio(1));
});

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
  ],
};
const providers = [{ id: "provider", contextWindow: 64_000, models: [] }];

function message(id, role, content, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: "2026-09-08T00:00:00.000Z",
    ...extra,
  };
}

test("cache rate keeps a cold request in the user turn across compaction", () => {
  const cold = message("cold", "assistant", "tool request", {
    usage: { inputTokens: 90_000, cacheReadTokens: 10_000, outputTokens: 1, totalTokens: 100_001 },
  });
  const warm = message("warm", "assistant", "done", {
    usage: { inputTokens: 1_000, cacheReadTokens: 99_000, outputTokens: 1, totalTokens: 100_001 },
  });
  const messages = [message("u", "user", "work"), cold, warm];
  const mark = { id: "cp", throughMessageId: cold.id, generation: 1 };
  const view = latestTurnContextInspector(messages, {}, [], [mark], {
    isRunning: false, contextWindow: 128_000, contextTokens: 60_000,
  });
  assert.equal(view.usage.cacheReadTokens, 99_000);
  assert.equal(view.turnCacheRate, 55);
  assert.equal(view.contextTokens, 60_000);
  assert.equal(view.contextWindow, 128_000);
});

test("turn cache rate resets for a new prompt and requires its history boundary", () => {
  const warm = message("warm", "assistant", "done", {
    usage: { inputTokens: 1_000, cacheReadTokens: 99_000, outputTokens: 1, totalTokens: 100_001 },
  });
  const inspect = messages => latestTurnContextInspector(messages, {}, []);
  assert.equal(inspect([warm]).turnCacheRate, undefined, "a paged tail is not a complete turn");
  assert.equal(inspect([message("u", "user", "work"), warm]).turnCacheRate, 99);
  assert.equal(inspect([
    message("u", "user", "work"), warm, message("next", "user", "next task"),
    message("stream", "assistant", "", { status: "streaming" }),
  ]).turnCacheRate, undefined);
});

test("turn cache rate excludes delegates, keeps steering, and rejects incomplete cache metadata", () => {
  const reported = message("reported", "assistant", "tool request", {
    usage: { inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 200, outputTokens: 1, totalTokens: 601 },
  });
  const messages = [
    message("u", "user", "work"), reported,
    message("steer", "user", "also check", { steering: true }),
    message("delegate", "assistant", "child", {
      parentToolCallId: "task", usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 1, totalTokens: 10_001 },
    }),
  ];
  assert.equal(latestTurnContextInspector(messages, {}, []).turnCacheRate, 50);
  messages.push(message("unknown", "assistant", "done", {
    usage: { inputTokens: 100, outputTokens: 1, totalTokens: 101 },
  }));
  assert.equal(latestTurnContextInspector(messages, {}, []).turnCacheRate, undefined);
});

test("turn cache rate weights token volume and retains reported aborted requests", () => {
  const messages = [
    message("u", "user", "work"),
    message("cold", "assistant", "partial", {
      status: "aborted",
      usage: { inputTokens: 90_000, cacheReadTokens: 10_000, outputTokens: 1, totalTokens: 100_001 },
    }),
    message("warm", "assistant", "tool request", {
      usage: { inputTokens: 100, cacheReadTokens: 9_900, outputTokens: 1, totalTokens: 10_001 },
    }),
  ];
  const inspect = () => latestTurnContextInspector(messages, {}, []).turnCacheRate;
  assert.equal(inspect(), 18, "19.9k cache reads / 110k prompt tokens, not a mean of 10% and 99%");
  messages.push(message("pending", "assistant", "", { status: "streaming" }));
  assert.equal(inspect(), 18);
  messages[messages.length - 1] = message("pending", "assistant", "done", { status: "complete" });
  assert.equal(inspect(), undefined, "a completed response without usage cannot silently disappear");
});

test("latest turn inspector returns nothing without parent usage", () => {
  assert.equal(latestTurnContextInspector([], providerModels, providers), undefined);
  assert.equal(
    latestTurnContextInspector(
      [
        message("u1", "user", "hi"),
        message("a1", "assistant", "hello"),
        message("delegate", "assistant", "nested", {
          parentToolCallId: "task-1",
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        }),
      ],
      providerModels,
      providers,
    ),
    undefined,
  );
});

test("latest turn inspector keeps the newest usage-bearing turn", () => {
  const completed = message("a1", "assistant", "hello", {
    createdAt: "2026-09-08T00:00:01.000Z",
    providerId: "provider",
    modelId: "catalog-model",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    responseDurationMs: 1000,
    responseGenerationTokens: 5,
  });
  const streaming = message("a2", "assistant", "partial", {
    createdAt: "2026-09-08T00:00:03.000Z",
    status: "streaming",
  });
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "hi", { createdAt: "2026-09-08T00:00:00.000Z" }),
      completed,
      message("u2", "user", "again", { createdAt: "2026-09-08T00:00:02.000Z" }),
      streaming,
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 15);
  assert.equal(inspector?.turnUsage.totalTokens, 15);
  assert.equal(inspector?.contextWindow, 256_000);
  assert.equal(inspector?.responseDurationMs, 1000);
  assert.equal(inspector?.tools.length, 0);
  assert.equal(composerContextStyle(inspector), undefined, "request usage alone is not occupancy");
});

test("stopped throughput uses the output estimate when provider usage reports zero output", () => {
  const inspector = latestTurnContextInspector([
    message("u1", "user", "continue"),
    message("stopped", "assistant", "Partial response", {
      status: "aborted",
      usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
      responseDurationMs: 2_000,
      responseOutputTokens: 20,
    }),
  ], providerModels, providers);

  assert.equal(inspector?.usage.outputTokens, 0);
  assert.equal(inspector?.responseGenerationTokens, 20);
  assert.equal(inspector?.responseOutputEstimated, true);
  assert.equal(calculateTokenRate(inspector.responseGenerationTokens, inspector.responseDurationMs), 10);
});

test("latest turn inspector ignores later subagent usage", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "delegate"),
      message("a1", "assistant", "working", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        responseDurationMs: 2000,
        responseOutputTokens: 20,
      }),
      message("task", "tool", "spawned", {
        toolName: "Task",
        toolCallId: "task-1",
      }),
      message("delegate", "assistant", "done", {
        parentToolCallId: "task-1",
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
        responseDurationMs: 100,
        responseOutputTokens: 1,
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 100);
  assert.equal(inspector?.responseDurationMs, 2000);
  assert.equal(inspector?.tools.map((tool) => tool.toolName).join(","), "Task");
});

test("latest turn inspector keeps the usage-bearing turn's tools over a later stream", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "read it"),
      message("a1", "assistant", "reading", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        responseDurationMs: 1000,
        responseOutputTokens: 5,
      }),
      message("read", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
      message("u2", "user", "again"),
      message("a2", "assistant", "partial", { status: "streaming" }),
      message("bash", "tool", "", {
        toolName: "Bash",
        toolCallId: "bash-1",
        toolStatus: "running",
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 15);
  assert.equal(inspector?.tools.map((tool) => tool.toolName).join(","), "Read");
  assert.equal(inspector?.responseDurationMs, 1000);
});

test("latest turn inspector does not merge compaction-split assistant turns", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "overflow"),
      message("a1", "assistant", "failed", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
      message("a2", "assistant", "retried", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
        responseDurationMs: 1500,
        responseOutputTokens: 8,
      }),
    ],
    providerModels,
    providers,
    [
      {
        id: "mark-1",
        generation: 1,
        summaryTokens: 40,
        throughMessageId: "a1",
        summarized: true,
      },
    ],
  );

  assert.equal(inspector?.usage.totalTokens, 28);
  assert.equal(inspector?.turnUsage.totalTokens, 28);
  assert.equal(inspector?.responseDurationMs, 1500);
});

test("latest turn inspector keeps last-request usage beside the turn sum", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "read it"),
      message("a1", "assistant", "reading", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: {
          inputTokens: 50_000,
          outputTokens: 1_000,
          cacheReadTokens: 1_500,
          totalTokens: 52_500,
        },
      }),
      message("read", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
      message("a2", "assistant", "done", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: {
          inputTokens: 7_300,
          outputTokens: 800,
          cacheReadTokens: 50_000,
          totalTokens: 58_100,
        },
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.cacheReadTokens, 50_000);
  assert.equal(inspector?.usage.inputTokens, 7_300);
  assert.equal(inspector?.turnUsage.cacheReadTokens, 51_500);
  assert.equal(inspector?.turnUsage.inputTokens, 57_300);
});

test("latest turn inspector prefers the active runtime budget while a turn is running", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "continue"),
      message("a1", "assistant", "working", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 267_300, outputTokens: 0, totalTokens: 267_300 },
      }),
    ],
    {
      provider: [
        {
          modelId: "catalog-model",
          displayName: "GPT-5.5",
          providerId: "provider",
          contextWindow: 1_050_000,
          capabilities: ["text"],
          source: "discovered",
        },
      ],
    },
    providers,
    [],
    { isRunning: true, contextWindow: 300_000, contextTokens: 287_000 },
  );

  assert.equal(inspector?.contextWindow, 300_000);
  assert.equal(inspector?.contextTokens, 287_000);
});

test("confirmed occupancy publishes the durable ledger, not one reduced request", () => {
  // The provider only reports what a single request carried, and that request is
  // reduced before it is sent. Publishing that value froze the ring in the
  // sixties while the ledger that triggers compaction already sat at 90%, so a
  // turn compacted without the ring ever appearing full.
  const messages = [
    message("u1", "user", "hi", { providerId: "provider", modelId: "catalog-model" }),
    message("a1", "assistant", "hello", {
      providerId: "provider",
      modelId: "catalog-model",
      usage: { inputTokens: 98_000, outputTokens: 10, totalTokens: 98_010 },
    }),
  ];
  const confirmed = latestTurnContextInspector(
    messages, providerModels, providers, [],
    {
      isRunning: true,
      contextWindow: 200_000,
      contextUsageState: "actual",
      contextDisplayTokens: 98_000, // what the reduced request reported
      contextTokens: 179_000, // the ledger automatic compaction reads
    },
  );
  // The discriminating assertion: the ledger (179k) and the reduced request
  // (98k) must not be interchangeable here.
  assert.equal(confirmed?.contextTokens, 179_000, "confirmed usage publishes the ledger");
  // At the checkpoint install the working set is replaced, so the new ledger is
  // already small. The ring holds the last confirmed value for that moment and
  // the next confirmed request performs the single drop.
  const awaiting = latestTurnContextInspector(
    messages, providerModels, providers, [],
    {
      isRunning: true,
      contextWindow: 200_000,
      contextUsageState: "awaiting",
      contextDisplayTokens: 191_000,
      contextTokens: 30_000,
    },
  );
  assert.equal(awaiting?.contextTokens, 191_000, "awaiting holds the confirmed value until confirmation");

  // A local estimate is not occupancy: stay unknown rather than show a guess.
  const estimated = latestTurnContextInspector(
    messages, providerModels, providers, [],
    {
      isRunning: true,
      contextWindow: 200_000,
      contextUsageState: "estimated",
      contextDisplayTokens: 179_000,
      contextTokens: 179_000,
    },
  );
  assert.equal(estimated?.contextTokens, undefined, "an estimate is not occupancy");
});

test("latest turn inspector exposes request-side reduction diagnostics", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "continue"),
      message("a1", "assistant", "done", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 7_000, outputTokens: 200, totalTokens: 7_200 },
      }),
    ],
    providerModels,
    providers,
    [],
    {
      isRunning: false,
      contextWindow: 256_000,
      contextTokens: 7_200,
      contextDiagnostics: {
        durableTokens: 7_200,
        requestTokens: 4_100,
        toolResultsShortened: 3,
        thinkingBlocksRemoved: 2,
      },
    },
  );

  assert.deepEqual(inspector?.contextDiagnostics, {
    durableTokens: 7_200,
    requestTokens: 4_100,
    toolResultsShortened: 3,
    thinkingBlocksRemoved: 2,
  });
  assert.equal(inspector?.contextWindow, 256_000);
  assert.equal(inspector?.contextTokens, 7_200);
});

test("historical request peaks cannot stand in for restored durable occupancy", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "continue"),
      message("a1", "assistant", "full request", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 288_415, outputTokens: 1, totalTokens: 288_416 },
      }),
      message("a2", "assistant", "reduced request", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 73_678, outputTokens: 1, totalTokens: 73_679 },
      }),
    ],
    providerModels,
    providers,
  );

  assert.equal(inspector?.usage.totalTokens, 73_679);
  assert.equal(inspector?.contextTokens, undefined);
});

test("a compaction boundary alone does not fabricate a runtime estimate", () => {
  const inspector = latestTurnContextInspector(
    [
      message("u1", "user", "old"),
      message("a1", "assistant", "pre-compaction", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 288_415, outputTokens: 1, totalTokens: 288_416 },
      }),
      message("u2", "user", "continue"),
      message("a2", "assistant", "post-compaction", {
        providerId: "provider",
        modelId: "catalog-model",
        usage: { inputTokens: 9_749, outputTokens: 1, totalTokens: 9_750 },
      }),
    ],
    providerModels,
    providers,
    [
      {
        id: "mark-1",
        generation: 1,
        summaryTokens: 1_019,
        throughMessageId: "a1",
        summarized: false,
        fallback: "retained_tail",
      },
    ],
  );

  assert.equal(inspector?.contextTokens, undefined);
});


test("pending display slots do not reset usage and completed retries use actual coverage", () => {
  const messages = [message("u", "user", "task"),
    message("a1", "assistant", "first", { providerId: "provider", modelId: "catalog-model", usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }),
    message("a2", "assistant", "later", { providerId: "provider", modelId: "catalog-model", usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 } })];
  const mark = { id: "slot", throughMessageId: "a1", generation: 0, summaryTokens: 0, summarized: false, phase: "running", attempt: 2 };
  const inspect = marks => latestTurnContextInspector(messages, providerModels, providers, marks);
  assert.deepEqual(inspect([mark]), inspect([]));
  const completed = { ...mark, phase: undefined, generation: 1, contextThroughMessageId: "a2" };
  assert.deepEqual(inspect([completed]), inspect([{ ...completed, throughMessageId: "a2", contextThroughMessageId: undefined }]));
});
