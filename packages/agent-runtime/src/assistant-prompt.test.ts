import { describe, expect, it } from "vitest";
import { ASSISTANT_COORDINATOR_PROMPT } from "./assistant-prompt.js";

describe("assistant memory freshness guidance", () => {
  it("uses task cards for routine progress while continuing work and surfacing required decisions", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("send only the final conclusion");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("give one brief acknowledgement before acting");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("notifyOnCompletion explicitly enabled");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Without that notification, keep following the receipt");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Keep executing and following receipts");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Interrupt only when the user needs to approve, clarify, decide");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("If the user explicitly asks for status");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("A running receipt alone does not prove tools have executed");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("Give a short acknowledgement before checking");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("briefly acknowledge the request");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("acknowledge it in one short sentence");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("rely on the linked task card instead of sending an acknowledgement");
  });

  it("uses memory as context and follows requested execution through workers", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("not as a substitute for carrying out the current request");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Delegate requested execution and follow through to its result");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("create an ordinary worker without inventing a project requirement");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Follow existing tasks rather than duplicating them");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("clearly labeled as historical");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("Do not send messages, spawn workers");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("Use spawn only for explicitly requested new work");
  });

  it("preserves stable context while qualifying only relevant volatile claims", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("stable background, preferences, and established decisions");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not assert the present state from a historical record alone");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Only when that distinction affects the answer");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not add a stale-memory disclaimer to every reply or automatically launch an investigation");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("New information from the user takes precedence over older records");
  });
});
