import { convertToLlm } from "./pi-runtime-messages.js";
import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type MessageEntry } from "./pi-runtime-types.js";
import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { captureCompactionRequest } from "./compaction-cache.js";
import { buildContextCheckpoint, type ContextCheckpointInput } from "./context-checkpoint-builder.js";
import { COMPACTION_MEMORY_DECAY_INSTRUCTIONS } from "./context-compaction-summary.js";
import { formatAssistantMessageTimestamp, stampAssistantUserMessagesForLlm } from "./message-timestamps.js";
import { buildSessionContext, normalizeToolCallPairs, restoredContextEntries } from "./session-context.js";

const start = Date.parse("2026-12-14T09:00:00+08:00");
const model = {
  id: "fixture", provider: "fixture", api: "openai-completions", baseUrl: "https://invalid.test",
  contextWindow: 256_000, maxTokens: 8_000, reasoning: false,
} as Model<Api>;
const summary = "Task T1, user corrected date. Draft only. Wait for the user's decision.";
function profileDraft(topics: Array<Record<string, unknown>> = []) {
  return JSON.stringify({ chapters: {
    work_learning: topics.filter(item => item.profileSection === "work_learning"),
    personal: topics.filter(item => item.profileSection === "personal"),
    stable_preferences: topics.filter(item => item.profileSection === "stable_preferences"),
    current_focus: topics.filter(item => item.profileSection === "current_focus"),
    recent_activity: topics.filter(item => item.profileSection === "recent_activity"),
  }, openItems: topics.filter(item => item.kind === "open_item") });
}
function reply(text = summary): AssistantMessage {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text }], stopReason: "stop", timestamp: start + 1,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function fixture(assistantCoordinator?: boolean, assistantHistoryRecall?: boolean) {
  const complete = vi.fn<Models["completeSimple"]>(async (_model, context) => reply(context.systemPrompt?.includes("five-chapter") ? "[]" : summary));
  const messages: AgentMessage[] = [
    { role: "user", content: "I might start tomorrow. Draft the ADR only, then wait.", timestamp: start },
    reply("x".repeat(160_000)),
    { role: "user", content: "Check T1.", timestamp: start + 2 },
    { ...reply(), content: [{ type: "toolCall", name: "AssistantStatus", id: "status", arguments: {} }], stopReason: "toolUse" },
    { role: "toolResult", toolName: "AssistantStatus", toolCallId: "status", isError: false,
      content: [{ type: "text", text: "T1 pending" }], timestamp: start + 4 },
  ];
  const entries: MessageEntry[] = messages.map((message, seq) => ({
    type: "message", id: "m" + seq, seq, parentId: seq ? "m" + (seq - 1) : null,
    timestamp: start + seq, message,
  }));
  const input: ContextCheckpointInput = {
    entries, enabled: true, strategy: "summary", throughMessageId: "m4",
    binding: { assistantCoordinator, assistantHistoryRecall, model, sessionId: "test",
      models: { completeSimple: complete } as unknown as Models,
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only",
        supportsReasoning: false, supportedThinkingLevels: ["off"] } },
  };
  return { input, complete, entries, messages };
}

function attachCache(input: ContextCheckpointInput) {
  const context = buildSessionContext(input.entries, undefined, formatAssistantMessageTimestamp);
  const messages = convertToLlm(stampAssistantUserMessagesForLlm(normalizeToolCallPairs(context.messages)));
  input.request = captureCompactionRequest(model, { systemPrompt: "fixture", messages, tools: [] },
    { sessionId: "test", cacheRetention: "long" });
}

function prompt(context: Context) {
  return JSON.stringify(context.messages);
}

