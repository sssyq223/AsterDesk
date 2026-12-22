import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, type Model, type Models } from "@earendil-works/pi-ai";
import { formatSessionMessage } from "@asterdesk/shared";
import { describe, expect, it, vi } from "vitest";
import { generateAssistantProfile, ASSISTANT_PROFILE_INSTRUCTIONS } from "./assistant-profile-extraction.js";
import { type CompactionBinding } from "./context-compaction-summary.js";
import { extractAssistantCompactionCandidates, type AssistantCompactionCandidate } from "./memory-compaction.js";

const model = { id: "fixture", provider: "fixture", api: "openai-completions", baseUrl: "https://invalid.test",
  contextWindow: 32_000, maxTokens: 4_000, reasoning: false } as Model<Api>;
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function response(text: string): AssistantMessage {
  return { role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [{ type: "text", text }], stopReason: "stop", timestamp: 1, usage };
}
function activity(title: string, evidence: string, section = "current_focus"): AssistantCompactionCandidate {
  return { scope: "session", kind: "fact", title, content: title, evidence,
    profileSection: section as AssistantCompactionCandidate["profileSection"] };
}
const envelope = (items: unknown[]) => `<durable_memory>${JSON.stringify(items)}</durable_memory>`;
function binding(complete: Models["completeSimple"]): CompactionBinding {
  return { model, sessionId: "fixture", assistantCoordinator: true, assistantHistoryRecall: true,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only", supportsReasoning: false,
      supportedThinkingLevels: ["off"] }, models: { completeSimple: complete } as unknown as Models };
}
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });

it("uses the original conversation as context but accepts only exact original user evidence", async () => {
  const quote = "I am focusing on AsterDesk.";
  const valid = activity("AsterDesk", quote);
  const messages = [response("I own an iOS company."), user(quote), user(formatSessionMessage("I launched the worker project.", {
    messageId: "worker", sourceSessionId: "worker", sourceTitle: "Worker project", targetSessionId: "fixture", kind: "completion",
  }))];
  const original = structuredClone(messages);
  const complete = vi.fn<Models["completeSimple"]>(async () => response(JSON.stringify({
    chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [valid,
      activity("Invented ownership", "I own an iOS company."), activity("Worker project", "I launched the worker project."),
      activity("New summary", "NEW CONTINUATION SUMMARY")], recent_activity: [],
    }, openItems: [],
  })));
  const activeBinding = binding(complete);
  const webSearchModel = { ...model, webSearch: true };
  activeBinding.model = webSearchModel;
  const result = await generateAssistantProfile({ binding: activeBinding, messages }, new AbortController().signal);
  expect(result).toMatchObject({ status: "completed", candidates: [expect.objectContaining(valid)], chunks: 1, failedChunks: 0, usage });
  const [sentModel, context, options] = complete.mock.calls[0];
  expect(sentModel).toMatchObject({ webSearch: false });
  expect(context.tools).toBeUndefined();
  expect(context.systemPrompt).toBe(ASSISTANT_PROFILE_INSTRUCTIONS);
  expect(JSON.stringify(context)).toContain("I own an iOS company.");
  expect(JSON.stringify(context)).not.toContain("NEW CONTINUATION SUMMARY");
  expect(options).toMatchObject({ sessionId: "fixture", timeoutMs: 120_000, cacheRetention: "none" });
  expect(messages).toEqual(original);
});

it("merges independent original-message chunks with quotas and accounts for all provider usage", async () => {
  const outputs: AssistantCompactionCandidate[][] = Array.from({ length: 3 }, (_, part) => [
    ...Array.from({ length: 4 }, (_, i): AssistantCompactionCandidate => ({ scope: "global", kind: "open_item", title: `Todo ${part}-${i}`,
      content: "Check later", evidence: `Please check ${part}-${i}.` })),
    ...Array.from({ length: 2 }, (_, i) => activity(`Focus ${part}-${i}`, `I focus on ${part}-${i}.`)),
    ...Array.from({ length: 2 }, (_, i) => activity(`Recent ${part}-${i}`, `We discussed ${part}-${i}.`, "recent_activity")),
  ]);
  const asDraft = (items: AssistantCompactionCandidate[]) => ({ chapters: {
    work_learning: [], personal: [], stable_preferences: [], current_focus: items.filter(item => item.profileSection === "current_focus"),
    recent_activity: items.filter(item => item.profileSection === "recent_activity"),
  }, openItems: items.filter(item => item.kind === "open_item") });
  const messages = outputs.map((items) => user(items.map((item) => item.evidence).join("\n") + "x".repeat(17_000)));
  const complete = vi.fn<Models["completeSimple"]>();
  outputs.forEach((items) => complete.mockResolvedValueOnce(response(JSON.stringify(asDraft(items)))));
  const result = await generateAssistantProfile({ binding: binding(complete), messages,
    budget: { hardLimit: 10_000, requestHeadroom: 1_000 } }, new AbortController().signal);
  expect(complete).toHaveBeenCalledTimes(3);
  expect(result).toMatchObject({ status: "completed", chunks: 3, usage: { totalTokens: 45 } });
  expect(result.candidates).toHaveLength(16);
  expect(result.candidates.filter((item) => item.kind === "open_item")).toHaveLength(8);
  expect(result.candidates.filter((item) => item.profileSection === "current_focus")).toHaveLength(4);
  expect(result.candidates.filter((item) => item.profileSection === "recent_activity")).toHaveLength(4);
  complete.mock.calls.forEach(([, context], i) => {
    const text = JSON.stringify(context.messages);
    expect(text).toContain(`I focus on ${i}-0.`);
    expect(text).not.toContain('"candidates"');
    expect(text).not.toContain(`Todo ${Math.max(0, i - 1)}-0`);
  });
});

