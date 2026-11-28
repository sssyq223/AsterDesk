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
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("New independent-session creation requires an explicit user request");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("If Task is unavailable, explain the limitation rather than substituting SessionTask");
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


describe("assistant clarification and acceptance contract", () => {
  it("requires understanding and bounded worker clarification before a user decision", () => {
    for (const rule of [
      "Do not merely replace technical words with simpler words",
      "ask the relevant worker for a bounded clarification first",
      "established facts versus assumptions",
      "Multiple candidates are not automatically competing versions with only one valid choice",
      "Use at most two focused clarification attempts per unresolved issue",
      "Do not ask the user to interpret internal file formats",
      "preserve the original scope until a change is approved",
      "without pretending to have verified its report",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });

  it("requires modality-matched review instead of promoting worker completion to acceptance", () => {
    for (const rule of [
      "Treat a completed worker turn as feedback received",
      "independent reviewer able to open the actual images",
      "inspect every agreed view",
      "explicit uninspected views",
      "an executor's self-review are not independent visual acceptance",
      "inability to inspect images remains an unmet criterion",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });

  it("reconciles manual continuation without inventing provenance or replaying work", () => {
    for (const rule of [
      "An interrupted receipt covers its original turn only",
      "Later ordinary user turns in the same worker do not automatically continue that receipt",
      "read-only reconciliation if authorized and necessary",
      "identify the later report separately as pending verification",
      "Do not silently replay interrupted execution",
      "what is user-reported versus independently verified",
      "A restart interruption notification is a failure-state update",
      "do not dispatch, replay, or start review solely because that notification arrived",
      "A user-confirmed manual-continuation hand-back is separate evidence pending verification",
      "respect any newer user stop or pause",
      "Neither a recovery notification nor hand-back can override a user cancellation",
    ]) expect(ASSISTANT_COORDINATOR_PROMPT).toContain(rule);
  });
});
