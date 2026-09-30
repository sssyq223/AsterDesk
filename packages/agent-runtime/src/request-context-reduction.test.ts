import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  REQUEST_REDUCTION_ERROR_RESULT_CHARS,
  REQUEST_REDUCTION_RECENT_TOOL_RESULTS,
  REQUEST_REDUCTION_STALE_TOOL_RESULT_CHARS,
  estimateDurableContextTokens,
  reduceRequestContext,
} from "./request-context-reduction.js";

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistant(text: string, thinking = ""): AgentMessage {
  return {
    role: "assistant",
    content: [
      ...(thinking ? [{ type: "thinking" as const, thinking }] : []),
      { type: "text", text },
    ],
    api: "openai-completions",
    provider: "local",
    model: "local",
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

function assistantWithUsage(text: string, totalTokens: number): AgentMessage {
  const message = assistant(text) as Extract<AgentMessage, { role: "assistant" }>;
  return {
    ...message,
    usage: {
      ...message.usage,
      input: Math.max(0, totalTokens - 1),
      output: 1,
      totalTokens,
    },
  };
}

function toolResult(text: string, isError = false): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: `call-${text.slice(0, 4)}`,
    toolName: "Read",
    content: [{ type: "text", text }],
    isError,
    timestamp: 3,
  } as AgentMessage;
}

const pressured = { pressureTokens: 80, hardLimit: 100 };

describe("reduceRequestContext", () => {
  it("does not mutate or reduce a context below the pressure threshold", () => {
    const messages = [user("hello"), toolResult("short")];
    const result = reduceRequestContext(messages, {
      pressureTokens: 20,
      hardLimit: 100,
    });
    expect(result.messages).toBe(messages);
    expect(result.diagnostics.applied).toBe(false);
  });

  it("shortens only stale tool output while keeping the newest results longer", () => {
    const messages = [
      user("read the project"),
      toolResult("a".repeat(4_000)),
      toolResult("b".repeat(4_000)),
      toolResult("c".repeat(4_000)),
      toolResult("d".repeat(4_000)),
      toolResult("e".repeat(4_000)),
    ];
    const result = reduceRequestContext(messages, pressured);
    const results = result.messages.filter((message) => message.role === "toolResult");
    expect(result.diagnostics.applied).toBe(true);
    expect(result.diagnostics.toolResultsShortened).toBeGreaterThan(0);
    expect(results).toHaveLength(5);
    for (const [index, message] of results.entries()) {
      const text = (message as Extract<AgentMessage, { role: "toolResult" }>).content[0];
      if (text.type !== "text") continue;
      if (index < results.length - REQUEST_REDUCTION_RECENT_TOOL_RESULTS) {
        expect(text.text.length).toBeLessThanOrEqual(
          REQUEST_REDUCTION_STALE_TOOL_RESULT_CHARS + 100,
        );
      }
    }
  });

  it("uses a smaller cap for historical error output", () => {
    const result = reduceRequestContext(
      [user("retry"), toolResult("x".repeat(4_000), true)],
      pressured,
    );
    const message = result.messages[1] as Extract<AgentMessage, { role: "toolResult" }>;
    const text = message.content[0];
    expect(text.type).toBe("text");
    if (text.type === "text") {
      expect(text.text.length).toBeLessThanOrEqual(REQUEST_REDUCTION_ERROR_RESULT_CHARS + 100);
    }
  });

  it("removes private thinking blocks without changing visible assistant text", () => {
    const result = reduceRequestContext(
      [user("continue"), assistant("visible answer", "private reasoning"), toolResult("x".repeat(4_000))],
      pressured,
    );
    const message = result.messages[1] as Extract<AgentMessage, { role: "assistant" }>;
    expect(message.content).toEqual([{ type: "text", text: "visible answer" }]);
    expect(result.diagnostics.thinkingBlocksRemoved).toBe(1);
  });

  it("keeps the returned messages request-local", () => {
    const messages = [user("inspect"), toolResult("z".repeat(4_000))];
    const before = JSON.stringify(messages);
    const result = reduceRequestContext(messages, pressured);
    expect(JSON.stringify(messages)).toBe(before);
    expect(result.messages).not.toBe(messages);
  });
});

describe("estimateDurableContextTokens", () => {
  it("does not let reduced request usage lower the durable occupancy", () => {
    const messages = [
      user("continue"),
      assistantWithUsage("full request", 288_416),
      toolResult("tool output"),
      assistantWithUsage("reduced request", 73_679),
      toolResult("new output"),
    ];

    const durable = estimateDurableContextTokens(messages);

    expect(durable).toBeGreaterThanOrEqual(288_416);
    expect(durable).toBeGreaterThan(73_679);
  });

  it("resets naturally when the input starts at a new checkpoint", () => {
    const messages = [
      {
        role: "compactionSummary" as const,
        summary: "compact checkpoint",
        tokensBefore: 288_416,
        timestamp: 1,
      },
      user("continue"),
      assistantWithUsage("post-compaction request", 6_320),
    ];

    expect(estimateDurableContextTokens(messages)).toBe(6_320);
  });
});