it.each(["throw", "malformed", "tools", "length"])("safely reports %s and accounts for returned usage", async (mode) => {
  const complete = vi.fn<Models["completeSimple"]>(async () => {
    if (mode === "throw") throw new Error("Private transport detail");
    if (mode === "tools") return { ...response("[]"), content: [{ type: "toolCall", id: "x", name: "Bash", arguments: {} }], stopReason: "toolUse" };
    return { ...response(mode === "malformed" ? "private malformed body" : "[]"), stopReason: mode === "length" ? "length" : "stop" };
  });
  const result = await generateAssistantProfile({ binding: binding(complete), messages: [user("Keep replies short.")] }, new AbortController().signal);
  expect(result).toMatchObject({ status: "failed", failedChunks: 1, candidates: [], error: mode === "throw" ? "provider_failed" : "invalid_response" });
  expect(result.usage?.totalTokens).toBe(mode === "throw" ? undefined : 15);
  expect(JSON.stringify(result)).not.toMatch(/Private|private|Bash/);
});

it("continues original chunks after malformed output without reusing generated text", async () => {
  const complete = vi.fn<Models["completeSimple"]>()
    .mockResolvedValueOnce(response("PRIVATE BAD JSON"))
    .mockResolvedValueOnce(response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [],
      current_focus: [], recent_activity: [activity("Latest focus", "I focus on B.")] }, openItems: [] })));
  const result = await generateAssistantProfile({ binding: binding(complete),
    messages: [user("I focus on A." + "x".repeat(17_000)), user("I focus on B." + "y".repeat(17_000))],
    budget: { hardLimit: 10_000, requestHeadroom: 1_000 } }, new AbortController().signal);
  expect(result).toMatchObject({ status: "failed", chunks: 2, failedChunks: 1, candidates: [expect.objectContaining({ title: "Latest focus" })], usage: { totalTokens: 30 } });
  expect(JSON.stringify(complete.mock.calls[1][1])).not.toContain("PRIVATE BAD JSON");
});

it("cancels its request and never starts another chunk or accepts a late result", async () => {
  const abort = new AbortController();
  let release!: (reply: AssistantMessage) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const complete = vi.fn<Models["completeSimple"]>(async (_model, _context, options) => {
    expect(options?.signal).toBe(abort.signal); entered();
    return new Promise((resolve) => { release = resolve; });
  });
  const pending = generateAssistantProfile({ binding: binding(complete), messages: [user("a".repeat(17_000)), user("b".repeat(17_000))],
    budget: { hardLimit: 10_000, requestHeadroom: 1_000 } }, abort.signal);
  await started;
  abort.abort(); release(response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [] }, openItems: [] })));
  await expect(pending).rejects.toThrow();
  expect(complete).toHaveBeenCalledTimes(1);
});

it("counts transient failed attempts and successful extraction without changing retry policy", async () => {
  vi.useFakeTimers();
  try {
    const complete = vi.fn<Models["completeSimple"]>()
      .mockResolvedValueOnce({ ...response(""), stopReason: "error", errorMessage: "503 service unavailable" })
      .mockResolvedValueOnce(response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [] }, openItems: [] })));
    const pending = generateAssistantProfile({ binding: binding(complete), messages: [user("Keep replies short.")] }, new AbortController().signal);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ status: "completed", usage: { totalTokens: 30 } });
    expect(complete).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("freezes later original chunks before awaiting the first provider reply", async () => {
  const messages = [user("I focus on A." + "x".repeat(17_000)), user("I focus on B." + "y".repeat(17_000))];
  let release!: (reply: AssistantMessage) => void;
  const complete = vi.fn<Models["completeSimple"]>()
    .mockImplementationOnce(async () => new Promise((resolve) => { release = resolve; }))
    .mockResolvedValueOnce(response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [],
      current_focus: [], recent_activity: [activity("B", "I focus on B.")] }, openItems: [] })));
  const pending = generateAssistantProfile({ binding: binding(complete), messages,
    budget: { hardLimit: 10_000, requestHeadroom: 1_000 } }, new AbortController().signal);
  messages[1] = user("LATE MUTATION");
  release(response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [] }, openItems: [] })));
  expect(await pending).toMatchObject({ candidates: [expect.objectContaining({ title: "B" })] });
  expect(JSON.stringify(complete.mock.calls[1][1])).toContain("I focus on B.");
  expect(JSON.stringify(complete.mock.calls[1][1])).not.toContain("LATE MUTATION");
});

