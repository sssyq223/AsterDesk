import { describe, expect, it } from "vitest";
import { ACTIVE_MEMORY_PROMPT } from "./active-memory.js";
import { memoryLifecyclePrompt } from "./memory-lifecycle.js";

describe("structured memory lifecycle and active prompts", () => {
  it("enforces concise structured cards and bans chronological handoff essays", () => {
    const worker = memoryLifecyclePrompt(false);
    const assistant = memoryLifecyclePrompt(true);
    for (const prompt of [worker, assistant]) {
      expect(prompt).toContain("target 100–300 characters");
      expect(prompt).toContain("NEVER write chronological handoff essays");
      expect(prompt).toContain("topicKey");
      expect(prompt).toContain('status="reference"');
      expect(prompt).toContain('status="done" or "abandoned"');
    }
    expect(worker).toContain("projectTag");
    expect(assistant).toContain("You have no project-write authority");
  });

  it("documents hot/cold layering and nonproject projectTag in active memory prompt", () => {
    expect(ACTIVE_MEMORY_PROMPT).toContain("hotCount/hotLimit");
    expect(ACTIVE_MEMORY_PROMPT).toContain("includeArchived=true");
    expect(ACTIVE_MEMORY_PROMPT).toContain('status="reference"');
    expect(ACTIVE_MEMORY_PROMPT).toContain("projectTag");
  });
});
