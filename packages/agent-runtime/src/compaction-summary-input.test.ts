import { describe, expect, it } from "vitest";
import { convertToLlm, serializeConversation } from "./pi-runtime-messages.js";
import { estimateTokens } from "./pi-runtime-estimates.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryReserveTokens,
  COMPACTION_REDUCED_TOOL_RESULT_CHARS,
  COMPACTION_SUMMARY_MAX_CHUNKS,
  COMPACTION_SUMMARY_MAX_RETRIES,
  COMPACTION_SUMMARY_PROMPT_SAFETY_TOKENS,
  COMPACTION_SUMMARY_REQUEST_TIMEOUT_MS,
  COMPACTION_SUMMARY_RETRY_BASE_MS,
  COMPACTION_SUMMARY_RETRY_POLICY,
  estimatePromptTextTokens,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
  type CompactionSummaryInput,
} from "./compaction-summary-input.js";

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistant(
  content: Array<
    | { type: "text"; text: string }
    | { type: "thinking"; thinking: string }
    | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  >,
): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 2,
  } as AgentMessage;
}

function toolResult(text: string, id = "tool-1"): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "Read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  };
}

function input(
  messagesToSummarize: AgentMessage[],
  overrides: Partial<CompactionSummaryInput> = {},
): CompactionSummaryInput {
  return {
    messagesToSummarize,
    turnPrefixMessages: [],
    isSplitTurn: false,
    previousSummary: undefined,
    ...overrides,
  };
}

describe("COMPACTION_SUMMARY_RETRY_POLICY", () => {
  it("is a bounded, enabled pi-ai retry policy", () => {
    expect(COMPACTION_SUMMARY_RETRY_POLICY).toEqual({
      enabled: true,
      maxRetries: COMPACTION_SUMMARY_MAX_RETRIES,
      baseDelayMs: COMPACTION_SUMMARY_RETRY_BASE_MS,
    });
    expect(COMPACTION_SUMMARY_REQUEST_TIMEOUT_MS).toBe(120_000);
    expect(COMPACTION_SUMMARY_MAX_RETRIES).toBeGreaterThan(0);
    expect(COMPACTION_SUMMARY_MAX_RETRIES).toBeLessThanOrEqual(5);
  });
});

describe("text summary thinking policy", () => {
  it("sizes both history and split prefixes by visible evidence without changing replay", () => {
    const visible = { type: "text", text: "visible evidence" } as const;
    const reasoning = { type: "thinking", thinking: "reasoning".repeat(5000) } as const;
    const mixed = assistant([reasoning, visible]);
    const plain = assistant([visible]);
    const original = structuredClone(mixed);
    for (const split of [false, true]) {
      const prepare = (message: AgentMessage) => split
        ? input([user("q")], { isSplitTurn: true, turnPrefixMessages: [message] })
        : input([message]);
      expect(estimateSummaryPromptTokens(prepare(mixed))).toBe(estimateSummaryPromptTokens(prepare(plain)));
    }
    expect(serializeConversation(convertToLlm([assistant([reasoning])]))).toBe("");
    const hidden = assistant([reasoning]);
    const range = [hidden, mixed, hidden];
    expect(planSummaryChunks(input(range), { summaryInputLimit: 12, reserveTokens: 0 })).toEqual([range]);
    expect(estimateTokens(mixed)).toBeGreaterThan(estimateTokens(plain));
    expect(mixed).toEqual(original);
  });

  it("keeps full tool arguments when only thinking exceeds the chunk budget", () => {
    const call = { type: "toolCall", id: "t", name: "Read", arguments: { path: "proof.md" } } as const;
    const mixed = assistant([{ type: "thinking", thinking: "x".repeat(80_000) }, call]);
    const question = user("inspect");
    const result = toolResult("evidence", "t");
    const range = [question, mixed, result];
    const chunks = planSummaryChunks(input(range), { summaryInputLimit: 1200, reserveTokens: 200 });
    expect(chunks).toEqual([range]);
    expect(serializeConversation(convertToLlm(range))).toBe(
      serializeConversation(convertToLlm([question, assistant([call]), result]))
    );
  });
});