it("rejects over-budget original messages without truncation or a provider request", async () => {
  const complete = vi.fn<Models["completeSimple"]>();
  expect(await generateAssistantProfile({ binding: binding(complete), messages: [user("x".repeat(200_000))] }, new AbortController().signal))
    .toMatchObject({ status: "failed", error: "input_budget", candidates: [] });
  expect(complete).not.toHaveBeenCalled();
});

describe("independent assistant extraction quotas", () => {
  it("keeps the newest original evidence for duplicate facts without collapsing distinct directions", () => {
    const old = activity("Current focus", "I am focusing on AsterDesk.");
    const latest = { ...old, evidence: "AsterDesk is still my focus." };
    const another = { ...activity("Current focus", "Companion Orb is another focus."), content: "Companion Orb" };
    expect(extractAssistantCompactionCandidates(envelope([old, latest, another])))
      .toEqual([expect.objectContaining(latest), expect.objectContaining(another)]);
  });
  it("reserves 4 slots per session activity section independently of 8 durable entries", () => {
    const durable = Array.from({ length: 12 }, (_, i) => ({ scope: "session", kind: "open_item", title: `Todo ${i}`,
      content: `Todo ${i}`, evidence: `Please check ${i}.` }));
    const focus = Array.from({ length: 7 }, (_, i) => activity(`Focus ${i}`, `I focus on ${i}.`));
    const recent = Array.from({ length: 7 }, (_, i) => activity(`Recent ${i}`, `We discussed ${i}.`, "recent_activity"));
    const result = extractAssistantCompactionCandidates(envelope([...durable, ...focus, ...recent]));
    expect(result).toHaveLength(16);
    expect(result.filter((item) => item.kind === "open_item")).toHaveLength(8);
    expect(result.filter((item) => item.profileSection === "current_focus").map((item) => item.title))
      .toEqual(focus.slice(-4).map((item) => item.title));
    expect(result.filter((item) => item.profileSection === "recent_activity").map((item) => item.title))
      .toEqual(recent.slice(-4).map((item) => item.title));
  });

  it("deduplicates before quotas, preserves global activities, rejects incompatible scopes/kinds and oversized evidence", () => {
    const valid = activity("AsterDesk", "I am focusing on AsterDesk.");
    const global = { ...valid, scope: "global" };
    const invalid = [
      { ...valid, scope: "project" }, { ...valid, scope: "daily" },
      { ...valid, kind: "preference" }, { ...valid, kind: "decision" },
      { ...valid, profileSection: "work_learning" }, { ...valid, profileSection: "personal" },
      { ...valid, profileSection: "stable_preferences" }, { ...valid, evidence: "x".repeat(1001) },
      { ...valid, profileSection: "stable_preferences", kind: "preference" },
      { ...valid, profileSection: "work_learning", scope: "project" },
      { ...valid, profileSection: "personal", scope: "project" },
      { ...valid, profileSection: "stable_preferences", kind: "preference", scope: "project" },
    ];
    const result = extractAssistantCompactionCandidates(envelope([...Array(20).fill(valid), global, ...invalid]));
    expect(result).toEqual([expect.objectContaining(valid), expect.objectContaining(global)]);
  });
});

it("keeps accumulated results on provider-local abort while the owner remains live", async () => {
  const messages = [user("original-first " + "x".repeat(17_000)), user("original-second " + "y".repeat(17_000))];
  for (const throws of [false, true]) {
    let calls = 0;
    const complete = vi.fn<Models["completeSimple"]>(async () => {
      calls++;
      if (calls === 1) return response(JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [],
        current_focus: [activity("First topic", "original-first")], recent_activity: [] }, openItems: [] }));
      if (throws) throw Object.assign(new Error("Local provider abort"), { name: "AbortError" });
      return { ...response(""), stopReason: "aborted" as const };
    });
    const signal = new AbortController().signal;
    const result = await generateAssistantProfile({ binding: binding(complete), messages,
      budget: { hardLimit: 10_000, requestHeadroom: 0 } }, signal);
    expect(result.status).toBe("failed");
    expect(result.chunks).toBe(2);
    expect(result.failedChunks).toBe(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.usage?.totalTokens).toBe(throws ? 15 : 30);
    expect(signal.aborted).toBe(false);
  }
});
