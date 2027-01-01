import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, Models } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { ASSISTANT_PROFILE_INSTRUCTIONS, generateAssistantProfile } from "./assistant-profile-extraction.js";

it("requests concise profile prose while preserving evidence and honest automatic provenance", () => {
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Write each profile item as one short, natural sentence");
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Do not turn a one-off test instruction into a stable preference");
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Do not enumerate technical terms, repository details, or tool steps");
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Evidence-checked profile facts and preferences are saved automatically");
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Never claim that an automatically saved item was user-confirmed");
  expect(ASSISTANT_PROFILE_INSTRUCTIONS).toContain("Keep each original user quote verbatim in evidence, not in the profile prose");
});

const model = { id: "fixture", provider: "fixture", api: "openai-completions", baseUrl: "https://invalid.test",
  contextWindow: 32_000, maxTokens: 4_000, reasoning: false } as Model<Api>;
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const source = { id: "project-record", revision: 3, scope: "project", kind: "fact", status: "active",
  title: "Companion Orb", content: "The duplicate bubble fix was verified; QQ remains unverified.", updatedAt: 12, projectTag: "Companion Orb" };
const oldProfile = { id: "profile-record", revision: 2, scope: "global", kind: "preference", status: "active",
  title: "Replies", content: "Keep replies concise.", updatedAt: 10, profileSection: "stable_preferences" };
const hostContext = { version: 1 as const, existingProfile: [oldProfile], sources: [source], truncated: false };
const draft = (chapters: Record<string, unknown[]> = {}, openItems: unknown[] = []) => ({
  chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [], ...chapters }, openItems,
});
const topic = (title: string, evidence: string, scope = "session") => ({ title, content: title, evidence, scope, kind: "fact" });
function fixture(output: unknown) {
  const message = (text: string): AssistantMessage => ({ role: "assistant", api: model.api, provider: model.provider,
    model: model.id, content: [{ type: "text", text }], stopReason: "stop", timestamp: 1, usage } satisfies AssistantMessage);
  const complete = vi.fn<Models["completeSimple"]>(async () => message(JSON.stringify(output)));
  return { complete, message, binding: { model, sessionId: "fixture", models: { completeSimple: complete } as unknown as Models,
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "fixture-only", supportsReasoning: false,
      supportedThinkingLevels: ["off" as const] } } };
}
it("rejects the legacy candidate array instead of silently omitting chapter assignment", async () => {
  const f = fixture(draft());
  f.complete.mockResolvedValue(f.message(JSON.stringify([{ ...topic("Unrouted discussion", "I am discussing iOS today.") }])));
  const result = await generateAssistantProfile({ binding: f.binding, messages: [user("I am discussing iOS today.")] }, new AbortController().signal);
  expect(result.candidates).toEqual([]);
  expect(result.diagnostics?.reasons).toMatchObject({ invalid_candidate: 1 });
});

it("normalizes misplaced dynamic fact scope and admits only evidenced openItems", async () => {
  const pending = "Please follow up before release.";
  const unsupported = "An old reminder from quoted history.";
  const f = fixture(draft({
    recent_activity: [{ ...topic("App Store discussion", "I am discussing the App Store.", "global") }],
  }, [
    { ...topic("Open release task", pending, "global"), kind: "open_item" },
    { ...topic("False old task", unsupported, "global"), kind: "open_item" },
  ]));
  const result = await generateAssistantProfile({ binding: f.binding,
    messages: [user(`I am discussing the App Store. ${pending}`)] }, new AbortController().signal);
  expect(result.candidates).toEqual([
    expect.objectContaining({ scope: "session", kind: "fact", profileSection: "recent_activity" }),
    expect.objectContaining({ scope: "global", kind: "open_item", evidence: pending }),
  ]);
  expect(result.diagnostics).toMatchObject({ rejectedCandidates: 1, reasons: { invalid_evidence: 1 } });
});

