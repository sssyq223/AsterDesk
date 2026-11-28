import type { SubagentDefinition } from "@asterdesk/shared";

/** Plan delegates never receive shell, plugin, mutation, or orchestration tools. */
const RESEARCH_TOOLS = new Set(["Read", "ReadContext", "Glob", "Grep"]);
export const PLAN_PARENT_DELEGATION_GUIDANCE =
  "You may use Task to start or resume read-only research subagents in Plan mode, suspend with TaskWait when their results are needed, and synthesize their findings without leaving Plan. TaskWait wakes on one completion by default (explicit mode all waits for every target), not on a timer. Do not poll or repeatedly narrate waiting. Use TaskList only when the user explicitly asks for progress, as a current snapshot, and TaskStop only to cancel. Delegate investigation, analysis, and review, not implementation. Each child is limited to built-in reading/search tools and inherited session permissions; children cannot modify files, execute commands, use plugins, request approval, change modes, or spawn their own subagents. These child-only restrictions do not remove your Task lifecycle tools or change the parent Plan tool policy.";

export const PLAN_RESEARCH_SUBAGENT_GUIDANCE =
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