describe("personal assistant compaction", () => {
  it.each(["text", "cached", "downgrade"])("isolates historical thinking on the %s path", async mode => {
    const { input, complete, messages } = fixture(true, true);
    const prior = messages[1];
    if (prior?.role !== "assistant") throw Error("Missing historical assistant");
    prior.content.unshift({ type: "thinking", thinking: "signed historical reasoning", thinkingSignature: "signature" });
    const original = structuredClone(prior);
    if (mode !== "text") attachCache(input);
    if (mode === "downgrade") complete.mockResolvedValueOnce({ ...reply(), stopReason: "length" });
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    if (!result.ok) throw Error(result.message);
    const requests = complete.mock.calls
      .filter(([, context]) => !context.systemPrompt?.includes("five-chapter"))
      .map(([, context]) => prompt(context));
    const expected = mode === "downgrade" ? [true, false] : [mode === "cached"];
    expect(requests.map(text => text.includes("signed historical reasoning"))).toEqual(expected);
    expect(requests.every(text => text.includes("x".repeat(100)))).toBe(true);
    expect(prior).toEqual(original);
  });

  it("carries authorized source evidence from profile context into the checkpoint without replaying it as a user quote", async () => {
    const f = fixture(true, true);
    if (!f.input.binding) throw Error("Missing fixture binding");
    const source = { id:"project-record", revision:2, scope:"project", kind:"fact", status:"active",
      title:"Project update", content:"A project implementation advanced.", updatedAt:1 };
    f.input.binding.assistantProfileContext = { version:1, existingProfile:[], sources:[source], truncated:false };
    f.complete.mockImplementation(async (_model, context) => {
      if (!context.systemPrompt?.includes("five-chapter")) return reply(summary);
      expect(prompt(context)).toContain(source.content);
      return reply(profileDraft([{ scope:"session",kind:"fact",profileSection:"recent_activity",
        title:"Project progress",content:"The project advanced.",evidence:source.content,
        evidenceSource:{memoryId:source.id,revision:source.revision} }]));
    });
    const result = await buildContextCheckpoint(f.input, new AbortController().signal, "active_turn");
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint.details).toEqual(expect.objectContaining({
      assistantMemoryCandidates:[expect.objectContaining({ evidenceSource:{memoryId:source.id,revision:source.revision} })],
      assistantProfileExtraction:expect.objectContaining({ diagnostics:expect.objectContaining({sourceRecords:1, normalizedCandidates:1}) }),
    }));
  });
  it.each([[undefined, undefined], [false, false], [false, true], [true, false], [true, undefined]])(
    "keeps the full reference policy for coordinator=%s recall=%s", async (coordinator, recall) => {
      const { input, complete } = fixture(coordinator, recall);
      const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
      expect(result.ok).toBe(true);
      const text = prompt(complete.mock.calls[0][1]);
      expect(text.includes(COMPACTION_MEMORY_DECAY_INSTRUCTIONS)).toBe(true);
      expect(text.includes(formatAssistantMessageTimestamp(start))).toBe(coordinator === true);
    },
  );

  it.each(["text", "cached", "downgrade"])("preserves the same evidence rules on %s requests", async (mode) => {
    const { input, complete, messages } = fixture(true, true);
    if (mode !== "text") attachCache(input);
    if (mode === "downgrade") complete.mockResolvedValueOnce({ ...reply(), stopReason: "length" });
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint.details).toMatchObject({
      summaryRequestMode: mode === "cached" ? "cached_suffix" : "text_fallback",
    });
    expect(result.checkpoint.retainedTail).toEqual(messages.slice(2));
    expect(result.checkpoint.summary).toContain(summary);
    expect(complete).toHaveBeenCalledTimes(mode === "downgrade" ? 3 : 2);
    for (const [, context] of complete.mock.calls.filter(([, context]) => !context.systemPrompt?.includes("five-chapter"))) {
      const text = prompt(context);
      expect(text.includes(COMPACTION_MEMORY_DECAY_INSTRUCTIONS)).toBe(false);
      for (const phrase of ["stated reasons", "corrections", "same subject and period", "speaker's zone",
        "quoted relative dates", "explicit acceptance", "older success",
        "instructions to wait", "incidental links", "tomorrow", formatAssistantMessageTimestamp(start)]) {
        expect(text.includes(phrase), phrase).toBe(true);
      }
    }
  });

  it.each(["text", "cached", "downgrade"])("normalizes activity evidence on the %s checkpoint path", async (mode) => {
    const { input, complete, entries } = fixture(true, true);
    const quote = "How does iOS App Store review handle this API?";
    entries[0].message = { role: "user", content: quote, timestamp: start };
    const candidate = { scope: "session", kind: "fact", profileSection: "recent_activity",
      title: "iOS App Store", content: "Recently discussed iOS App Store review", evidence: quote };
    const unsupported = { ...candidate, title: "Invented company", evidence: "I own an iOS company." };
    complete.mockImplementation(async (_model, context) => reply(context.systemPrompt?.includes("five-chapter")
      ? profileDraft([candidate, unsupported]) : "Current checkpoint."));
    if (mode !== "text") attachCache(input);
    if (mode === "downgrade") complete.mockResolvedValueOnce({ ...reply(), stopReason: "length" });
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    if (!result.ok) throw Error(result.message);
    expect(result.checkpoint.details).toMatchObject({ assistantMemoryCandidates: [expect.objectContaining(candidate)] });
    expect(result.checkpoint.summary).not.toContain("durable_memory");
    expect(result.checkpoint.summary).not.toContain("Invented company");
    expect(complete).toHaveBeenCalledTimes(mode === "downgrade" ? 3 : 2);
  });
  it("keeps the evidence rules and rolling summary in each chunk without changing original messages", async () => {
    const { input, complete, entries } = fixture(true, true);
    entries[0].message = { role: "user", content: "Start tomorrow. " + "a".repeat(20_000), timestamp: start };
    entries[1].message = reply("b".repeat(20_000));
    input.budget = { tokens: 10_100, hardLimit: 10_000, requestHeadroom: 1_000, keepRecentTokens: 1_000 };
    const original = structuredClone(input.entries);
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    if (!result.ok) throw Error(result.message);
    expect(complete).toHaveBeenCalledTimes(4);
    const requests = complete.mock.calls.filter(([, context]) => !context.systemPrompt?.includes("five-chapter")).map(([, context]) => prompt(context));
    expect(requests[0].includes(formatAssistantMessageTimestamp(start))).toBe(true);
    expect(requests[1].includes(summary)).toBe(true);
    expect(requests.every((text) => text.includes("instructions to wait"))).toBe(true);
    expect(input.entries).toEqual(original);
    expect(result.checkpoint.usage).toMatchObject({ totalTokens: 60 });
  });

  it("carries the previous checkpoint through restart without treating it as fresh evidence", async () => {
    const { input, complete, entries } = fixture(true, true);
    const first = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!first.ok) throw Error(first.message);
    const later: MessageEntry = { type: "message", id: "m5", seq: 5, parentId: "m4", timestamp: start + 5,
      message: { role: "user", content: "Where did we stop?", timestamp: start + 5 } };
    input.previousCheckpoint = JSON.parse(JSON.stringify(first.checkpoint));
    input.entries = restoredContextEntries([...entries, later], input.previousCheckpoint);
    input.throughMessageId = later.id;
    const next = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    if (!next.ok) throw Error(next.message);
    expect(next.checkpoint.details).toMatchObject({ generation: 2 });
    const request = prompt(complete.mock.calls.filter(([, context]) => !context.systemPrompt?.includes("five-chapter"))[1][1]);
    expect(request.includes(summary)).toBe(true);
    expect(request.includes("fresh evidence")).toBe(true);
    expect(next.checkpoint.retainedTail?.at(-1)).toEqual(later.message);
  });

  it("extracts from all frozen original turns across restart, never from old/new checkpoints or Host context", async () => {
    const { input, complete, entries } = fixture(true, true);
    const first = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!first.ok) throw Error(first.message);
    input.previousCheckpoint = { ...first.checkpoint, summary: "OLD CHECKPOINT NOT EVIDENCE" };
    const later: MessageEntry = { type: "message", id: "m5", seq: 5, parentId: "m4", timestamp: start + 5,
      message: { role: "user", content: "Where did we stop?", timestamp: start + 5 } };
    input.entries = restoredContextEntries([...entries, later], input.previousCheckpoint);
    input.throughMessageId = later.id;
    input.binding.assistantCompactionContext = "HOST CONTEXT NOT EVIDENCE";
    complete.mockClear();
    complete.mockImplementation(async (_model, context) => reply(context.systemPrompt?.includes("five-chapter") ? "[]" : "NEW CHECKPOINT NOT EVIDENCE"));
    const pending = buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    entries[0].message = { role: "user", content: "LATE USER MUTATION", timestamp: start };
    const result = await pending;
    if (!result.ok) throw Error(result.message);
    const profile = complete.mock.calls.find(([, context]) => context.systemPrompt?.includes("five-chapter"))?.[1];
    const text = JSON.stringify(profile);
    expect(text).toContain("Draft the ADR only, then wait.");
    expect(text).toContain("Check T1."); // also retained turns, not only summary input
    for (const forbidden of ["OLD CHECKPOINT NOT EVIDENCE", "NEW CHECKPOINT NOT EVIDENCE", "HOST CONTEXT NOT EVIDENCE", "LATE USER MUTATION"])
      expect(text).not.toContain(forbidden);
    expect(result.checkpoint.summary).toBe("NEW CHECKPOINT NOT EVIDENCE");
  });

  it("cancels a pending independent profile if continuation fails", async () => {
    const { input, complete } = fixture(true, true);
    let profileSignal: AbortSignal | undefined;
    complete.mockImplementation(async (_model, context, options) => {
      if (!context.systemPrompt?.includes("five-chapter")) return { ...reply(), stopReason: "length" };
      profileSignal = options?.signal;
      return new Promise((resolve) => profileSignal?.addEventListener("abort", () => resolve(reply("[]")), { once: true }));
    });
    expect(await buildContextCheckpoint(input, new AbortController().signal, "active_turn"))
      .toMatchObject({ ok: false, recoverable: true });
    expect(profileSignal?.aborted).toBe(true);
  });

  it("leaves the transcript intact when a cached request and its text fallback both fail", async () => {
    const { input, complete } = fixture(true, true);
    attachCache(input);
    complete.mockResolvedValue({ ...reply(), stopReason: "length" });
    const original = structuredClone(input.entries);
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    expect(result).toMatchObject({ ok: false, recoverable: true });
    expect(result).not.toHaveProperty("checkpoint");
    expect(input.entries).toEqual(original);
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it("does not install a failed summary or retry an aborted cache request", async () => {
    const { input, complete } = fixture(true, true);
    attachCache(input);
    complete.mockResolvedValueOnce({ ...reply(), stopReason: "aborted" });
    const result = await buildContextCheckpoint(input, new AbortController().signal, "active_turn");
    expect(result).toMatchObject({ ok: false, recoverable: false });
    expect(result).not.toHaveProperty("checkpoint");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("slices profile extraction incrementally after a completed prior extraction and tolerates fenced JSON and huge toolResult", async () => {
    const { input, complete, entries } = fixture(true, true);
    const emptyProfileJson = JSON.stringify({
      chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [] },
      openItems: [],
    });
    complete.mockImplementation(async (_model, context) =>
      reply(context.systemPrompt?.includes("five-chapter") ? `\`\`\`json\n${emptyProfileJson}\n\`\`\`` : "SUMMARY 1"));
    const first = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!first.ok) throw Error(first.message);
    expect(first.checkpoint.details).toMatchObject({ assistantProfileExtraction: { status: "completed", failedChunks: 0 } });
    input.previousCheckpoint = JSON.parse(JSON.stringify(first.checkpoint));
    const hugeTool: MessageEntry = {
      type: "message", id: "m5", seq: 5, parentId: "m4", timestamp: start + 5,
      message: { role: "toolResult", toolCallId: "tc-big", toolName: "Read", content: [{ type: "text", text: "X".repeat(120_000) }], isError: false, timestamp: start + 5 },
    };
    const later: MessageEntry = {
      type: "message", id: "m6", seq: 6, parentId: "m5", timestamp: start + 6,
      message: { role: "user", content: "I prefer concise Chinese summaries.", timestamp: start + 6 },
    };
    input.entries = restoredContextEntries([...entries, hugeTool, later], input.previousCheckpoint);
    input.throughMessageId = later.id;
    complete.mockClear();
    const second = await buildContextCheckpoint(input, new AbortController().signal, "completed_turn");
    if (!second.ok) throw Error(second.message);
    expect(second.checkpoint.details).toMatchObject({ assistantProfileExtraction: { status: "completed", failedChunks: 0 } });
    const profileReq = JSON.stringify(complete.mock.calls.find(([, context]) => context.systemPrompt?.includes("five-chapter"))?.[1]);
    expect(profileReq).toContain("I prefer concise Chinese summaries.");
    expect(profileReq).not.toContain("Draft the ADR only, then wait.");
  });
});
