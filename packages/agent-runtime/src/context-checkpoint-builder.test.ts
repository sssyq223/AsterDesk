import { describe, expect, it, vi } from "vitest";
import { convertToLlm } from "./pi-runtime-messages.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type MessageEntry } from "./pi-runtime-types.js";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { buildContextCheckpoint, type ContextCheckpointInput } from "./context-checkpoint-builder.js";
import { captureCompactionRequest } from "./compaction-cache.js";
import { contextBudget } from "./context-compaction-policy.js";
import { buildSessionContext, normalizeToolCallPairs, restoredContextEntries } from "./session-context.js";
import { stampUserMessagesForLlm } from "./message-timestamps.js";

const model = {
  id: "primary", provider: "fixture", api: "openai-completions", baseUrl: "https://invalid.test",
  contextWindow: 256_000, maxTokens: 8_000, reasoning: false,
} as Model<Api>;
const reply = (text = "complete summary", stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
  role: "assistant", api: model.api, provider: model.provider, model: model.id,
  content: [{ type: "text", text }], stopReason, timestamp: 4,
  usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(complete: Models["completeSimple"]): ContextCheckpointInput {
  const messages: AgentMessage[] = [
    { role: "user", content: "original references and constraints", timestamp: 1 },
    reply("all original evidence " + "x".repeat(160_000)),
    { role: "user", content: "continue current task", timestamp: 3 },
  ];
  const entries: MessageEntry[] = messages.map((message, seq) => ({
    type: "message", id: "actor:entry:" + seq, seq,
    parentId: seq ? "actor:entry:" + (seq - 1) : null, timestamp: seq + 1, message,
  }));
  return {
    entries, throughMessageId: entries.at(-1)!.id, enabled: true, strategy: "summary",
    binding: { model: { ...model }, models: { completeSimple: complete } as unknown as Models,
      sessionId: "actor-session", provider: { id: "original-provider", name: "Fixture", modelId: "primary",
        apiKey: "fixture-only", supportsReasoning: false, supportedThinkingLevels: ["off"],
        headers: { "X-Actor": "original" }, resolveAuth: async () => { throw Error("unused fixture auth"); } } },
    details: { actorMetadata: { name: "original" } },
  };
}
function cacheRequest(input: ContextCheckpointInput): Context {
  return { systemPrompt: "actor-only system", messages: convertToLlm(stampUserMessagesForLlm(
    normalizeToolCallPairs(buildSessionContext(input.entries).messages))), tools: [] };
}

describe("shared checkpoint builder", () => {
  it("recovers an intermediate decision after a chunk retry without expanding the provider request", async () => {
    const complete = vi.fn<Models["completeSimple"]>()
      .mockResolvedValueOnce(reply("## Key Decisions\n- Only the host may grant access."))
      .mockResolvedValueOnce(reply("## Goal\n- Continue."));
    const input = fixture(complete);
    input.binding.lengthRetry = "chunks";
    const result = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint.summary).toContain("Only the host may grant access.");
    expect(result.checkpoint.summary).toContain("## Goal");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(complete.mock.calls[1][1])).not.toContain("### Earlier checkpoint evidence");
  });

  it.each([false, true])("restores omitted sources after a JSON round trip (cached=%s)", async (cached) => {
    const complete = vi.fn<Models["completeSimple"]>(async () => reply("## Goal\n- Continue."));
    const input = fixture(complete);
    const first = input.entries[0];
    if (first.type !== "message") throw Error("fixture entry");
    const source = "https://github.com/example/reference";
    first.message = { role: "user", content: "Compare " + source, timestamp: 1 };
    if (cached) input.request = captureCompactionRequest(input.binding.model, cacheRequest(input),
      { sessionId: "actor-session", cacheRetention: "long" });
    const build = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!build.ok) throw Error(build.message);
    expect(build.checkpoint.details).toMatchObject({
      summaryRequestMode: cached ? "cached_suffix" : "text_fallback",
      summaryStoredChars: build.checkpoint.summary.length,
    });
    const restored = restoredContextEntries(input.entries.filter((e): e is MessageEntry => e.type === "message"),
      JSON.parse(JSON.stringify(build.checkpoint)));
    expect(restored.find(e => e.type === "compaction")?.summary).toContain(source);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("freezes binding, metadata and entries before asynchronous text generation", async () => {
    const entered = deferred<void>();
    const finish = deferred<AssistantMessage>();
    const complete = vi.fn<Models["completeSimple"]>(async () => {
      entered.resolve(); return finish.promise;
    });
    const input = fixture(complete);
    const auth = input.binding.provider.resolveAuth;
    const original = structuredClone(input.entries);
    const pending = buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    input.binding.model.id = "fallback";
    input.binding.provider.modelId = "fallback";
    input.binding.provider.headers!["X-Actor"] = "changed";
    input.details!.actorMetadata = { name: "changed" };
    const first = input.entries[0];
    if (first.type !== "message") throw Error("fixture entry");
    first.message = { role: "user", content: "changed history", timestamp: 10 };
    await entered.promise;
    expect(complete.mock.calls[0][0].id).toBe("primary");
    expect(complete.mock.calls[0][2]?.headers).toMatchObject({ "X-Actor": "original" });
    expect(input.binding.provider.resolveAuth).toBe(auth);
    finish.resolve(reply());
    const result = await pending;
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint).toMatchObject({ providerId: "original-provider", modelId: "primary",
      throughMessageId: "actor:entry:2", details: { generation: 1, actorMetadata: { name: "original" },
        summaryRequestMode: "text_fallback", retainedTailMode: "active_turn" } });
    expect(result.entries).toEqual(original);
  });

  it("uses the same cache strategy and preserves the complete authored summary", async () => {
    const text = "  full summary\n" + "facts ".repeat(4_000) + " END  ";
    const complete = vi.fn<Models["completeSimple"]>(async () => reply(text));
    const input = fixture(complete);
    const request = cacheRequest(input);
    input.request = captureCompactionRequest(input.binding.model, request, { sessionId: "actor-session", cacheRetention: "long" });
    const result = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint.summary).toBe(text);
    expect(result.checkpoint.details).toMatchObject({ summaryRequestMode: "cached_suffix" });
    expect(complete.mock.calls[0][1].systemPrompt).toBe("actor-only system");
    expect(complete.mock.calls[0][2]).toMatchObject({ sessionId: "actor-session", cacheRetention: "long" });
  });

  it("has no checkpoint or lossy recovery when summary generation fails", async () => {
    const complete = vi.fn<Models["completeSimple"]>(async () => reply("truncated summary", "length"));
    const input = fixture(complete);
    const entries = structuredClone(input.entries);
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("checkpoint");
    expect(input.entries).toEqual(entries);
  });

  it("does not issue a summary request for an already cancelled build", async () => {
    const complete = vi.fn<Models["completeSimple"]>(async () => reply());
    const input = fixture(complete);
    const result = await buildContextCheckpoint(input, AbortSignal.abort(), "active_turn");
    expect(result.ok).toBe(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it("isolates simultaneous actors and restores a JSON checkpoint with its later tail", async () => {
    const a = fixture(async () => reply("actor A summary"));
    const b = fixture(async () => reply("actor B summary"));
    b.binding.provider.id = "actor-B";
    b.entries = b.entries.map((entry) => ({ ...entry, id: entry.id.replace("actor:", "actor-B:"),
      parentId: entry.parentId?.replace("actor:", "actor-B:") ?? null }));
    b.throughMessageId = b.entries.at(-1)!.id;
    const [ra, rb] = await Promise.all([buildContextCheckpoint(a, new AbortController().signal, "active_turn"),
      buildContextCheckpoint(b, new AbortController().signal, "active_turn")]);
    if (!ra.ok || !rb.ok) throw Error("fixture build failed");
    expect(ra.checkpoint.summary).toContain("actor A");
    expect(rb.checkpoint.summary).toContain("actor B");
    expect(ra.checkpoint.id).not.toBe(rb.checkpoint.id);
    const later: MessageEntry = { type: "message", id: "actor:later", seq: 3, parentId: a.throughMessageId!,
      timestamp: 5, message: { role: "user", content: "post-checkpoint task", timestamp: 5 } };
    const checkpoint = JSON.parse(JSON.stringify(ra.checkpoint));
    const raw = [...a.entries.filter((entry): entry is MessageEntry => entry.type === "message"), later];
    const before = JSON.stringify(raw);
    const restored = restoredContextEntries(raw, checkpoint);
    const context = buildSessionContext(restored).messages;
    expect(JSON.stringify(context)).toContain("actor A summary");
    expect(context.at(-1)).toEqual(later.message);
    expect(JSON.stringify(context)).not.toContain("actor B");
    expect(JSON.stringify(raw)).toBe(before);
    expect(restored.map((entry) => entry.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("retains model-derived small-window and 90-percent policy independently", () => {
    expect(contextBudget({ contextWindow: 315_000 }, [])).toMatchObject({ hardLimit: 283_500, keepRecentTokens: 28_350 });
    expect(contextBudget({ contextWindow: 32_000 }, [])).toMatchObject({ hardLimit: 16_000, keepRecentTokens: 4_000 });
    expect(contextBudget({ contextWindow: 8_000 }, [])).toMatchObject({ hardLimit: 4_000, keepRecentTokens: 2_000 });
  });
});
