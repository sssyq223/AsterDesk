import { describe, expect, it } from "vitest";
import { captureAssistantParts, orderedAssistantParts } from "./assistant-parts.js";
import { hostedSearchFromMessage } from "./native-web-search.js";
import { applyMessageUpdate, mergeMessageUpdates, toWireMessageUpdate } from "./message-stream.js";
import type { AssistantMessagePart, AssistantProviderReplayBlock, UiMessage } from "./types.js";

const search = (id = "ws") => ({ type: "hostedSearch" as const, phase: "web_search_call", blockId: id, status: "completed" });
const blocks: AssistantProviderReplayBlock[] = [
  { type: "text", text: "First." }, search(),
  { type: "thinking", thinking: "Check." },
  { type: "text", text: "Update." }, search("ws2"),
  { type: "thinking", thinking: "Done." },
  { type: "text", text: "Answer." },
];
const row = (): UiMessage => ({ id: "a", role: "assistant", content: "First.Update.Answer.",
  thinking: "Check.\n\nDone.", createdAt: "2027-01-01T00:00:00Z", status: "streaming",
  hostedSearch: hostedSearchFromMessage({ content: blocks }) });
const expected: AssistantMessagePart[] = [
  { type: "text", start: 0, end: 6 }, { type: "hostedSearch", roundId: "ws" },
  { type: "thinking", start: 0, end: 6 }, { type: "text", start: 6, end: 13 },
  { type: "hostedSearch", roundId: "ws2" },
  { type: "thinking", start: 8, end: 13 }, { type: "text", start: 13, end: 20 },
];

describe("ordered assistant display parts", () => {
  it("captures alternating text/search/thinking without changing replay text", () => {
    expect(captureAssistantParts(blocks)).toEqual(expected);
    expect(orderedAssistantParts({ ...row(), assistantParts: captureAssistantParts(blocks) })).toEqual(expected);
  });

  it("keeps empty streaming text slots and UTF-16 offsets stable", () => {
    const prefix = [{ type: "text", text: "Hi🌟" }, search(), { type: "text", text: "" }];
    expect(captureAssistantParts(prefix)).toEqual([
      { type: "text", start: 0, end: 4 }, { type: "hostedSearch", roundId: "ws" },
      { type: "text", start: 4, end: 4 },
    ]);
  });

  it("pairs Anthropic call/result blocks into one round at its call position", () => {
    const content = [{ type: "text", text: "First." },
      { type: "hostedSearch", phase: "server_tool_use", blockId: "tool", name: "web_search" },
      { type: "hostedSearch", phase: "web_search_tool_result", blockId: "tool" },
      { type: "text", text: "Answer." }];
    expect(captureAssistantParts(content)).toEqual([
      { type: "text", start: 0, end: 6 }, { type: "hostedSearch", roundId: "tool" },
      { type: "text", start: 6, end: 13 },
    ]);
  });

  it("uses complete matching legacy replay only for safe display offsets", () => {
    const message = row();
    message.providerReplay = { version: 1, api: "openai-responses", providerId: "p", model: "m", content: blocks };
    expect(orderedAssistantParts(message)).toEqual(expected);
    expect(orderedAssistantParts({ ...message, content: "edited" })).toBeUndefined();
    expect(orderedAssistantParts({ ...message, thinking: "edited" })).toBeUndefined();
    expect(orderedAssistantParts({ ...message, hostedSearch: undefined })).toBeUndefined();
    expect(orderedAssistantParts({ ...row(), assistantParts: [{ type: "text", start: 0, end: 999 }] })).toBeUndefined();
  });

  it("rejects partial coverage, duplicate searches, invalid numbers and unknown parts atomically", () => {
    for (const parts of [expected.slice(0, -1), [...expected, expected[1]],
      expected.map((part, i) => i === 0 ? { ...part, start: -1 } : part),
      expected.map((part, i) => i === 0 ? { ...part, end: 1.5 } : part),
      [{ type: "unknown" }], []]) {
      expect(orderedAssistantParts({ ...row(), assistantParts: parts as UiMessage["assistantParts"] })).toBeUndefined();
    }
    expect(orderedAssistantParts({ ...row(), assistantParts: expected, role: "user" })).toBeUndefined();
    expect(orderedAssistantParts(row())).toBeUndefined();
  });

  it("retains boundaries through wire slimming, coalescing, JSON transport and resets", () => {
    const base = { ...row(), content: "First.", thinking: undefined,
      hostedSearch: hostedSearchFromMessage({ content: blocks.slice(0, 2) }),
      assistantParts: captureAssistantParts(blocks.slice(0, 2)) };
    const middle = { ...row(), content: "First.Update.", thinking: "Check.",
      hostedSearch: hostedSearchFromMessage({ content: blocks.slice(0, 4) }),
      assistantParts: captureAssistantParts(blocks.slice(0, 4)) };
    const end = { ...row(), assistantParts: captureAssistantParts(blocks) };
    const a = toWireMessageUpdate({ type: "message_update", message: middle,
      deltaText: "Update.", deltaThinking: "Check." });
    const b = toWireMessageUpdate({ type: "message_update", message: end,
      deltaText: "Answer.", deltaThinking: "\n\nDone." });
    const live = applyMessageUpdate(base, JSON.parse(JSON.stringify(mergeMessageUpdates(a, b))));
    expect(live.content).toBe(end.content);
    expect(orderedAssistantParts(live)).toEqual(expected);
    expect(orderedAssistantParts(JSON.parse(JSON.stringify({ ...live, status: "complete" })))).toEqual(expected);
    const reset = applyMessageUpdate(live, toWireMessageUpdate({ type: "message_update",
      message: { ...base, content: "Retry", hostedSearch: undefined, assistantParts: [{ type: "text", start: 0, end: 5 }] },
      deltaText: "Retry", resetText: true, resetThinking: true }));
    expect(reset.assistantParts).toEqual([{ type: "text", start: 0, end: 5 }]);
    expect(orderedAssistantParts(reset)).toEqual([{ type: "text", start: 0, end: 5 }]);
  });
});
