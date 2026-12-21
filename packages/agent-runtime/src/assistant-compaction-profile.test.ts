import { type AgentMessage } from "@earendil-works/pi-agent-core";
import { type Api, type AssistantMessage, type Model, type Models } from "@earendil-works/pi-ai";
import { formatSessionMessage } from "@asterdesk/shared";
import { describe, expect, it, vi } from "vitest";
import { generateChunkedCompaction, generateCompactionText, type CompactionBinding } from "./context-compaction-summary.js";
import { type ShapedPreparation } from "./context-compaction-preparation.js";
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
const preparation = (messages: AgentMessage[]): ShapedPreparation => ({
  messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 100,
  previousSummary: "I already finished the obsolete project.", retainedTail: [],
  settings: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 100 },
  fileOps: { read: new Set(), written: new Set(), edited: new Set() },
});

it("merges original-user profile evidence from every actual chunk request, not the last summary", async () => {
  const quotes = ["I am focusing on AsterDesk.", "Companion Orb is another focus.",
    "I am looking for AI jobs in Hangzhou.", "How does iOS App Store review handle this API?"];
  const candidates = quotes.map((quote, i) => activity(
    ["AsterDesk", "Companion Orb", "Hangzhou AI job search", "Recently discussed iOS App Store review"][i],
    quote, i === 3 ? "recent_activity" : "current_focus"));
  const chunks: AgentMessage[][] = quotes.map((content) => [{ role: "user", content, timestamp: 1 }]);
  chunks[3].push(response("I own an iOS company."));
  chunks[3].push({ role: "user", content: formatSessionMessage("I launched the worker project.", {
    messageId: "worker", sourceSessionId: "worker", sourceTitle: "Worker project", targetSessionId: "fixture", kind: "completion",
  }), timestamp: 2 });
  const complete = vi.fn<Models["completeSimple"]>(async () => response("unused"));
  for (let i = 0; i < chunks.length; i++) complete.mockResolvedValueOnce(response(
    `Checkpoint ${i}.\n${envelope([candidates[i],
      activity("Invented ownership", "I own an iOS company.", "recent_activity"),
      activity("Worker project", "I launched the worker project.", "recent_activity"),
      activity("Obsolete", "I already finished the obsolete project."),
    ])}`));
  const binding: CompactionBinding = { model, sessionId: "fixture", assistantCoordinator: true, assistantHistoryRecall: true,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only", supportsReasoning: false,
      supportedThinkingLevels: ["off"] }, models: { completeSimple: complete } as unknown as Models };
  const source = preparation(chunks.flat());
  source.fileOps.read.add("latest-read.ts");
  source.fileOps.written.add("latest-write.ts");
  const original = structuredClone(source);
  const result = await generateChunkedCompaction((part, signal) => generateCompactionText(binding, part, signal),
    source, chunks, new AbortController().signal);
  if (!result.ok) throw Error(result.error.message);
  expect(result.value.details).toMatchObject({
    readFiles: ["latest-read.ts"], modifiedFiles: ["latest-write.ts"],
    assistantMemoryCandidates: candidates.map((item) => expect.objectContaining(item)),
  });
  expect(result.value.summary).toContain("Checkpoint 3.");
  expect(result.value.usage?.totalTokens).toBe(60);
  expect(complete).toHaveBeenCalledTimes(4);
  const lastRequest = JSON.stringify(complete.mock.calls[3][1]);
  expect(lastRequest).toContain("Checkpoint 2.");
  expect(lastRequest).not.toContain("Invented ownership");
  expect(lastRequest).not.toContain("Hangzhou AI job search");
  expect(source).toEqual(original);
});

it("keeps independent quotas and newest evidence across actual provider chunk responses", async () => {
  const durable = Array.from({ length: 12 }, (_, i) => ({ scope: "session", kind: "open_item", title: `Todo ${i}`,
    content: `Todo ${i}`, evidence: `Please check ${i}.` }));
  const focus = Array.from({ length: 6 }, (_, i) => activity(`Focus ${i}`, `I focus on ${i}.`));
  const recent = Array.from({ length: 6 }, (_, i) => activity(`Recent ${i}`, `We discussed ${i}.`, "recent_activity"));
  const older = activity("AsterDesk", "I might work on AsterDesk.");
  const latest = { ...activity("AsterDesk", "I am now focused on AsterDesk."), content: "AsterDesk is the current focus" };
  const outputs = [[...durable.slice(0, 6), ...focus.slice(0, 3), ...recent.slice(0, 3), older],
    [...durable.slice(6), ...focus.slice(3), ...recent.slice(3), latest, latest]];
  const chunks: AgentMessage[][] = outputs.map((items) => [{ role: "user",
    content: items.map((item) => item.evidence).join("\n"), timestamp: 1 }]);
  const complete = vi.fn<Models["completeSimple"]>(async () => response("unused"));
  outputs.forEach((items) => complete.mockResolvedValueOnce(response(`Current checkpoint\n${envelope(items)}`)));
  const binding: CompactionBinding = { model, sessionId: "fixture", assistantCoordinator: true, assistantHistoryRecall: true,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only", supportsReasoning: false,
      supportedThinkingLevels: ["off"] }, models: { completeSimple: complete } as unknown as Models };
  const result = await generateChunkedCompaction((part, signal) => generateCompactionText(binding, part, signal),
    preparation(chunks.flat()), chunks, new AbortController().signal);
  if (!result.ok) throw Error(result.error.message);
  const candidates = (result.value.details as { assistantMemoryCandidates: AssistantCompactionCandidate[] }).assistantMemoryCandidates;
  expect(candidates).toHaveLength(16);
  expect(candidates.filter((item) => item.kind === "open_item")).toHaveLength(8);
  expect(candidates.filter((item) => item.profileSection === "recent_activity")).toHaveLength(4);
  expect(candidates.filter((item) => item.profileSection === "current_focus")).toHaveLength(4);
  expect(candidates.filter((item) => item.title === "AsterDesk")).toEqual([expect.objectContaining(latest)]);
  expect(result.value.usage?.totalTokens).toBe(30);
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
