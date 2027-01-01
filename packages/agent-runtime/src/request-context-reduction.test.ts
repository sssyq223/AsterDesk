import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateDurableContextTokens } from "./request-context-reduction.js";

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