it("synthesizes all chapter topics before enforcing admission quotas, with count-only loss diagnostics", async () => {
  const topics = Array.from({ length: 7 }, (_, i) => topic(`Topic ${i}`, `I focus on ${i}.`));
  const f = fixture(draft({ current_focus: topics }));
  const result = await generateAssistantProfile({ binding: f.binding, messages: [user(topics.map(x => x.evidence).join("\n"))] }, new AbortController().signal);
  expect(result).toMatchObject({ status: "completed", diagnostics: { rawCandidates: 7, draftTopics: 7,
    normalizedCandidates: 4, rejectedCandidates: 3, reasons: { quota_exceeded: 3 } } });
  expect(result.candidates.map(x => x.title)).toEqual(topics.slice(-4).map(x => x.title));
  expect(result.candidates.every(x => x.profileSection === "current_focus")).toBe(true);
  const prompt = f.complete.mock.calls[0][1].systemPrompt;
  expect(prompt).not.toContain("at most 8");
  expect(prompt).toContain("chapters");
  expect(JSON.stringify(result.diagnostics)).not.toContain("Topic 0");
});

it("routes chapter facts to their proper scope while allowing global-source decisions to stay confirmable", async () => {
  const referenced = { ...topic("Companion Orb fix", "The duplicate bubble fix was verified"), evidenceSource: { memoryId: source.id, revision: 3 } };
  const misplacedDynamicFact = { ...topic("iOS focus", "I am discussing iOS today.", "global"), title: "iOS focus" };
  const globalDecision = { ...topic("Publish gate", "Require tests before release.", "global"), kind: "decision" };
  const f = fixture(draft({ recent_activity: [referenced, misplacedDynamicFact],
    current_focus: [globalDecision], work_learning: [{ ...referenced, scope: "global", title: "Expert developer" }],
    stable_preferences: [{ ...topic("Concise", oldProfile.content), scope: "global", kind: "preference",
      evidenceSource: { memoryId: oldProfile.id, revision: 2 } }] }));
  const result = await generateAssistantProfile({ binding: f.binding,
    messages: [user("What changed? I am discussing iOS today. Require tests before release.")], context: hostContext }, new AbortController().signal);
  expect(result.candidates).toEqual([
    expect.objectContaining({ title: "Publish gate", kind: "decision", scope: "global", profileSection: "current_focus" }),
    expect.objectContaining({ ...referenced, profileSection: "recent_activity" }),
    expect.objectContaining({ title: "iOS focus", scope: "session", profileSection: "recent_activity" }),
  ]);
  expect(result.diagnostics).toMatchObject({ rawCandidates: 5, sourceRecords: 1, existingProfileRecords: 1,
    rejectedCandidates: 2, reasons: { invalid_evidence_source: 2 } });
  const sent = JSON.stringify(f.complete.mock.calls[0][1]);
  expect(sent).toContain(source.content);
  expect(sent).toContain(oldProfile.content);
});

it("rejects forged and stale memory references rather than falling back to a coincidentally matching user quote", async () => {
  const quote = "The duplicate bubble fix was verified";
  const candidates = [
    { ...topic("Stale", quote), evidenceSource: { memoryId: source.id, revision: 2 } },
    { ...topic("Forged", quote), evidenceSource: { memoryId: "other-assistant", revision: 3 } },
    { ...topic("Malformed", quote), evidenceSource: { memoryId: source.id, revision: 0 } },
  ];
  const f = fixture(draft({ recent_activity: candidates }));
  const result = await generateAssistantProfile({ binding: f.binding, messages: [user(quote)], context: hostContext }, new AbortController().signal);
  expect(result.candidates).toEqual([]);
  expect(result.diagnostics?.reasons.invalid_evidence_source).toBe(3);
});

