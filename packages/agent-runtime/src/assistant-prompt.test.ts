import { describe, expect, it } from "vitest";
import { ASSISTANT_COORDINATOR_PROMPT } from "./assistant-prompt.js";

describe("assistant memory freshness guidance", () => {
  it("preserves stable context while qualifying only relevant volatile claims", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("stable background, preferences, and established decisions");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not assert the present state from a historical record alone");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("Only when that distinction affects the answer");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("do not add a stale-memory disclaimer to every reply or automatically launch an investigation");
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("New information from the user takes precedence over older records");
  });
});
