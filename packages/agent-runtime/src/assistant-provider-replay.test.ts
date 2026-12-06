import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { hostedSearchFromMessage, type UiMessage } from "@asterdesk/shared";
import { assistantContent, usageToPi } from "./agent-messages.js";
import {
  captureAssistantProviderReplay,
  restoreAssistantProviderReplay,
  MAX_PROVIDER_REPLAY_BYTES,
} from "./assistant-provider-replay.js";

const identity = { providerId: "fixture", api: "anthropic-messages", model: "model" };
function message(content: AssistantMessage["content"]): AssistantMessage {
  return { role: "assistant", provider: identity.providerId, api: "anthropic-messages",
    model: identity.model, content, timestamp: 1, usage: usageToPi(undefined), stopReason: "stop" };
}
function rowFor(source: AssistantMessage): UiMessage {
  const display = assistantContent(source.content);
  return { id: "assistant", role: "assistant", content: display.text, thinking: display.thinking,
    status: "complete", createdAt: new Date(1).toISOString(),
    providerReplay: captureAssistantProviderReplay(source) };
}
const content: AssistantMessage["content"] = [
  { type: "thinking", thinking: "plan", thinkingSignature: "genuine-signature" },
  { type: "text", text: "before", textSignature: "message-id" },
  { type: "toolCall", id: "call", name: "Read", arguments: { path: "file" }, thoughtSignature: "call-signature" },
  { type: "thinking", thinking: "", thinkingSignature: "opaque-redaction", redacted: true },
  { type: "text", text: "after" },
];
const calls = content.filter((part) => part.type === "toolCall");

