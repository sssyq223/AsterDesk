import { describe, expect, it } from "vitest";
import {
  extractAssistantCompactionCandidates,
  extractCompactionMemoryCandidates,
  stripCompactionMemoryEnvelope,
} from "./memory-compaction.js";

describe("assistant profile compaction protocol", () => {
  it("extracts user-stated facts without an explicit remember request and preserves profile sections", () => {
    const candidates = [
      { kind: "fact", profileSection: "work_learning", evidence: "I studied literature." },
      { kind: "fact", profileSection: "personal", evidence: "I enjoy gardening." },
      { kind: "preference", profileSection: "stable_preferences", evidence: "Short answers work best for me." },
      { kind: "decision", profileSection: "current_focus", evidence: "This month I am focusing on my portfolio." },
      { kind: "fact", profileSection: "recent_activity", evidence: "The portfolio draft is ready." },
    ].map((item) => ({ ...item, scope: "global", title: item.profileSection, content: item.evidence }));
    expect(extractAssistantCompactionCandidates(`<durable_memory>${JSON.stringify(candidates)}</durable_memory>`))
      .toEqual(candidates.map((item) => expect.objectContaining({ ...item, datePrecision: "unknown" })));
  });

  it("drops ungrounded date labels instead of fabricating a dated user fact", () => {
    const candidate = { kind: "preference", scope: "global", title: "Reply style", content: "Short answers", evidence: "Short answers work best for me.", eventDateText: "2026-12-20", datePrecision: "day" };
    expect(extractAssistantCompactionCandidates(`<durable_memory>${JSON.stringify([candidate])}</durable_memory>`))
      .toEqual([expect.objectContaining({ datePrecision: "unknown" })]);
    expect(extractAssistantCompactionCandidates(`<durable_memory>${JSON.stringify([candidate])}</durable_memory>`)[0])
      .not.toHaveProperty("eventDateText");
  });

  it("rejects unknown, non-global, or kind-incompatible profile sections", () => {
    const base = { kind: "preference", scope: "global", title: "Background", content: "Studied literature", evidence: "I studied literature." };
    const candidates = [
      { ...base, profileSection: "work_learning" },
      { ...base, profileSection: "other" },
      { ...base, profileSection: "stable_preferences", scope: "daily" },
      { ...base, profileSection: "current_focus", kind: "open_item" },
    ];
    expect(extractAssistantCompactionCandidates(`<durable_memory>${JSON.stringify(candidates)}</durable_memory>`)).toEqual([]);
  });
});
describe("memory compaction parsing", () => {
  it("keeps assistant reconciliation candidates separate from the rolling summary", () => {
    const input = [
      "User prefers compact replies.",
      '<durable_memory>[{"scope":"session","kind":"preference","title":"Reply style","content":"Use compact replies","evidence":"User prefers compact replies.","datePrecision":"day","eventDateText":"2026-12-19"}]</durable_memory>',
    ].join("\n");

    expect(extractAssistantCompactionCandidates(input)).toEqual([
      expect.objectContaining({ kind: "preference", scope: "session", evidence: "User prefers compact replies." }),
    ]);
    expect(stripCompactionMemoryEnvelope(input)).toBe("User prefers compact replies.");
    expect(extractCompactionMemoryCandidates(input)).toEqual([]);
  });

  it("rejects untrusted scope, missing evidence and sensitive content", () => {
    const input = '<durable_memory>[' + JSON.stringify([
      { scope: "user", kind: "decision", title: "Bad", content: "No", evidence: "No" },
      { scope: "global", kind: "decision", title: "Missing evidence", content: "No" },
      { scope: "global", kind: "decision", title: "Secret", content: "api_key=abc", evidence: "Secret" },
    ]) + "</durable_memory>";
    expect(extractAssistantCompactionCandidates(input)).toEqual([]);
  });
});
