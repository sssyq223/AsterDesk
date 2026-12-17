import { describe, expect, it } from "vitest";
import { assistantToolAllowed, restrictAssistantTools } from "./assistant-tool-policy";

describe("assistant management tool policy", () => {
  it("allows only exact registered management names", () => {
    expect(assistantToolAllowed("AssistantStatus")).toBe(true);
    expect(assistantToolAllowed("AssistantProposeTask")).toBe(true);
    expect(assistantToolAllowed("AssistantReminder")).toBe(true);
    expect(assistantToolAllowed("AssistantReminder ")).toBe(false);
    expect(assistantToolAllowed("plugin_pi_session_orchestrator_SessionTask")).toBe(true);
    expect(assistantToolAllowed("Read")).toBe(true);
    for (const name of ["plugin_pi_session_orchestrator_SessionTask ", "plugin_pi_session_orchestrator_Exec", "plugin_evil_SessionTask"]) expect(assistantToolAllowed(name)).toBe(false);
    for (const name of ["Bash", "Read ", "read", "Glob", "Grep", "Write", "Edit", "PatchEdit", "ToolSearch", "Skill", "SessionTask", "AssistantStatus ", "assistantstatus", "AssistantDispatch", "plugin_pi_browser_Browser", "mcp_execute", ""]) {
      expect(assistantToolAllowed(name)).toBe(false);
    }
  });
  it("allows only the exact local question tool, not interaction-like execution tools", () => {
    expect(assistantToolAllowed("asktool")).toBe(true);
    for (const name of ["AskTool", "asktool ", "asktool.execute", "plugin_asktool", "extensions.ui.request"]) {
      expect(assistantToolAllowed(name)).toBe(false);
    }
    const tools = [{ name: "asktool" }, { name: "Bash" }, { name: "Write" }, { name: "plugin_asktool" }];
    expect(restrictAssistantTools(tools, true)).toEqual([tools[0]]);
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
    expect(restrictAssistantTools(tools,false)).toEqual(tools);
  });
  it("exposes send_voice only to the trusted assistant coordinator", () => {
    const tools = [{ name: "send_voice" }, { name: "Bash" }];
    expect(assistantToolAllowed("send_voice")).toBe(true);
    expect(assistantToolAllowed("send_voice ")).toBe(false);
    expect(restrictAssistantTools(tools, true)).toEqual([tools[0]]);
    expect(restrictAssistantTools(tools, false)).toEqual([tools[1]]);
  });
  it("fails closed when no approved management tools exist", () => {
    expect(restrictAssistantTools([{name:"Bash"}],true)).toEqual([]);
  });
});

it("allows only the bounded memory API, not memory administration or execution", () => {
  for (const name of ["memory_search", "memory_recall", "memory_get", "memory_save", "memory_update", "memory_list", "memory_forget", "memory_restore"]) expect(assistantToolAllowed(name)).toBe(true);
  for (const name of ["memory_execute", "memory.settings.set", "memory_manage", "memory_save ", "plugin_memory_save"]) expect(assistantToolAllowed(name)).toBe(false);
});
