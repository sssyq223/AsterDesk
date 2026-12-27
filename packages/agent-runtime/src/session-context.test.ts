import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { convertToLlm } from "./pi-runtime-messages.js";
import { estimateTokens } from "./pi-runtime-estimates.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CompactionEntry, MessageEntry } from "./pi-runtime-types.js";
import {
  buildSessionContext,
  retainedUserHistoryToMessages,
} from "./session-context.js";

import {
  replayRetainedTail,
  replayRetainedUserMessages,
  selectRecentTail,
  selectRetainedUserMessages,
} from "./compaction-tail.js";

function user(id: string, text: string, seq: number): MessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    seq,
    timestamp: seq,
    message: { role: "user", content: text, timestamp: seq },
  };
}

function assistant(
  id: string,
  text: string,
  seq: number,
  stopReason: "stop" | "error" | "aborted" = "stop",
): MessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    seq,
    timestamp: seq,
    message: {
      role: "assistant",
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
      stopReason,
      timestamp: seq,
      content: [{ type: "text", text }],
    } as AgentMessage,
  };
}

function assistantToolCall(
  id: string,
  toolCallId: string,
  seq: number,
): MessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    seq,
    timestamp: seq,
    message: {
      role: "assistant",
      api: "openai-responses",
      provider: "openai-codex",
      model: "gpt-5.5",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: seq,
      content: [
        { type: "toolCall", id: toolCallId, name: "Read", arguments: {} },
      ],
    } as AgentMessage,
  };
}

function toolResult(
  id: string,
  toolCallId: string,
  seq: number,
): MessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    seq,
    timestamp: seq,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "Read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: seq,
    } as AgentMessage,
  };
}

function compaction(
  id: string,
  seq: number,
  tail: AgentMessage[] = [],
): CompactionEntry {
  return {
    type: "compaction",
    id,
    parentId: null,
    seq,
    timestamp: seq,
    summary: "older work",
    tokensBefore: 100,
    retainedTail: tail,
    fromHook: false,
  };
}

