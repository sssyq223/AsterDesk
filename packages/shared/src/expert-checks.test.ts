import { describe, expect, it } from "vitest";
import { parseExpertConfirmation, parseExpertDecision } from "./expert-checks.js";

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