describe("estimateSummaryPromptTokens", () => {
  it("sizes the prompt pi serializes, not the raw messages", () => {
    // pi caps every tool result at 2 000 characters when it serializes the
    // conversation, so a 400 000-character result costs ~500 tokens of prompt,
    // not the ~100 000 the raw message estimate would report.
    const oversized = input([user("read it"), toolResult("x".repeat(400_000))]);
    const tokens = estimateSummaryPromptTokens(oversized);
    expect(tokens).toBeGreaterThan(400);
    expect(tokens).toBeLessThan(1_000);
  });

  it("counts the previous summary as part of the history request", () => {
    const base = input([user("ask")]);
    const carried = input([user("ask")], { previousSummary: "s".repeat(4_000) });
    expect(estimateSummaryPromptTokens(carried) - estimateSummaryPromptTokens(base)).toBe(
      1_000,
    );
  });

  it("uses the larger of the two requests on a split turn", () => {
    const history = [user("h".repeat(400))];
    const prefix = [user("p".repeat(4_000))];
    const split = input(history, { isSplitTurn: true, turnPrefixMessages: prefix });
    expect(estimateSummaryPromptTokens(split)).toBe(
      estimateSummaryPromptTokens(input(prefix)),
    );
    // The turn prefix only counts when pi will actually summarize it.
    const unsplit = input(history, { isSplitTurn: false, turnPrefixMessages: prefix });
    expect(estimateSummaryPromptTokens(unsplit)).toBe(estimateSummaryPromptTokens(input(history)));
  });
});

// Independent oracle for the existing cached-summary heuristic: UTF-16
// non-ASCII code units cost one token; ASCII costs one token per four units.
function conservativeTextTokens(text: string): number {
  const nonAscii = text.length - text.replace(/[^\x00-\x7f]/g, "").length;
  return Math.ceil((text.length - nonAscii) / 4) + nonAscii;
}

function serializedTokens(messages: AgentMessage[], previousSummary = ""): number {
  return conservativeTextTokens(serializeConversation(convertToLlm(messages)) + previousSummary);
}