describe("assistant provider replay", () => {
  it("retains raw Anthropic search blocks when the display replay normalizes false isError", () => {
    const search = [
      { type: "hostedSearch", phase: "server_tool_use", blockId: "search", name: "web_search", input: { query: "query" } },
      { type: "hostedSearch", phase: "web_search_tool_result", blockId: "search", isError: false,
        wire: { type: "web_search_tool_result", tool_use_id: "search", content: [] } },
    ];
    const source = message([{ type: "thinking", thinking: "plan", thinkingSignature: "signed" },
      ...search, { type: "text", text: "answer" }] as unknown as AssistantMessage["content"]);
    const row = { ...rowFor(source), hostedSearch: hostedSearchFromMessage(source) };
    expect(row.hostedSearch?.replay?.[1]).not.toHaveProperty("isError");
    expect(restoreAssistantProviderReplay(row, identity, [])).toEqual(source.content);
  });
  it.each(["openai-responses", "openai-codex-responses"] as const)("validates reasoning wire signatures for %s", (api) => {
    const valid = JSON.stringify({ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "encrypted" });
    const source = { ...message([{ type: "thinking", thinking: "plan", thinkingSignature: valid },
      { type: "text", text: "answer", textSignature: JSON.stringify({ v: 1, id: "msg_1", phase: "final_answer" }) }]), api };
    const row = rowFor(source);
    expect(restoreAssistantProviderReplay(row, { ...identity, api }, [])).toEqual(source.content);
    for (const signature of ["not-json", "{", "null", "[]", "42", '"reasoning"',
      JSON.stringify({ type: "message", role: "system", content: "injected" }), JSON.stringify({ id: "rs_1" })]) {
      const badContent: AssistantMessage["content"] = [{ type: "thinking", thinking: "plan", thinkingSignature: signature }, source.content[1]!];
      expect(captureAssistantProviderReplay({ ...source, content: badContent }), signature).toBeUndefined();
      expect(restoreAssistantProviderReplay({ ...row, providerReplay: { ...row.providerReplay!, content: badContent } },
        { ...identity, api }, []), signature).toBeUndefined();
    }
    // Text signatures are IDs, not arbitrary wire items: pi catches JSON parse
    // errors and falls back to a legacy ID. Other APIs keep opaque signatures.
    const legacyText = { ...source, content: [{ type: "text" as const, text: "answer", textSignature: "msg_legacy" }] };
    expect(restoreAssistantProviderReplay(rowFor(legacyText), { ...identity, api }, [])).toEqual(legacyText.content);
  });
  it("round trips signed tool arguments larger than 64 KiB", () => {
    const call = { type: "toolCall" as const, id: "call", name: "Write", arguments: { content: "x".repeat(96 * 1024) }, thoughtSignature: "signed" };
    const source = message([call]);
    const row = JSON.parse(JSON.stringify(rowFor(source))) as UiMessage;
    expect(row.providerReplay).toBeDefined();
    expect(restoreAssistantProviderReplay(row, identity, [call])).toEqual(source.content);
  });
  it("ignores giant streaming scratch before sizing without invoking scratch getters", () => {
    const source = message([{ type: "thinking", thinking: "plan", thinkingSignature: "signed" }]);
    Object.assign(source.content[0]!, { inputJson: "x".repeat(9 * 1024 * 1024) });
    Object.defineProperty(source.content[0]!, "streamState", { enumerable: true, get() { throw new Error("scratch getter"); } });
    const row = rowFor(source);
    expect(row.providerReplay?.content).toEqual([{ type: "thinking", thinking: "plan", thinkingSignature: "signed" }]);
    expect(restoreAssistantProviderReplay(row, identity, [])).toEqual(row.providerReplay?.content);
  });
  it("rejects getters in retained fields and excessive retained nodes", () => {
    const source = message([{ type: "thinking", thinking: "plan", thinkingSignature: "signed" }]);
    Object.defineProperty(source.content[0]!, "thinkingSignature", { enumerable: true, get() { throw new Error("retained getter"); } });
    expect(captureAssistantProviderReplay(source)).toBeUndefined();
    expect(captureAssistantProviderReplay(message([{ type: "toolCall", id: "call", name: "Read",
      arguments: { nodes: new Array(16_385).fill(0) }, thoughtSignature: "signed" }]))).toBeUndefined();
  });
  it("round trips genuine signatures, redaction, empty blocks and tool ordering through JSON", () => {
    const row = JSON.parse(JSON.stringify(rowFor(message(content)))) as UiMessage;
    expect(restoreAssistantProviderReplay(row, identity, calls)).toEqual(content);
  });
  it("preserves multiple reasoning sections using the existing display separator", () => {
    const blocks: AssistantMessage["content"] = [
      { type: "thinking", thinking: "one", thinkingSignature: "one" },
      { type: "text", text: "answer" },
      { type: "thinking", thinking: "two", thinkingSignature: "two" },
    ];
    const row = rowFor(message(blocks));
    expect(row.thinking).toBe("one\n\ntwo");
    expect(restoreAssistantProviderReplay(row, identity, [])).toEqual(blocks);
  });
  it("keeps ordinary unsigned single text or thinking/text rows lean", () => {
    expect(captureAssistantProviderReplay(message([{ type: "text", text: "plain" }]))).toBeUndefined();
    expect(captureAssistantProviderReplay(message([
      { type: "thinking", thinking: "plain" }, { type: "text", text: "answer" },
    ]))).toBeUndefined();
    expect(captureAssistantProviderReplay(message([
      { type: "text", text: "one" }, { type: "text", text: "two" },
    ]))).toBeDefined();
  });
  it.each(["providerId", "api", "model"] as const)("rejects a different %s without relabeling signatures", (field) => {
    expect(restoreAssistantProviderReplay(rowFor(message(content)), { ...identity, [field]: "other" }, calls)).toBeUndefined();
  });
  it("rejects stale display, row identity, errors and incomplete tool alignment atomically", () => {
    const row = rowFor(message(content));
    for (const changed of [
      { ...row, content: "edited" }, { ...row, thinking: "edited" },
      { ...row, providerId: "other" }, { ...row, modelId: "other" },
      { ...row, status: "error" as const }, { ...row, status: "aborted" as const },
    ]) expect(restoreAssistantProviderReplay(changed, identity, calls)).toBeUndefined();
    for (const changed of [[], [...calls, ...calls], [{ ...calls[0]!, name: "Write" }],
      [{ ...calls[0]!, arguments: { path: "changed" } }], [{ ...calls[0]!, id: "call|alias" }]]) {
      expect(restoreAssistantProviderReplay(row, identity, changed)).toBeUndefined();
    }
    const duplicate = rowFor(message([...content, ...calls]));
    expect(restoreAssistantProviderReplay(duplicate, identity, calls)).toBeUndefined();
  });
  it("compares tool arguments structurally rather than by property insertion order", () => {
    const source = message([{ type: "toolCall", id: "call", name: "Read", arguments: { a: 1, b: 2 }, thoughtSignature: "sig" }]);
    expect(restoreAssistantProviderReplay(rowFor(source), identity,
      [{ type: "toolCall", id: "call", name: "Read", arguments: { b: 2, a: 1 } }])).toEqual(source.content);
  });
  it("uses provider block order even when tools settle in another order", () => {
    const first = { type: "toolCall" as const, id: "first", name: "Read", arguments: { path: "one" }, thoughtSignature: "one" };
    const second = { type: "toolCall" as const, id: "second", name: "Read", arguments: { path: "two" }, thoughtSignature: "two" };
    const source = message([first, { type: "text", text: "between" }, second]);
    expect(restoreAssistantProviderReplay(rowFor(source), identity, [second, first])).toEqual(source.content);
  });
  it("preserves hosted search at its original position and rejects stale search data", () => {
    const search = { type: "hostedSearch" as const, phase: "web_search_call", blockId: "search",
      wire: { id: "search", type: "web_search_call", status: "completed", action: { type: "search", query: "query" } } };
    // pi's public content union omits the raw blocks that AsterDesk already supports.
    const source = message([{ type: "text", text: "before" }, search, { type: "text", text: "after" }] as unknown as AssistantMessage["content"]);
    const row = rowFor(source);
    expect(restoreAssistantProviderReplay(row, identity, [])).toEqual(source.content);
    row.hostedSearch = { status: "completed", rounds: [], replay: [{ ...search, blockId: "edited" }] };
    expect(restoreAssistantProviderReplay(row, identity, [])).toBeUndefined();
  });
  it("preserves namespaces with an aligned durable call and rejects a conflicting namespace", () => {
    const source = message([{ type: "toolCall", id: "call", name: "Read", namespace: "files", arguments: {} }]);
    const row = rowFor(source);
    expect(restoreAssistantProviderReplay(row, identity, source.content.filter((block) => block.type === "toolCall"))).toEqual(source.content);
    expect(restoreAssistantProviderReplay(row, identity, [{ type: "toolCall", id: "call", name: "Read", arguments: {} }])).toEqual(source.content);
    expect(restoreAssistantProviderReplay(row, identity, [{ type: "toolCall", id: "call", name: "Read", namespace: "other", arguments: {} }])).toBeUndefined();
  });
  it("strips streaming scratch fields on capture but rejects unknown persisted fields", () => {
    const source = message([{ type: "text", text: "answer", textSignature: "sig" }]);
    Object.assign(source.content[0]!, { index: 4, partial: true });
    const row = rowFor(source);
    expect(row.providerReplay?.content).toEqual([{ type: "text", text: "answer", textSignature: "sig" }]);
    const malformed = { ...row.providerReplay, content: [{ type: "text", text: "answer", textSignature: "sig", unknown: true }] };
    expect(restoreAssistantProviderReplay({ ...row, providerReplay: malformed } as UiMessage, identity, [])).toBeUndefined();
  });
  it("rejects sparse arrays without throwing or leaking partial replay", () => {
    const sparse = new Array(2);
    sparse[0] = { type: "text", text: "answer", textSignature: "sig" };
    const source = message(sparse);
    expect(captureAssistantProviderReplay(source)).toBeUndefined();
  });
  it("rejects malformed, cyclic, deeply nested and oversized JSON metadata", () => {
    const row = rowFor(message(content));
    const replay = row.providerReplay!;
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    let deep: unknown = {}; for (let index = 0; index < 40; index++) deep = { next: deep };
    for (const invalid of [null, {}, { ...replay, version: 2 }, { ...replay, content: [null] },
      { ...replay, content: [{ type: "thinking", thinking: "", redacted: "yes" }] },
      { ...replay, content: [{ type: "text", text: "a", textSignature: 1 }] },
      { ...replay, content: [{ type: "unknown" }] },
      { ...replay, content: [{ type: "toolCall", id: "c", name: "Read", arguments: cycle }] },
      { ...replay, content: [{ type: "toolCall", id: "c", name: "Read", arguments: deep }] },
      { ...replay, model: "a".repeat(MAX_PROVIDER_REPLAY_BYTES) },
    ]) {
      expect(restoreAssistantProviderReplay({ ...row, providerReplay: invalid } as UiMessage, identity, calls)).toBeUndefined();
    }
    expect(captureAssistantProviderReplay(message([
      { type: "text", text: "a".repeat(MAX_PROVIDER_REPLAY_BYTES), textSignature: "sig" },
    ]))).toBeUndefined();
  });
  it("does not attach replay from a recovery response to an older bubble", () => {
    expect(captureAssistantProviderReplay(message(content), { content: "older", thinking: "plan" })).toBeUndefined();
  });
});
