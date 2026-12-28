import { subagentModelKey, subagentToolsLabel, type SubagentDefinition } from "@asterdesk/shared";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { PLAN_PARENT_DELEGATION_GUIDANCE } from "./plan-delegation.js";
import { SUBAGENT_DELEGATION_POLICY, SUBAGENT_TOOL_NAME } from "./subagent.js";
import type { ExpertDelegates } from "./expert-delegates.js";

/** Describe the live Task catalog without projecting role resources into the parent request. */
export function taskToolSpec(available: SubagentDefinition[], delegates: ExpertDelegates,
  plan: boolean, hasModels: boolean): Omit<AgentTool, "execute"> {
  const names = available.map((definition) => definition.name);
  const catalog = available
    .map((definition) => {
      const role = delegates.grant(definition);
      const key = role?.resources.model?.trim() || (definition.model && subagentModelKey(definition.model));
      const defaultModel = key ? `${key}; omit model or repeat this key to keep this default.` : "inherits the session.";
      return `- ${definition.name} (${role ? "turn only, no resume; builtins" : "tools"}: ${subagentToolsLabel(definition)}): ${definition.description} Default model: ${defaultModel}`;
    })
    .join("\n");
  return {
    name: SUBAGENT_TOOL_NAME,
    label: "Task",
    description: [
      "Start one subagent in the background and return immediately; you keep working while it runs, then converge with TaskWait when you need its report.",
      ...(plan ? [PLAN_PARENT_DELEGATION_GUIDANCE] : []),
      SUBAGENT_DELEGATION_POLICY,
      ...(hasModels
        ? [
            "Only pass `model` when deliberately overriding the definition default with a listed delegation model; otherwise omit it. Repeating the definition's own Default model key, or the exact parent provider/model, is the same as omitting `model`.",
          ]
        : [
            "No delegation model overrides are configured. Omit `model` to use the definition's default, or the parent model when no default is pinned. Repeating a definition's own Default model key is the same as omitting `model`; never invent a provider/model key.",
          ]),
      "`task` is the delegate's only instruction. It cannot see this conversation, and you cannot correct it while it runs, so state the goal, the paths and facts it cannot infer, and exactly what to report back.",
      "To run delegates concurrently, emit several Task calls in one assistant message. A message that mixes Task with any other tool runs one call at a time. You may keep working or talk to the user while they run; the runtime delivers their reports when they finish. Call TaskStop only to cancel.",
      "To continue a previous subagent, pass its `resume` id (the `delegationId` returned by Task). Saying \"reuse\" in prose is not enough. Do not pass `model` when resuming; start a new delegation to change models.",
      `Available subagents:\n${catalog}`,
    ].join("\n\n"),
    parameters: Type.Object({
      agent: Type.String({
        description: `Name of the subagent to run: ${names.join(", ")}.`,
      }),
      task: Type.String({
        description:
          "The complete brief: goal, context the delegate cannot infer, and the exact report you want back.",
      }),
      description: Type.Optional(
        Type.String({
          description:
            "Short label for this delegation (3-6 words), shown to the user.",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description:
            "Override the delegate's model for this run, e.g. 'anthropic/claude-sonnet-4-20250514'. Omit to use the subagent's default. Repeating the definition's own Default model key is the same as omitting this parameter. Only choose a different override from the available delegation model catalog. Forbidden when `resume` is set.",
        }),
      ),
      resume: Type.Optional(
        Type.String({
          description:
            "delegationId of a settled subagent in this conversation to continue. Omit to start a new session.",
        }),
      ),
    }),
    // Set in `rebuildToolCatalog`, which owns every execution mode; repeated
    // here so the intent survives a tool built outside that path.
    executionMode: "parallel",
  };
}