describe("non-ASCII summary sizing", () => {
  it.each(["", "a", "abcd", "abcde", "abc中", "café", "😀", "\ud800"])(
    "matches the cached-summary text heuristic for %j", (text) => {
      expect(estimatePromptTextTokens(text)).toBe(conservativeTextTokens(text));
    },
  );

  it("reserves previous-summary text or the output budget, whichever is larger", () => {
    expect(compactionSummaryReserveTokens({ outputBudget: 800 })).toBe(800);
    expect(compactionSummaryReserveTokens({ previousSummary: "a".repeat(4_000), outputBudget: 800 })).toBe(1_000);
    expect(compactionSummaryReserveTokens({ previousSummary: "旧".repeat(4_000), outputBudget: 800 })).toBe(4_000);
  });

  it("keeps pi's existing tool-result cap and counts the non-ASCII serialized prefix", () => {
    const message = toolResult("中".repeat(400_000));
    const original = JSON.stringify(message);
    expect(estimateSummaryPromptTokens(input([message]))).toBe(serializedTokens([message]));
    expect(estimateSummaryPromptTokens(input([message]))).toBeGreaterThan(2_000);
    expect(estimateSummaryPromptTokens(input([message]))).toBeLessThan(2_100);
    expect(JSON.stringify(message)).toBe(original);
  });

  it("keeps original mixed-language tool calls and thinking in memory across chunks", () => {
    const messages = Array.from({ length: 8 }, (_, index) => assistant([
      { type: "thinking", thinking: "確認した根拠".repeat(20) },
      { type: "toolCall", id: `write-${index}`, name: "Write", arguments: {
        path: `資料-${index}.md`, content: "English 中文 日本語 한국어 ".repeat(60),
      } },
    ]));
    const original = JSON.stringify(messages);
    const chunks = planSummaryChunks(input(messages), { summaryInputLimit: 2_400, reserveTokens: 400 });
    expect(chunks).toBeDefined();
    expect(chunks!.length).toBeGreaterThan(1);
    expect(chunks!.flat().every((message, index) => message === messages[index])).toBe(true);
    expect(chunks!.flat()).toEqual(messages);
    for (const chunk of chunks!) expect(serializedTokens(chunk)).toBeLessThan(2_000);
    expect(JSON.stringify(messages)).toBe(original);
  });

  it.each([
    ["Han", "保留完整上下文".repeat(800)],
    ["kana", "ひらがなカタカナ".repeat(800)],
    ["Hangul", "컨텍스트보존".repeat(800)],
    ["mixed", "English context 中文 and 日本語 한국어 café 😀\n".repeat(800)],
  ])("counts %s in the real serialized prompt", (_label, text) => {
    const messages = [user(text)];
    expect(estimateSummaryPromptTokens(input(messages))).toBe(serializedTokens(messages));
  });

  it("counts non-ASCII previous summaries and split-turn prefixes separately", () => {
    const messages = [user("history")];
    const previousSummary = "旧摘要".repeat(2_000);
    const prefix = [user("現在の依頼".repeat(1_000))];
    expect(estimateSummaryPromptTokens(input(messages, {
      previousSummary, isSplitTurn: true, turnPrefixMessages: prefix,
    }))).toBe(Math.max(serializedTokens(messages, previousSummary), serializedTokens(prefix)));
  });

  it("splits mixed-language history into bounded, contiguous requests without changing source", () => {
    const messages = Array.from({ length: 12 }, (_, index) =>
      user(`note ${index}: ${"中文 context 日本語 한국어 ".repeat(60)}`),
    );
    const previousSummary = "前の摘要".repeat(100);
    const original = JSON.stringify(messages);
    const preparation = input(messages.slice(0, 8), {
      previousSummary, isSplitTurn: true, turnPrefixMessages: messages.slice(8),
    });
    const chunks = planSummaryChunks(preparation, {
      summaryInputLimit: 2_400, reserveTokens: 400,
    });
    expect(chunks).toBeDefined();
    expect(chunks!.length).toBeGreaterThan(1);
    expect(chunks!.flat()).toEqual(messages);
    expect(chunks!.flat().every((message, index) => message === messages[index])).toBe(true);
    for (const chunk of chunks!) {
      expect(serializedTokens(chunk, previousSummary)).toBeLessThan(2_400);
    }
    expect(JSON.stringify(messages)).toBe(original);
  });

  it("reserves the complete previous summary even when the caller underestimates it", () => {
    const previousSummary = "旧".repeat(9_000);
    const messages = Array.from({ length: 8 }, () => user("x".repeat(1_200)));
    const chunks = planSummaryChunks(input(messages, { previousSummary }), {
      summaryInputLimit: 10_000, reserveTokens: 2_250,
    });
    expect(chunks).toBeDefined();
    expect(chunks!.flat()).toEqual(messages);
    for (const chunk of chunks!) {
      expect(serializedTokens(chunk, previousSummary)).toBeLessThan(10_000);
    }
  });

  it.each([
    ["user text", user("中".repeat(9_000))],
    ["long tool arguments", assistant([{ type: "toolCall", id: "edit", name: "Write",
      arguments: { path: "说明.md", content: "保留".repeat(4_500) } }])],
  ])("refuses oversized %s without truncating or mutating it", (_label, message) => {
    const original = JSON.stringify(message);
    expect(planSummaryChunks(input([message]), {
      summaryInputLimit: 10_000, reserveTokens: 1_000,
    })).toBeUndefined();
    expect(JSON.stringify(message)).toBe(original);
    expect(estimateSummaryPromptTokens(input([message]))).toBe(serializedTokens([message]));
  });

  it("retains the raw-message safety floor for oversized tool output", () => {
    const message = toolResult("x".repeat(200_000));
    const original = JSON.stringify(message);
    expect(planSummaryChunks(input([message]), {
      summaryInputLimit: 10_000, reserveTokens: 1_000,
    })).toBeUndefined();
    expect(JSON.stringify(message)).toBe(original);
  });
});