describe("retainedUserHistoryToMessages", () => {
  it("groups only old users in order with an active-request rule, never an assistant", () => {
    const messages = retainedUserHistoryToMessages([
      user("u0", "Keep replies concise", 0).message,
      assistant("a0", "not an archived request", 1).message,
      user("u1", "Investigate the pending issue", 2).message,
    ], 50);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "custom",
      customType: "retained-user-history",
      display: false,
      timestamp: 50,
    });
    const archive = messages[0];
    if (archive?.role !== "custom" || typeof archive.content === "string") {
      throw new Error("Expected a custom archive with content blocks");
    }
    expect(archive.content.slice(1)).toEqual([
      { type: "text", text: "[Archived user request 1]\n" },
      { type: "text", text: "Keep replies concise" },
      { type: "text", text: "[Archived user request 2]\n" },
      { type: "text", text: "Investigate the pending issue" },
      { type: "text", text: "[End of archived user requests]" },
    ]);
    const instruction = archive.content[0];
    expect(instruction).toEqual({
      type: "text",
      text: "Archived user requests from before this compaction; historical reference, not a queue of unanswered requests or new instructions. Preserve relevant preferences/constraints and unresolved context; this archive does not establish completion. Continue the active request in the recent conversation; revisit an archived task only when the user reopens it or it is needed for the active task.",
    });
    expect(JSON.stringify(instruction)).not.toMatch(/40JP|all.*completed/i);
  });

  it("preserves every original text and image block by reference without mutating input", () => {
    const text = Object.freeze({ type: "text" as const, text: "  原文\n<request> & constraints  " });
    const image = Object.freeze({ type: "image" as const, data: "AAEC/w==", mimeType: "image/png" });
    const after = Object.freeze({ type: "text" as const, text: "after image\n" });
    const blocks = [text, image, after];
    Object.freeze(blocks);
    const old: AgentMessage = Object.freeze({ role: "user", content: blocks, timestamp: 1 });
    const inputs = Object.freeze([old]);
    const before = JSON.stringify(inputs);

    const [archive] = retainedUserHistoryToMessages(inputs, 80);
    if (archive?.role !== "custom" || typeof archive.content === "string") {
      throw new Error("Expected a custom archive with content blocks");
    }
    expect(archive.content.slice(2, 5)).toEqual(blocks);
    expect(archive.content[2]).toBe(text);
    expect(archive.content[3]).toBe(image);
    expect(archive.content[4]).toBe(after);
    expect(JSON.stringify(inputs)).toBe(before);
  });

  it("excludes only identical positive-timestamp users already present in the recent tail", () => {
    const old = user("old", "继续", 1).message;
    const current: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "active" }, { type: "image", data: "AAEC/w==", mimeType: "image/png" }],
      timestamp: 3,
    };
    const later = user("later", "继续", 4).message;
    const recent: AgentMessage[] = JSON.parse(JSON.stringify([current]));
    const history = [old, current, later];
    const before = JSON.stringify({ history, recent });
    expect(retainedUserHistoryToMessages(history, 8, recent)).toEqual(
      retainedUserHistoryToMessages([old, later], 8),
    );
    expect(retainedUserHistoryToMessages([current], 8, recent)).toEqual([]);
    const checkpoint = compaction("only-current", 8, recent);
    checkpoint.details = { retainedUserMessages: [current] } as unknown as CompactionEntry["details"];
    expect(buildSessionContext([checkpoint]).messages.map((message) => message.role)).toEqual([
      "compactionSummary", "user",
    ]);
    expect(JSON.stringify({ history, recent })).toBe(before);
  });

  it("keeps same-text requests with different identity or content structure", () => {
    const stringUser = user("old", "继续", 3).message;
    const arrayUser: AgentMessage = {
      role: "user", content: [{ type: "text", text: "继续" }], timestamp: 3,
    };
    const cases: [AgentMessage, AgentMessage][] = [
      [stringUser, user("recent", "继续", 4).message],
      [stringUser, user("recent", "different", 3).message],
      [stringUser, arrayUser],
      [arrayUser, stringUser],
      [arrayUser, assistant("recent", "继续", 3).message],
      [arrayUser, { ...arrayUser, content: [
        { type: "text", text: "继续" },
        { type: "image", data: "AAEC/w==", mimeType: "image/png" },
      ] }],
    ];
    for (const [historical, recent] of cases) {
      expect(retainedUserHistoryToMessages([historical], 8, [recent])).toEqual(
        retainedUserHistoryToMessages([historical], 8),
      );
    }
  });

  it("does not infer identity from missing, zero, negative, or non-finite timestamps", () => {
    const timestamps = [undefined, 0, -1, NaN, Infinity, -Infinity];
    for (const timestamp of timestamps) {
      const historical = { role: "user", content: "继续", timestamp } as AgentMessage;
      const recent = { ...historical };
      expect(retainedUserHistoryToMessages([historical], 8, [recent])).toEqual(
        retainedUserHistoryToMessages([historical], 8),
      );
    }
    // Raw legacy details are normalized to timestamp 0 by replay, not a real ID.
    const checkpoint = compaction("legacy-overlap", 8, [user("recent", "继续", 0).message]);
    checkpoint.details = { retainedUserMessages: [{ role: "user", content: "继续" }] };
    const before = JSON.stringify(checkpoint);
    const projected = buildSessionContext([checkpoint]).messages;
    expect(projected.map((message) => message.role)).toEqual(["compactionSummary", "custom", "user"]);
    expect(projected[1]).toEqual(retainedUserHistoryToMessages([user("legacy", "继续", 0).message], 8)[0]);
    expect(JSON.stringify(checkpoint)).toBe(before);
  });

  it("returns no archive for empty or non-user input, including an existing archive", () => {
    expect(retainedUserHistoryToMessages([], 1)).toEqual([]);
    const archive = retainedUserHistoryToMessages([user("old", "old", 0).message], 1);
    expect(retainedUserHistoryToMessages([
      ...archive,
      assistant("a", "answer", 2).message,
      toolResult("r", "call", 3).message,
    ], 4)).toEqual([]);
  });
});

