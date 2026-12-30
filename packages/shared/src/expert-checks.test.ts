import { describe, expect, it } from "vitest";
import { expertCheckDigestInput, parseExpertConfirmation, parseExpertDecision } from "./expert-checks.js";

const action = { id: "send", variant: "primary", label: "Send", allowNote: true };
const confirmation = { title: "Send?", summary: "Review", actions: [action] };

describe("expert delivery boundary", () => {
  it("round trips valid decisions without retaining plugin objects", () => {
    for (const value of [
      { action: "accept", summary: "done" }, { action: "revise", message: "try again" },
      { action: "blocked", reason: "missing" }, { action: "requestConfirmation", confirmation },
    ]) {
      const decision = parseExpertDecision(value);
      expect(decision).toEqual(value);
      expect(decision).not.toBe(value);
    }
  });
  it("rejects malformed, ambiguous or oversized responses", () => {
    for (const value of [null, [], { action: "success" }, { action: "accept", role: "main" },
      { action: "revise", message: " " }, { action: "blocked", reason: "x".repeat(8193) },
      { action: "requestConfirmation", confirmation: { ...confirmation, actions: [] } },
      { action: "requestConfirmation", confirmation: { ...confirmation, actions: [action, action] } },
      { action: "requestConfirmation", confirmation: { ...confirmation, actions: [{ ...action, allowNote: "yes" }] } },
    ]) expect(() => parseExpertDecision(value)).toThrow(/EXPERT_CHECK_FAILED/);
    for (const path of ["/private", "../test", "C:/tmp", "https://host", "a/../b", "x:stream", "a\\..\\b"]) {
      expect(() => parseExpertConfirmation({ ...confirmation, previewFilePath: path })).toThrow();
    }
  });
});

describe("expert commit candidate identity", () => {
  const plan = { assistantText: "", planTitle: "Plan", planMarkdown: "# Plan", planQuestion: "Approve?" };
  it("preserves delivery identity and separates every commit surface", () => {
    expect(expertCheckDigestInput("delivery", { assistantText: "done" })).toBe("delivery\0done\0\0\0\0");
    expect(new Set(["delivery", "planDraft", "goalStage"].map(surface =>
      expertCheckDigestInput(surface as "delivery" | "planDraft" | "goalStage", plan))).size).toBe(3);
  });
  it("binds all plan fields and resists delimiter collisions", () => {
    const original = expertCheckDigestInput("planDraft", plan);
    for (const key of Object.keys(plan) as (keyof typeof plan)[]) {
      expect(expertCheckDigestInput("planDraft", { ...plan, [key]: `${plan[key]}!` })).not.toBe(original);
    }
    expect(expertCheckDigestInput("planDraft", { ...plan, planTitle: "a\0b", planMarkdown: "c" }))
      .not.toBe(expertCheckDigestInput("planDraft", { ...plan, planTitle: "a", planMarkdown: "b\0c" }));
  });
  it("canonicalizes criterion order but binds each goal criterion and summary", () => {
    const stage = { assistantText: "", stageSummary: "Done", stageArtifacts: { B: "two", A: "one" } };
    const original = expertCheckDigestInput("goalStage", stage);
    expect(expertCheckDigestInput("goalStage", { ...stage, stageArtifacts: { A: "one", B: "two" } })).toBe(original);
    expect(expertCheckDigestInput("goalStage", { ...stage, stageArtifacts: { A: "one", B: "changed" } })).not.toBe(original);
    expect(expertCheckDigestInput("goalStage", { ...stage, stageSummary: "Changed" })).not.toBe(original);
    expect(expertCheckDigestInput("goalStage", { assistantText: "", stageSummary: "Done" })).not.toBe(original);
  });
});
