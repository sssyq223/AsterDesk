import { describe, expect, it } from "vitest";
import { ASSISTANT_COORDINATOR_PROMPT } from "./assistant-prompt.js";

describe("assistant memory freshness guidance", () => {
  it("keeps progress lookup passive unless material evidence or requested coordination requires contact", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("stop once they support the requested conclusion");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Looking up or reusing an existing conversation does not mean waking it up");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Do not send messages, spawn workers, or wait for fresh replies merely to corroborate an adequate handoff");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not poll several sessions for redundant confirmation");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("explicitly requested coordination or fresh verification");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("a material unresolved gap prevents a useful answer");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("choose the most relevant session first, not a broadcast");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Summarize any missing reply or timeout that affects the conclusion");
  });

  it("preserves stable context while qualifying only relevant volatile claims", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("stable background, preferences, and established decisions");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not assert the present state from a historical record alone");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Only when that distinction affects the answer");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not add a stale-memory disclaimer to every reply or automatically launch an investigation");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("New information from the user takes precedence over older records");
  });
});
