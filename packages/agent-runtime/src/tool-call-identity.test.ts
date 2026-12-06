import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type Context } from "@earendil-works/pi-ai";
import { buildProviderModel } from "./provider-binding.js";
import { usageToPi } from "./agent-messages.js";
import { createProviderRetryStream } from "./provider-retry.js";
import { normalizeToolCallPairs } from "./session-context.js";
import { createToolResponseNormalizer, ToolCallIdentity } from "./tool-call-identity.js";

const model = buildProviderModel({ id: "fixture", name: "Fixture", modelId: "model", apiStyle: "openai-chat", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", supportsReasoning: false, supportedThinkingLevels: ["off"] });
const call = (id = "call", args = { value: 1 }) => ({ type: "toolCall" as const, id, name: "Read", arguments: args });
const message = (content: AssistantMessage["content"]): AssistantMessage => ({ role: "assistant", content, api: model.api, provider: model.provider, model: model.id, timestamp: 1, usage: usageToPi(undefined), stopReason: "toolUse" });
async function response(content: AssistantMessage["content"], history: Context["messages"] = []) {
  const raw = createAssistantMessageEventStream();
  const input = message(content);
  const wrapped = createProviderRetryStream(model, { messages: history }, {}, () => raw, { claim: () => undefined, headers: () => undefined });
  raw.push({ type: "start", partial: input });
  for (const [contentIndex, block] of content.entries()) {
    if (block.type === "toolCall") raw.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: input });
  }
  raw.push({ type: "done", reason: "toolUse", message: input });
  raw.end(input);
  const events: AssistantMessageEvent[] = [];
  for await (const event of wrapped) events.push(event);
  return { result: await wrapped.result(), events, input };
}
const calls = (m: AssistantMessage) => m.content.filter((b) => b.type === "toolCall");
const result = (id: string, text: string) => ({ role: "toolResult" as const, toolCallId: id, toolName: "Read", content: [{ type: "text" as const, text }], isError: false, timestamp: 2 });

describe("response-local tool execution identity", () => {
  it.each(["garbage", '{"value":1', "", "null", "[]"])("rejects raw invalid argument JSON %s without losing an identical valid sibling", (raw) => {
    const normalizer = createToolResponseNormalizer(new ToolCallIdentity());
    const invalid = { ...call("same"), arguments: {} };
    const valid = { ...call("same"), arguments: {} };
    const source = message([invalid, valid]);
    normalizer.event({ type: "toolcall_start", contentIndex: 0, partial: source });
    normalizer.event({ type: "toolcall_delta", contentIndex: 0, delta: raw, partial: source });
    normalizer.event({ type: "toolcall_start", contentIndex: 1, partial: source });
    normalizer.event({ type: "toolcall_delta", contentIndex: 1, delta: "{}", partial: source });
    expect(normalizer.event({ type: "toolcall_end", contentIndex: 0, toolCall: invalid, partial: source })).toBeUndefined();
    const final = normalizer.message(source);
    expect(calls(final)).toHaveLength(1);
    expect(calls(final)[0]?.arguments).toEqual({});
    expect(JSON.stringify(final.content)).toContain("Malformed tool call");
  });
  it("accepts complete JSON across deltas without replacing provider arguments", () => {
    const normalizer = createToolResponseNormalizer(new ToolCallIdentity());
    const block = call();
    const source = message([block]);
    normalizer.event({ type: "toolcall_start", contentIndex: 0, partial: source });
    for (const delta of [' {"value":', '1} ']) normalizer.event({ type: "toolcall_delta", contentIndex: 0, delta, partial: source });
    const final = normalizer.message(source);
    expect(calls(final)[0]?.arguments).toBe(block.arguments);
    expect(calls(final)).toEqual([block]);
  });
  it.each(["anthropic-messages", "google-generative-ai", "google-vertex"])("preserves initial structured arguments without JSON deltas for %s", (api) => {
    const normalizer = createToolResponseNormalizer(new ToolCallIdentity());
    const block = call();
    const source = { ...message([block]), api };
    normalizer.event({ type: "toolcall_start", contentIndex: 0, partial: source });
    normalizer.event({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: source });
    expect(calls(normalizer.message(source))).toEqual([block]);
  });
  it("collapses duplicate delivery but gives conflicting calls separate identities", async () => {
    const { result: final } = await response([call(), call(), call("call", { value: 2 })]);
    expect(calls(final)).toHaveLength(2);
    expect(new Set(calls(final).map((b) => b.id)).size).toBe(2);
    expect(calls(final).map((b) => b.arguments)).toEqual([{ value: 1 }, { value: 2 }]);
  });
  it("executes a new response reusing an answered id and identical arguments", async () => {
    const { result: final, events, input } = await response([call()], [message([call()]), result("call", "old")]);
    const id = calls(final)[0]!.id;
    expect(id).not.toBe("call");
    for (const event of events) {
      if ("partial" in event) expect(calls(event.partial)[0]?.id).toBe(id);
      if (event.type === "toolcall_end") expect(event.toolCall.id).toBe(id);
      if (event.type === "done") expect(event.message).toEqual(final);
    }
    expect(calls(input)[0]?.id).toBe("call");
  });
  it("keeps valid siblings beside malformed identities and argument containers", async () => {
    const malformed = { ...call("bad"), arguments: null } as unknown as AssistantMessage["content"][number];
    const { result: final } = await response([call(""), malformed, call("valid")]);
    expect(calls(final).map((b) => b.id)).toEqual(["valid"]);
    expect(JSON.stringify(final.content)).toContain("Malformed tool call");
  });
  it("preserves opaque signatures/order/namespace but drops a reused Responses item identity", async () => {
    const blocks: AssistantMessage["content"] = [
      { type: "thinking", thinking: "plan", thinkingSignature: '{"id":"rs_1","type":"reasoning","encrypted_content":"opaque"}' },
      { type: "text", text: "before", textSignature: "text-signature" },
      { ...call("call|fc_old"), namespace: "functions", thoughtSignature: "gemini-opaque" },
    ];
    const { result: final } = await response(blocks, [message([call("call|fc_previous")])]);
    expect(final.content.slice(0, 2)).toEqual(blocks.slice(0, 2));
    expect(calls(final)[0]).toMatchObject({ namespace: "functions", thoughtSignature: "gemini-opaque" });
    expect(calls(final)[0]?.id).not.toContain("|");
  });
  it("keeps owned mutable stream snapshots stable and preserves a late Responses item id", () => {
    const normalizer = createToolResponseNormalizer(new ToolCallIdentity());
    const block = call("fresh");
    const source = message([block]);
    const start = normalizer.event({ type: "start", partial: source });
    block.id = "fresh|fc_final";
    block.arguments.value = 2;
    const end = normalizer.event({ type: "done", reason: "toolUse", message: source });
    expect(start?.type === "start" && calls(start.partial)[0]?.id).toBe("fresh");
    expect(end?.type === "done" && calls(end.message)[0]?.id).toBe("fresh|fc_final");
  });
  it("shares reservations across concurrent parent/child responses and compaction", () => {
    const identity = new ToolCallIdentity();
    const first = createToolResponseNormalizer(identity);
    const second = createToolResponseNormalizer(identity);
    const left = first.message(message([call()]));
    const right = second.message(message([call()]));
    const afterCompaction = createToolResponseNormalizer(identity).message(message([call()]));
    expect(new Set([left, right, afterCompaction].map((m) => calls(m)[0]!.id)).size).toBe(3);
  });
});