it("keeps ordinary corrections, background and separate unfinished items in their proper admission lanes", async () => {
  const f = fixture(draft({
    work_learning: [{ ...topic("Study", "I studied literature."), scope: "global" }],
    personal: [{ ...topic("Device", "I use an iPhone."), scope: "global" }],
    stable_preferences: [{ ...topic("Plain language", "Use fewer technical terms."), scope: "global", kind: "preference" }],
    current_focus: [topic("Job search", "I am looking for work in Hangzhou.")],
    recent_activity: [topic("App Store", "I asked about the App Store today.")],
  }, [{ ...topic("Unfinished", "Keep that task open."), kind: "open_item" }]));
  const result = await generateAssistantProfile({ binding: f.binding, messages: [user("I studied literature. I use an iPhone. Use fewer technical terms. I am looking for work in Hangzhou. I asked about the App Store today. Keep that task open.")] }, new AbortController().signal);
  expect(result.candidates).toHaveLength(6);
  expect(result.candidates.filter(x => x.profileSection).map(x => x.profileSection)).toEqual([
    "work_learning", "personal", "stable_preferences", "current_focus", "recent_activity",
  ]);
  expect(result.candidates.at(-1)).toMatchObject({ kind: "open_item" });
  expect(result.candidates.at(-1)?.profileSection).toBeUndefined();
});

it("can synthesize a bounded source-only snapshot without inventing a transcript", async () => {
  const f = fixture(draft({ current_focus: [{ ...topic("Project status", "QQ remains unverified."),
    evidenceSource: { memoryId: source.id, revision: 3 } }] }));
  const result = await generateAssistantProfile({ binding: f.binding, messages: [], context: hostContext }, new AbortController().signal);
  expect(f.complete).toHaveBeenCalledOnce();
  expect(result.candidates).toHaveLength(1);
});


it("keeps comparison-only topics without rewriting them or accepting assistant/tool statements as user facts", async () => {
  const f = fixture(draft({
    stable_preferences: [{ ...topic("Existing", oldProfile.content), change: "retain" }],
    personal: [{ ...topic("Unsupported", "The user owns a company."), scope: "global" }],
  }));
  const result = await generateAssistantProfile({ binding: f.binding, context: hostContext, messages: [
    user("What next?"), { role: "assistant", api: model.api, provider: model.provider, model: model.id,
      content: [{ type: "text", text: "The user owns a company." }], stopReason: "stop", timestamp: 2, usage },
  ] }, new AbortController().signal);
  expect(result.candidates).toEqual([]);
  expect(result.diagnostics).toMatchObject({ draftTopics: 2, rawCandidates: 1, rejectedCandidates: 1,
    reasons: { invalid_evidence: 1 } });
});

it("makes malformed chapter output observable without leaking provider output", async () => {
  const f = fixture({ chapters: { personal: [{ content: "private response text" }] } });
  const result = await generateAssistantProfile({ binding: f.binding, messages: [user("I use an iPhone.")] }, new AbortController().signal);
  expect(result).toMatchObject({ status: "failed", failedChunks: 1, error: "invalid_response", candidates: [] });
  expect(JSON.stringify(result)).not.toContain("private response text");
});

it("extracts a dated change from Worker memory without any chat messages", async () => {
  const daily = { ...source, scope: "daily", id: "worker-note" };
  const referenced = { ...topic("Review complete", "The duplicate bubble fix was verified"),
    evidenceSource: { memoryId: daily.id, revision: daily.revision } };
  const f = fixture(draft({ recent_activity: [referenced] }));
  const result = await generateAssistantProfile({ binding: f.binding, dailyDate: "2026-12-28",
    messages: [], context: { ...hostContext, existingProfile: [], sources: [daily, source] } }, new AbortController().signal);
  expect(result.status).toBe("completed");
  expect(result.candidates).toEqual([expect.objectContaining({ profileSection: "recent_activity", evidenceSource: referenced.evidenceSource })]);
  expect(f.complete.mock.calls[0][1].systemPrompt).toContain("2026-12-28");
});