describe("reduceSummaryInput", () => {
  it("returns undefined when there is nothing to reduce", () => {
    const small = input([
      user("ask"),
      assistant([{ type: "text", text: "answer" }]),
      toolResult("short"),
    ]);
    expect(reduceSummaryInput(small)).toBeUndefined();
  });

  it("keeps a bounded prefix of each tool result and marks the cut", () => {
    const reduced = reduceSummaryInput(
      input([user("ask"), toolResult("a".repeat(10_000)), toolResult("b".repeat(10_000), "tool-2")]),
    );
    expect(reduced).toBeDefined();
    const results = reduced!.messagesToSummarize.filter(
      (message) => message.role === "toolResult",
    );
    expect(results).toHaveLength(2);
    for (const result of results) {
      const text = (result as { content: Array<{ text: string }> }).content[0].text;
      expect(text.startsWith("a".repeat(10)) || text.startsWith("b".repeat(10))).toBe(true);
      expect(text).toMatch(/truncated for the summary request\]$/);
      expect(text.length).toBeLessThan(COMPACTION_REDUCED_TOOL_RESULT_CHARS + 100);
    }
  });

  it("drops assistant thinking but keeps text and tool calls", () => {
    const reduced = reduceSummaryInput(
      input([
        assistant([
          { type: "thinking", thinking: "long private reasoning" },
          { type: "text", text: "visible answer" },
          { type: "toolCall", id: "t1", name: "Read", arguments: { path: "a.txt" } },
        ]),
      ]),
    );
    expect(reduced).toBeDefined();
    const content = (reduced!.messagesToSummarize[0] as { content: Array<{ type: string }> })
      .content;
    expect(content.map((block) => block.type)).toEqual(["text", "toolCall"]);
  });

  it("does not mutate the input and never changes the message count", () => {
    const original = input([user("ask"), toolResult("z".repeat(5_000))]);
    const snapshot = JSON.stringify(original);
    const reduced = reduceSummaryInput(original);
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(reduced!.messagesToSummarize).toHaveLength(original.messagesToSummarize.length);
    expect(reduced!.messagesToSummarize[0]).toBe(original.messagesToSummarize[0]);
  });

  it("reduces the turn prefix of a split turn as well", () => {
    const reduced = reduceSummaryInput(
      input([user("older")], {
        isSplitTurn: true,
        turnPrefixMessages: [toolResult("q".repeat(5_000))],
      }),
    );
    expect(reduced).toBeDefined();
    expect(
      (reduced!.turnPrefixMessages[0] as { content: Array<{ text: string }> }).content[0].text
        .length,
    ).toBeLessThan(1_000);
  });
});

describe("compactionSummaryInputLimit", () => {
  it("leaves the summary its own output allowance and the prompt template", () => {
    const limit = compactionSummaryInputLimit({
      hardLimit: 100_000,
      requestHeadroom: 20_000,
      modelMaxTokens: 8_000,
    });

    expect(limit).toBe(
      120_000 - 8_000 - COMPACTION_SUMMARY_PROMPT_SAFETY_TOKENS,
    );
  });

  it("caps the output allowance at the model's own output budget", () => {
    const limit = compactionSummaryInputLimit({
      hardLimit: 1_000_000,
      requestHeadroom: 200_000,
      modelMaxTokens: 8_192,
    });

    expect(limit).toBe(1_200_000 - 8_192 - COMPACTION_SUMMARY_PROMPT_SAFETY_TOKENS);
  });
});

