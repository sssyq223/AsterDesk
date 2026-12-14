import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ASSISTANT_COORDINATOR_PROMPT, DELEGATION_ROUTING_PROMPT } from "./assistant-prompt.js";
import { subagentToolsPrompt } from "./subagent.js";

const manifest = JSON.parse(readFileSync(new URL("../../../apps/desktop/resources/plugins/pi.session-orchestrator/manifest.json", import.meta.url), "utf8"));
const description: string = manifest.contributes.agentTools.find((tool: { name: string }) => tool.name === "SessionTask").description;

describe("Task and independent-session routing", () => {
  it("defaults ordinary delegation and follow-up to Task", () => {
    expect(DELEGATION_ROUTING_PROMPT).toContain("Use Task subagents by default for ordinary delegation");
    expect(DELEGATION_ROUTING_PROMPT).toContain("Use Task resume to continue an existing subagent");
    expect(subagentToolsPrompt()).toContain(DELEGATION_ROUTING_PROMPT);
  });

  it("requires explicit independent-session intent without removing existing-session management", () => {
    for (const text of [DELEGATION_ROUTING_PROMPT, description]) {
      expect(text).toContain("explicitly asks to open a separate session or conversation");
      expect(text).toContain("existing independent session");
      expect(text).toContain("already-authorized session work");
      expect(text).toContain("instead of silently substituting SessionTask");
    }
    expect(description).not.toContain("Use when the user asks to run work in parallel");
    expect(description).not.toContain("No special keyword is required");
  });

  it("keeps Task-over-SessionTask for ordinary sessions without blocking assistant coordination", () => {
    expect(ASSISTANT_COORDINATOR_PROMPT).toContain("plugin_pi_session_orchestrator_SessionTask");
    expect(ASSISTANT_COORDINATOR_PROMPT).not.toContain("If Task is unavailable, explain the limitation");
    expect(DELEGATION_ROUTING_PROMPT).toContain("Routing does not override Plan/Goal restrictions or disabled subagents");
  });
});