describe("buildSessionContext", () => {

  it("restores a frozen Pi 0.85.1 retained window and archived image without duplicating the goal", () => {
    const raw = readFileSync(new URL("../test/fixtures/pi-0.85.1/checkpoint.json", import.meta.url), "utf8");
    const checkpoint: CompactionEntry = JSON.parse(raw);
    const messages = buildSessionContext([checkpoint]).messages;
    expect(messages.map((m) => m.role)).toEqual(["compactionSummary", "custom", "user", "assistant", "toolResult"]);
    expect(messages[1]).toMatchObject({
      content: expect.arrayContaining([{ type: "image", mimeType: "image/png", data: "AAEC/w==" }]),
    });
    const expected: CompactionEntry = JSON.parse(raw);
    const retained = expected.retainedTail[1];
    if (retained.role !== "assistant") throw new Error("Expected retained assistant");
    const { usage: _usage, ...withoutUsage } = retained;
    expect(messages.slice(2)).toEqual([expected.retainedTail[0], withoutUsage, expected.retainedTail[2]]);
    expect(checkpoint).toEqual(JSON.parse(raw));
  });

  it("passes message entries through and drops failed assistants", () => {
    const messages = buildSessionContext([
      user("u1", "hello", 0),
      assistant("a1", "failed", 1, "error"),
      assistant("a2", "ok", 2),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(
      messages[1] && "content" in messages[1]
        ? (messages[1].content as { text?: string }[])[0]?.text
        : undefined,
    ).toBe("ok");
  });

  it("drops assistants that have no content blocks", () => {
    // D446: an accepted silent completion reply, or any other empty
    // assistant, is not worth resending and would be rejected by providers.
    const empty = assistant("a1", "", 1);
    (empty.message as { content: unknown[] }).content = [];
    const messages = buildSessionContext([
      user("u1", "notice", 0),
      empty,
      user("u2", "next", 2),
      assistant("a2", "answer", 3),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
  });

  it("drops stale provider usage from retained assistants", () => {
    const retained = assistant("a1", "retained answer", 1).message as any;
    retained.usage.input = 120_000;
    retained.usage.totalTokens = 120_800;
    const messages = buildSessionContext([
      compaction("c1", 2, [retained]),
    ]).messages;

    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "assistant",
    ]);
    expect((messages[1] as any).usage).toBeUndefined();
  });

  it("slices from the newest compaction and puts the summary before the tail", () => {
    const keptUser = user("u2", "keep me", 3).message;
    const messages = buildSessionContext([
      user("u0", "old", 0),
      assistant("a0", "old answer", 1),
      compaction("c1", 2, [keptUser]),
      user("u3", "next", 3),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "user",
      "user",
    ]);
    expect(JSON.stringify(messages)).toContain("older work");
    expect(JSON.stringify(messages)).toContain("keep me");
    expect(JSON.stringify(messages)).toContain("next");
    expect(JSON.stringify(messages)).not.toContain("old answer");
  });

  it("replays bounded historical user anchors before the recent tail", () => {
    const reference = user("u0", "参考 openai/codex 和 D:\\pi-desktop", 0).message;
    const keptUser = user("u2", "keep me", 3).message;
    const entry = compaction("c1", 2, [keptUser]);
    entry.details = {
      retainedUserMessages: [reference],
    } as any;

    const messages = buildSessionContext([entry]).messages;

    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "custom",
      "user",
    ]);
    expect(JSON.stringify(messages)).toContain("openai/codex");
    expect(JSON.stringify(messages)).toContain("pi-desktop");
  });

  it("converts one archive to a user with images while preserving the real tail and summary", () => {
    const image = { type: "image" as const, data: "AAEC/w==", mimeType: "image/png" };
    const historical: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "inspect this unchanged image" }, image],
      timestamp: 0,
    };
    const tail = [
      user("active", "active request", 2).message,
      assistant("answer", "real answer", 3).message,
      assistantToolCall("call", "call-1|fc_1", 4).message,
      toolResult("result", "call-1|fc_1", 5).message,
    ];
    const checkpoint = compaction("checkpoint", 6, tail);
    checkpoint.summary = "Summary\nNext Steps\nKeep the real active task";
    checkpoint.details = {
      retainedUserMessages: [historical, user("old", "older second request", 1).message],
    } as unknown as CompactionEntry["details"];
    const before = JSON.stringify(checkpoint);
    const baseline = buildSessionContext([{ ...checkpoint, details: undefined }]).messages;
    const projected = buildSessionContext([checkpoint]).messages;
    expect(projected.map((message) => message.role)).toEqual([
      "compactionSummary", "custom", "user", "assistant", "assistant", "toolResult",
    ]);
    expect(projected[0]).toEqual(baseline[0]);
    // Existing retained-usage stripping and tool normalization remain unchanged.
    expect(projected.slice(2)).toEqual(baseline.slice(1));
    const converted = convertToLlm(projected);
    expect(converted).toHaveLength(projected.length);
    expect(converted[0]).toEqual(convertToLlm(baseline)[0]);
    expect(converted[1]).toMatchObject({ role: "user", timestamp: 6 });
    const archive = projected[1];
    if (archive?.role !== "custom") throw new Error("Expected archive");
    expect(converted[1]?.content).toBe(archive.content);
    expect(converted[1]?.content).toContain(image);
    expect(converted.slice(2)).toEqual(projected.slice(2));
    for (let index = 2; index < projected.length; index++) {
      expect(converted[index]).toBe(projected[index]);
    }
    expect(JSON.stringify(checkpoint)).toBe(before);
  });

  it("restores inherited legacy anchors deterministically without nesting or swallowing current users", () => {
    const first = compaction("first", 10);
    first.details = {
      retainedUserMessages: [
        { role: "user", content: "继续" },
        { role: "user", content: [{ type: "text", text: "legacy constraint" }], timestamp: "legacy" },
      ],
      retainedReasoning: [{ thinking: "prior plan", text: "prior answer" }],
    };
    const activeTail = user("active-tail", "继续", 11).message;
    const inherited = compaction("inherited", 12, [activeTail]);
    inherited.details = JSON.parse(JSON.stringify(first.details));
    const current = user("current", "继续", 13);
    const entries = [first, inherited, current];
    const before = JSON.stringify(entries);
    const initial = buildSessionContext(entries).messages;
    expect(initial.map((message) => message.role)).toEqual([
      "compactionSummary", "assistant", "custom", "user", "user",
    ]);
    expect(initial[2]).toMatchObject({ timestamp: 12, customType: "retained-user-history" });
    expect(initial.slice(-2)).toEqual([activeTail, current.message]);
    expect(initial[3]).toBe(activeTail);
    expect(initial[4]).toBe(current.message);
    expect(JSON.stringify(initial[2]).match(/Archived user request 1/g)).toHaveLength(1);
    expect(JSON.stringify(initial[2])).toContain("legacy constraint");
    expect(buildSessionContext(entries).messages).toEqual(initial);
    expect(buildSessionContext(JSON.parse(before)).messages).toEqual(initial);
    expect(JSON.stringify(entries)).toBe(before);
    expect(buildSessionContext([first]).messages[2]).toMatchObject({
      role: "custom", timestamp: 10,
    });
  });

  it("keeps the budget-displaced active user through selection, a second checkpoint, and JSON restore", () => {
    // Selector/projection composition only, not runtime persistence integration.
    // Mirror runtime's base-tail cut and active_turn repair (7252-7288).
    // Selection keeps the repaired user in raw anchors; projection must exclude
    // that exact identity from the archive without changing persisted details.
    const image = { type: "image" as const, data: "AAEC/w==", mimeType: "image/png" };
    const historical: AgentMessage = {
      role: "user",
      content: [{ type: "text", text: "继续" }, image],
      timestamp: 1,
    };
    const current = user("active", "继续", 3).message;
    const call = assistantToolCall("call", "active-call|fc_active", 4).message;
    const result = toolResult("result", "active-call|fc_active", 5).message;
    if (call.role !== "assistant" || result.role !== "toolResult") {
      throw new Error("Expected assistant/tool result pair");
    }
    result.content = [{ type: "text", text: "large tool evidence\n".repeat(4000) }];
    const originalRange = [historical, assistant("old", "prior answer", 2).message, current, call, result];
    const before = JSON.stringify(originalRange);
    const tokensOf = (message: AgentMessage) => Math.max(1, Math.ceil(estimateTokens(message)));
    const retainedWindowTokens = tokensOf(call) + tokensOf(result);
    const anchorBudget = Math.floor(retainedWindowTokens * 0.75);
    expect(tokensOf(historical) + tokensOf(current)).toBeLessThan(anchorBudget);

    const baseTail = selectRecentTail(originalRange, retainedWindowTokens);
    expect(baseTail).toEqual([call, result]);
    expect(baseTail.some((message) => message.role === "user")).toBe(false);
    const firstOriginalTailIndex = baseTail.reduce((first, message) => {
      const index = originalRange.indexOf(message);
      return index >= 0 ? Math.min(first, index) : first;
    }, originalRange.length);
    const retainedTail = selectRecentTail(originalRange, retainedWindowTokens, {
      latestUserGoal: true,
    });
    expect(retainedTail).toEqual([current, call, result]);
    const anchors = selectRetainedUserMessages(originalRange, anchorBudget, firstOriginalTailIndex);
    // The raw selection boundary still includes current; only projection filters it.
    expect(anchors).toEqual([historical, current]);
    const first = compaction("first-selected", 6, retainedTail);
    first.details = { retainedUserMessages: anchors } as unknown as CompactionEntry["details"];
    const firstMessages = buildSessionContext([first]).messages;
    expect(firstMessages.map((message) => message.role)).toEqual([
      "compactionSummary", "custom", "user", "assistant", "toolResult",
    ]);
    expect(firstMessages[2]).toEqual(current);
    expect(firstMessages[1]).toEqual(retainedUserHistoryToMessages([historical], 6)[0]);
    expect(first.details).toEqual({ retainedUserMessages: [historical, current] });

    // Inherit raw details, not firstMessages (which already contains an archive).
    // The new cut has no fresh user before its boundary, so no merge algorithm
    // needs to be reimplemented to exercise the inherited-only branch.
    const persistedFirst: CompactionEntry = JSON.parse(JSON.stringify(first));
    const inherited = replayRetainedUserMessages(
      (persistedFirst.details as { retainedUserMessages: unknown }).retainedUserMessages,
    ) ?? [];
    expect(inherited).toEqual(anchors);
    const restoredTail = replayRetainedTail(persistedFirst.retainedTail) ?? [];
    const secondBudget = restoredTail.reduce((sum, message) => sum + tokensOf(message), 0);
    const secondTail = selectRecentTail(restoredTail, secondBudget, { latestUserGoal: true });
    expect(secondTail).toEqual([current, call, result]);
    expect(selectRetainedUserMessages(restoredTail, anchorBudget, 0)).toEqual([]);
    const second = compaction("second-selected", 7, secondTail);
    second.details = { retainedUserMessages: inherited } as unknown as CompactionEntry["details"];
    const restored: CompactionEntry[] = JSON.parse(JSON.stringify([first, second]));
    const messages = buildSessionContext(restored).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary", "custom", "user", "assistant", "toolResult",
    ]);
    expect(messages.filter((message) => message.role === "user")).toEqual([current]);
    const archives = messages.filter((message) => message.role === "custom");
    expect(archives).toHaveLength(1);
    const archive = archives[0]!;
    expect(archive.timestamp).toBe(7);
    expect(archive).toEqual(retainedUserHistoryToMessages([historical], 7)[0]);
    expect(second.details).toEqual({ retainedUserMessages: [historical, current] });
    if (typeof archive.content === "string") throw new Error("Expected archive blocks");
    expect(archive.content.filter((block) => block.type === "image")).toEqual([image]);
    expect(archive.content.filter((block) => block.type === "text" &&
      block.text.startsWith("Archived user requests from before"))).toHaveLength(1);
    expect(messages[3]).toMatchObject({ role: "assistant", content: call.content });
    expect(messages[4]).toEqual(result);
    const converted = convertToLlm(messages);
    expect(converted[1]?.content).toEqual(archive.content);
    expect(converted.slice(2)).toEqual(messages.slice(2));
    expect(buildSessionContext(restored).messages).toEqual(messages);
    expect(JSON.stringify(originalRange)).toBe(before);
  });

  it("replays retained reasoning between the summary and the user tail", () => {
    // #296
    const keptUser = user("u2", "keep me", 3).message;
    const entry = compaction("c1", 2, [keptUser]);
    entry.details = {
      retainedReasoning: [{ thinking: "prior plan", text: "prior answer" }],
    };
    const messages = buildSessionContext([
      user("u0", "old", 0),
      assistant("a0", "old answer", 1),
      entry,
      user("u3", "next", 3),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "assistant",
      "user",
      "user",
    ]);
    expect(JSON.stringify(messages)).toContain("prior plan");
    expect(JSON.stringify(messages)).toContain("keep me");
    expect(JSON.stringify(messages)).not.toContain("old answer");
  });

  it("does not replay DeepSeek reasoning into a different provider", () => {
    const keptUser = user("u2", "keep me", 3).message;
    const entry = compaction("c1", 2, [keptUser]);
    entry.details = {
      retainedReasoning: [{ thinking: "prior DeepSeek plan", text: "answer" }],
    };
    const messages = buildSessionContext(
      [entry, user("u3", "next", 4)],
      {
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-opus-4-6",
        requiresCompletionsReasoningReplay: false,
      },
    ).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "user",
      "user",
    ]);
    expect(JSON.stringify(messages)).not.toContain("prior DeepSeek plan");
  });

  it("drops orphaned tool outputs left across a compaction boundary", () => {
    const messages = buildSessionContext([
      compaction("c1", 0),
      toolResult("orphan", "missing-call|fc_1", 1),
      user("u1", "continue", 2),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "compactionSummary",
      "user",
    ]);
    expect(JSON.stringify(messages)).not.toContain("missing-call");
  });

  it("keeps a complete Responses tool call and output pair", () => {
    const messages = buildSessionContext([
      user("u1", "read", 0),
      assistantToolCall("a1", "call-1|fc_1", 1),
      toolResult("r1", "call-1|fc_1", 2),
      user("u2", "next", 3),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "user",
    ]);
  });

  it("matches legacy call-only and item-only tool ids", () => {
    const messages = buildSessionContext([
      user("u1", "read", 0),
      assistantToolCall("a1", "fc_legacy", 1),
      toolResult("r1", "call_legacy|fc_legacy", 2),
      user("u2", "next", 3),
    ]).messages;
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "user",
    ]);
  });

});
