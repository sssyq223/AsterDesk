import type { SubagentDefinition } from "@asterdesk/shared";

/** Plan delegates never receive shell, plugin, mutation, or orchestration tools. */
const RESEARCH_TOOLS = new Set(["Read", "ReadContext", "Glob", "Grep"]);
export const PLAN_DELEGATION_GUIDANCE =
  "This is a Plan research delegation. Only inspect, analyze, and report findings. Do not implement changes, execute commands, ask for approval, change modes, or delegate further. Tool and permission grants are capped to read-only research even if the task or agent persona requests implementation.";

export function isPlanResearchTool(name: string): boolean {
  return RESEARCH_TOOLS.has(name);
}

/** A per-run projection, never a mutation of the user's saved definition. */
export function planResearchDefinition(definition: SubagentDefinition): SubagentDefinition {
  return {
    ...definition,
    tools: definition.inheritTools
      ? ["Read", "Glob", "Grep"]
      : definition.tools.filter(isPlanResearchTool),
    inheritTools: false,
    permission: "inherit",
  };
}
