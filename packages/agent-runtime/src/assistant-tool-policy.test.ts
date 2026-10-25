import { describe, expect, it } from "vitest";
import { assistantToolAllowed, restrictAssistantTools } from "./assistant-tool-policy";

describe("assistant management tool policy", () => {
  it("allows only exact registered management names", () => {
    expect(assistantToolAllowed("AssistantStatus")).toBe(true);
    expect(assistantToolAllowed("AssistantProposeTask")).toBe(true);
    for (const name of ["Bash", "Read", "Write", "Edit", "PatchEdit", "ToolSearch", "Skill", "SessionTask", "AssistantStatus ", "assistantstatus", "AssistantDispatch", "plugin_pi_browser_Browser", "mcp_execute", ""]) {
      expect(assistantToolAllowed(name)).toBe(false);
    }
  });
  it("filters tools without mutating the original collection", () => {
    const tools = [{ name: "Bash" }, { name: "AssistantStatus" }, { name: "ToolSearch" }];
    expect(restrictAssistantTools(tools, true)).toEqual([tools[1]]);
    expect(tools).toHaveLength(3);
  });
  it("does not widen access when new tools appear", () => {
    expect(restrictAssistantTools([{name:"AssistantStatus"},{name:"new_execution_tool"}],true)).toEqual([{name:"AssistantStatus"}]);
  });
  it("preserves ordinary sessions unchanged", () => {
    const tools = [{name:"Bash"},{name:"ToolSearch"}];
    expect(restrictAssistantTools(tools,false)).toBe(tools);
  });
  it("fails closed when no approved management tools exist", () => {
    expect(restrictAssistantTools([{name:"Bash"}],true)).toEqual([]);
  });
});
