import { describe, expect, it } from "vitest";
import {
  extractAssistantCompactionCandidates,
  extractCompactionMemoryCandidates,
  stripCompactionMemoryEnvelope,
} from "./memory-compaction.js";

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
