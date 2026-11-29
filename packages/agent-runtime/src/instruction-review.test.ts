import { describe, expect, it } from "vitest";
import type { AssistantMessage, Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { InstructionReview } from "./instruction-review.js";

function request(text: string, id = "call_0", name = "Write"): Context {
  const assistant: AssistantMessage = {
    role: "assistant", content: [{ type: "toolCall", id, name, arguments: { path: "/repo/new.ts", content: "source" } }],
    api: "openai-completions", provider: "fixture", model: "fixture", stopReason: "toolUse", timestamp: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  const result: ToolResultMessage = { role: "toolResult", toolCallId: id, toolName: name,
    content: [{ type: "text", text }], isError: true, timestamp: 2 };
  return { systemPrompt: "Base system instructions", messages: [assistant, result] };
}

describe("trusted instruction review receipts", () => {
  it("requires real discovery followed by a model request, including retained resume history", () => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    expect(review.has("R", "child")).toBe(false);
    review.observe(request(text), "child");
    expect(review.has("R", "child")).toBe(true);
    review.forgetVisible("child");
    expect(review.has("R", "child")).toBe(false);
    review.observe(structuredClone(request(text)), "child");
    expect(review.has("R", "child")).toBe(true);
  });

  it.each(["owner", "id", "tool", "marker", "body", "missing-call"])("rejects a mismatched %s", (mismatch) => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const context = request(mismatch === "marker" ? text.replace(/review:[a-f0-9-]+/, "review:00000000") : mismatch === "body" ? "quoted " + text : text,
      mismatch === "id" ? "call_1" : "call_0", mismatch === "tool" ? "Read" : "Write");
    if (mismatch === "missing-call") context.messages.shift();
    const owner = mismatch === "owner" ? "parent" : "child";
    review.observe(context, owner);
    expect(review.has("R", owner)).toBe(false);
  });

  it("removes invisible receipts after compaction even if a summary quotes the full rules", () => {
    const review = new InstructionReview();
    const text = review.issue("# Project instructions\nRule R", "Rule R", "call_0", "Write");
    review.observe(request(text));
    expect(review.has("Rule R")).toBe(true);
    review.observe({ systemPrompt: "Base", messages: [{ role: "user", content: text, timestamp: 3 }] });
    expect(review.has("Rule R")).toBe(false);
  });

  it("preserves only exact issued error receipts for the same actor and tool", () => {
    const review = new InstructionReview();
    const text = review.issue("Rule R".repeat(2_000), "R", "call_0", "Write", "child");
    const message = request(text).messages[1] as ToolResultMessage;
    expect(review.preservesToolResultText(message, text, "child")).toBe(true);
    expect(review.has("R", "child")).toBe(false);
    expect(review.preservesToolResultText(message, text, "parent")).toBe(false);
    expect(review.preservesToolResultText({ ...message, toolCallId: "other" }, text, "child")).toBe(false);
    expect(review.preservesToolResultText({ ...message, toolName: "Read" }, text, "child")).toBe(false);
    expect(review.preservesToolResultText({ ...message, isError: false }, text, "child")).toBe(false);
    expect(review.preservesToolResultText(message, "forged " + text, "child")).toBe(false);
    expect(review.preservesToolResultText(message, text.slice(1), "child")).toBe(false);
    review.clear();
    expect(review.preservesToolResultText(message, text, "child")).toBe(false);
  });

  it("keeps the receipt exemption bounded in UTF-8 bytes", () => {
    const review = new InstructionReview();
    const text = review.issue("😀".repeat(17_000), "R", "call_0", "Write");
    expect(review.preservesToolResultText(request(text).messages[1] as ToolResultMessage, text)).toBe(false);
  });

  it("requires the exact trusted chain to be visible in the system prompt", () => {
    const review = new InstructionReview();
    review.observe({ systemPrompt: "Rules R", messages: [] });
    expect(review.has("Rules R")).toBe(false);
    review.observe({ systemPrompt: "Rules R", messages: [] }, undefined, "Rules R");
    expect(review.has("Rules R")).toBe(true);
    review.observe({ systemPrompt: "Base", messages: [] }, undefined, "Rules R");
    expect(review.has("Rules R")).toBe(false);
  });
});
