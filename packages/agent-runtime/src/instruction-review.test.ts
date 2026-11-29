import { describe, expect, it } from "vitest";
import type { AssistantMessage, Context, Model, ToolResultMessage } from "@earendil-works/pi-ai";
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


describe("final outgoing instruction evidence", () => {
  const model: Model<"openai-completions"> = {
    id: "fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "https://fixture.invalid/v1",
    reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 1_024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };

  it.each(["messages", "input", "instructions", "system", "contents", "systemInstruction", "system_instruction"])("credits complete receipts only after the final %s payload callback", async (key) => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const options = review.guardRequest(request(text), {}, "child");
    expect(review.has("R", "child")).toBe(false);
    await options.onPayload!({ [key]: [{ role: "tool", content: text }] }, model);
    expect(review.has("R", "child")).toBe(true);
    expect(review.has("R", "parent")).toBe(false);
  });

  it.each(["owner", "id", "tool", "body", "missing-call"])("does not credit an authentic payload string with mismatched context %s", async (mismatch) => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const context = request(mismatch === "body" ? "quoted " + text : text,
      mismatch === "id" ? "other" : "call_0", mismatch === "tool" ? "Read" : "Write");
    if (mismatch === "missing-call") context.messages.shift();
    const owner = mismatch === "owner" ? "parent" : "child";
    await review.guardRequest(context, {}, owner).onPayload!({ messages: [{ role: "tool", content: text }] }, model);
    expect(review.has("R", owner)).toBe(false);
  });

  it.each(["role", "id", "tool", "quoted"])("rejects final hook changes to receipt provenance: %s", async (change) => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const context = request(text);
    const options = review.guardRequest(context, { onPayload: () => {
      const final = structuredClone(context);
      if (change === "quoted") return { messages: [{ role: "user", content: text }] };
      const result = final.messages[1] as ToolResultMessage;
      if (change === "id") result.toolCallId = "other";
      if (change === "tool") result.toolName = "Read";
      if (change === "role") return { messages: [final.messages[0], { ...result, role: "user" }] };
      return { messages: final.messages };
    } }, "child");
    await options.onPayload!({ messages: context.messages }, model);
    expect(review.has("R", "child")).toBe(false);
  });

  it("does not credit receipts clipped before the transport callback or unknown envelopes", async () => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    for (const payload of [{ messages: [{ content: text.slice(1) }] }, { metadata: text }]) {
      await review.guardRequest(request(text), {}, "child").onPayload!(payload, model);
      expect(review.has("R", "child")).toBe(false);
    }
  });

  it("keeps evidence when a hook changes only non-message request options", async () => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const payload = { messages: request(text).messages };
    const options = review.guardRequest(request(text), { onPayload: () => ({ ...payload, temperature: 0 }) }, "child");
    expect(await options.onPayload!(payload, model)).toEqual({ ...payload, temperature: 0 });
    expect(review.has("R", "child")).toBe(true);
  });

  it("clears old evidence if the payload hook rejects", async () => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const payload = { messages: request(text).messages };
    await review.guardRequest(request(text), {}, "child").onPayload!(payload, model);
    expect(review.has("R", "child")).toBe(true);
    const options = review.guardRequest(request(text), { onPayload: async () => { throw new Error("hook failed"); } }, "child");
    await expect(options.onPayload!(payload, model)).rejects.toThrow("hook failed");
    expect(review.has("R", "child")).toBe(false);
  });

  it("fails closed when a callback explicitly replaces the payload with null", async () => {
    const review = new InstructionReview();
    const text = review.issue("Review rule R", "R", "call_0", "Write", "child");
    const options = review.guardRequest(request(text), { onPayload: () => null }, "child");
    expect(await options.onPayload!({ messages: request(text).messages }, model)).toBeNull();
    expect(review.has("R", "child")).toBe(false);
  });
});