describe("historical tool occurrences", () => {
  it("drops redacted thinking when repairing an incomplete signed batch", () => {
    const redacted = { type: "thinking" as const, thinking: "", redacted: true, thinkingSignature: "opaque" };
    const source = message([redacted, call("A"), call("B")]);
    const normalized = normalizeToolCallPairs([source, result("A", "done")]);
    expect((normalized[0] as AssistantMessage).content).toEqual([call("A")]);
    expect(normalized[1]).toEqual(result("A", "done"));
    expect(source.content[0]).toEqual(redacted);
    const complete = normalizeToolCallPairs([source, result("A", "done"), result("B", "done")]);
    expect((complete[0] as AssistantMessage).content[0]).toEqual(redacted);
  });
  it("keeps answered repeated ids as distinct pairs without mutating raw history", () => {
    const raw = [message([call()]), result("call", "first"), message([call()]), result("call", "second")];
    const normalized = normalizeToolCallPairs(raw);
    const assistants = normalized.filter((m) => m.role === "assistant");
    const results = normalized.filter((m) => m.role === "toolResult");
    expect(assistants).toHaveLength(2);
    expect(results).toHaveLength(2);
    expect(new Set(results.map((m) => m.toolCallId)).size).toBe(2);
    expect(results.map((m) => m.toolCallId)).toEqual(assistants.map((m) => calls(m)[0]!.id));
    expect(raw[2]).toEqual(message([call()]));
  });
  it("joins contiguous snapshots once and aligns a composite result to its call", () => {
    const raw = [message([call("call|fc_1")]), message([call("call|fc_1")]), result("call", "first"), result("call", "first")];
    const normalized = normalizeToolCallPairs(raw);
    expect(normalized).toHaveLength(2);
    expect(normalized[1]).toMatchObject({ toolCallId: "call|fc_1" });
  });
  it("pairs conflicting repeated ids to the nearest still-open occurrence", () => {
    const normalized = normalizeToolCallPairs([message([call("call", { value: 1 }), call("call", { value: 2 })]), result("call", "newest"), result("call", "oldest")]);
    const assistant = normalized[0] as AssistantMessage;
    const toolResults = normalized.filter((m) => m.role === "toolResult");
    expect(toolResults.map((m) => m.toolCallId)).toEqual(calls(assistant).map((m) => m.id).reverse());
  });
  it("removes repeated object snapshots and degrades incomplete signed replay atomically", () => {
    const block = call();
    const normalized = normalizeToolCallPairs([message([
      { type: "thinking", thinking: "plan", thinkingSignature: "opaque-thinking" },
      block, block, call("missing"),
      { type: "text", text: "answer", textSignature: "opaque-text" },
    ]), result("call", "done")]);
    expect(calls(normalized[0] as AssistantMessage)).toHaveLength(1);
    expect(JSON.stringify(normalized)).not.toContain("opaque-");
  });
});