describe("planSummaryChunks", () => {
  const options = { summaryInputLimit: 10_000, reserveTokens: 1_000 };

  it("splits a range into contiguous chunks that each fit the request budget", () => {
    const messages = Array.from({ length: 40 }, (_, index) =>
      toolResult("t".repeat(2_000), `tool-${index}`),
    );

    const chunks = planSummaryChunks(input(messages), options);

    expect(chunks).toBeDefined();
    expect(chunks!.length).toBeGreaterThan(1);
    // Contiguous and complete: concatenating the chunks reproduces the range in
    // order, so every message the checkpoint files behind its boundary is
    // summarized by exactly one request.
    expect(chunks!.flat()).toEqual(messages);
    for (const chunk of chunks!) {
      expect(
        estimateSummaryPromptTokens(input(chunk, { previousSummary: "s".repeat(4_000) })),
      ).toBeLessThanOrEqual(options.summaryInputLimit);
    }
  });

  it("keeps a range that already fits as one chunk", () => {
    const messages = [user("read the log"), toolResult("short output")];

    expect(planSummaryChunks(input(messages), options)).toEqual([messages]);
  });

  it("refuses a single message that is larger than a chunk instead of truncating it", () => {
    const messages = [user("u".repeat(200_000))];

    const chunks = planSummaryChunks(input(messages), options);

    expect(chunks).toBeUndefined();
  });

  it("plans nothing for an empty range", () => {
    expect(planSummaryChunks(input([]), options)).toBeUndefined();
  });

  it("refuses a range that would need more requests than the bound allows", () => {
    const tiny = { summaryInputLimit: 100, reserveTokens: 0 };
    const messages = Array.from({ length: COMPACTION_SUMMARY_MAX_CHUNKS + 4 }, (_, index) =>
      user(`request ${index} ${"x".repeat(200)}`),
    );

    expect(planSummaryChunks(input(messages), tiny)).toBeUndefined();
  });

  it("splits a range with known-token messages by the same budget the guard uses", () => {
    const messages = Array.from({ length: 12 }, (_, index) =>
      user(`note ${index} ${"y".repeat(1_000)}`),
    );
    const perMessage = Math.ceil(estimateTokens(messages[0]!));

    // Four messages' worth of budget, less the planner's margin: three fit.
    const chunks = planSummaryChunks(input(messages), {
      summaryInputLimit: perMessage * 4,
      reserveTokens: 0,
    });

    expect(chunks!.map((chunk) => chunk.length)).toEqual([3, 3, 3, 3]);
  });
});

describe("addSummaryUsage", () => {
  const usage = (input: number, output: number) => ({
    input,
    output,
    cacheRead: 1,
    cacheWrite: 2,
    totalTokens: input + output,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
  });

  it("adds the requests one chunked summary took", () => {
    const total = addSummaryUsage(usage(10, 5), usage(20, 7));

    expect(total).toEqual({
      input: 30,
      output: 12,
      cacheRead: 2,
      cacheWrite: 4,
      totalTokens: 42,
      cost: { input: 0.2, output: 0.4, cacheRead: 0.6, cacheWrite: 0.8, total: 2 },
    });
  });

  it("keeps an optional field only when a request reported it", () => {
    const withReasoning = { ...usage(1, 1), reasoning: 4 };

    expect(addSummaryUsage(undefined, usage(1, 1))).not.toHaveProperty("reasoning");
    expect(addSummaryUsage(withReasoning, usage(1, 1))).toMatchObject({
      reasoning: 4,
    });
  });

  it("returns whichever side exists", () => {
    expect(addSummaryUsage(undefined, usage(1, 1))).toEqual(usage(1, 1));
    expect(addSummaryUsage(usage(1, 1), undefined)).toEqual(usage(1, 1));
    expect(addSummaryUsage(undefined, undefined)).toBeUndefined();
  });
});
