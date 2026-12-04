import { describe, expect, it } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import { formatMessageTimestamp, stampUserMessagesForLlm } from "./message-timestamps.js";

const FIXED_STAMP = () => "[2026-12-04 20:15]";
const VALID_TS = Date.parse("2026-12-04T12:15:00.000Z");

describe("message timestamps for LLM projection", () => {
  it("formats real Unix ms timestamps and ignores invalid or synthetic ones", () => {
    expect(formatMessageTimestamp(VALID_TS)).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]$/);
    expect(formatMessageTimestamp(0)).toBeUndefined();
    expect(formatMessageTimestamp(1000)).toBeUndefined();
    expect(formatMessageTimestamp(Number.NaN)).toBeUndefined();
  });

  it("prefixes string user messages without mutating inputs or assistant messages", () => {
    const user: Message = { role: "user", content: "AsterDesk 最近在推什么？", timestamp: VALID_TS };
    const assistant = {
      role: "assistant",
      content: [{ type: "text", text: "目前在推进结构化记忆。" }],
      api: "openai-completions",
      provider: "openai",
      model: "gpt-test",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: VALID_TS + 1000,
    } as Message;
    const stamped = stampUserMessagesForLlm([user, assistant], FIXED_STAMP);
    expect(stamped[0]).toMatchObject({ role: "user", content: "[2026-12-04 20:15]\nAsterDesk 最近在推什么？" });
    expect(user.content).toBe("AsterDesk 最近在推什么？");
    expect(stamped[1]).toBe(assistant);
  });

  it("handles multimodal text+image arrays and image-only arrays immutably", () => {
    const withText: Message = {
      role: "user",
      content: [
        { type: "image", data: "abc", mimeType: "image/png" },
        { type: "text", text: "看下这个界面" },
      ],
      timestamp: VALID_TS,
    };
    const imageOnly: Message = {
      role: "user",
      content: [{ type: "image", data: "xyz", mimeType: "image/png" }],
      timestamp: VALID_TS,
    };
    const stamped = stampUserMessagesForLlm([withText, imageOnly], FIXED_STAMP);
    expect(stamped[0].content).toEqual([
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "[2026-12-04 20:15]\n看下这个界面" },
    ]);
    expect((withText.content as Array<{ text?: string }>)[1].text).toBe("看下这个界面");
    expect(stamped[1].content).toEqual([
      { type: "text", text: "[2026-12-04 20:15]" },
      { type: "image", data: "xyz", mimeType: "image/png" },
    ]);
  });

  it("is idempotent and keeps historical prefix byte-identical across repeated projections", () => {
    const original: Message = { role: "user", content: "先查一下进度", timestamp: VALID_TS };
    const first = stampUserMessagesForLlm([original], FIXED_STAMP);
    const second = stampUserMessagesForLlm(first, FIXED_STAMP);
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
  });
});
