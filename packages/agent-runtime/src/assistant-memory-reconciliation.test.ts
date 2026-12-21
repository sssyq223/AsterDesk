import { describe, expect, it } from "vitest";
import { reconcileAssistantCandidates } from "./assistant-memory-reconciliation.js";

describe("safe reconciliation diagnostics", () => {
  it("retains only fixed aggregate Host rejection codes, never arbitrary keys", async () => {
    const outcome = await reconcileAssistantCandidates(async () => ({ ok:true, saved:0, candidates:0, duplicates:0, rejected:2,
      rejectionReasons: { invalid_evidence_source:2, invalid_metadata:-1, invalid_event_date:0.5, "private raw output":1 } }));
    expect(outcome).toEqual({ status:"rejected", counts:{saved:0,candidates:0,duplicates:0,rejected:2},
      rejectionReasons:{invalid_evidence_source:2} });
    expect(JSON.stringify(outcome)).not.toContain("private raw output");
  });
  it.each([undefined, { ok: false }, { ok: true },
    { ok: true, saved: -1, candidates: 0, rejected: 0 },
    { ok: true, saved: 0, candidates: 0.5, rejected: 0 },
    { ok: true, saved: 0, candidates: 0, rejected: 0, duplicates: "1" },
  ])("does not report malformed responses as saved: %j", async (response) => {
    expect(await reconcileAssistantCandidates(async () => response)).toEqual({ status: "failed", error: "invalid_response" });
  });
  it("accepts older Host aggregates without a duplicate count", async () => {
    expect(await reconcileAssistantCandidates(async () => ({ ok: true, saved: 1, candidates: 0, rejected: 0 })))
      .toEqual({ status: "saved", counts: { saved: 1, candidates: 0, rejected: 0, duplicates: 0 } });
  });
});
