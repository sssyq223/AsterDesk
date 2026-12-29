import type { ExpertDeliveryCheck, Risk, SessionExpertBinding } from "@asterdesk/shared";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { waitForRead } from "./exec/read-wait.js";
import type { PluginSkillDef } from "./plugin-skills.js";
import type { RuntimeHost } from "./host-client.js";

type PrivateTool = {
  name: string;
  description: string;
  risk?: Risk;
  schema?: Record<string, unknown>;
  planSafeActions?: string[];
};

type ExpertResources = {
  invocationId?: string;
  privateTools?: PrivateTool[];
  skills?: PluginSkillDef[];
};

export type ExpertSubagent = Required<ExpertResources> & {
  name: string;
  description: string;
  prompt: string;
  builtinTools?: string[];
  model?: string;
  thinkingLevel?: string;
};

export type SessionExpertPrompt = ExpertResources & {
  binding: SessionExpertBinding;
  checks?: ExpertDeliveryCheck[];
  prompt: string;
  subagents?: { inheritGlobal: boolean; local: ExpertSubagent[] };
};

/** A development plugin may edit a prompt without changing its version. */
export function sameExpert(a?: SessionExpertPrompt, b?: SessionExpertPrompt): boolean {
  if (!a || !b) return a === b;
  return a.binding.pluginId === b.binding.pluginId
    && a.binding.expertId === b.binding.expertId
    && a.binding.boundVersion === b.binding.boundVersion
    && a.prompt === b.prompt
    && a.invocationId === b.invocationId
    && JSON.stringify(a.checks) === JSON.stringify(b.checks)
    && JSON.stringify(a.privateTools) === JSON.stringify(b.privateTools)
    && JSON.stringify(a.skills) === JSON.stringify(b.skills)
    && JSON.stringify(a.subagents) === JSON.stringify(b.subagents);
}

export function sessionExpertSkills(expert?: ExpertResources): PluginSkillDef[] {
  return expert?.invocationId ? expert.skills ?? [] : [];
}

/** Only the runtime adds the opaque capability. Local delegates cannot request public skills. */
export function expertSkillArgs(expert: ExpertResources | undefined, args: unknown, allowed: boolean, privateOnly = false): Record<string, unknown> {
  const id = args && typeof args === "object" && "id" in args ? args.id : undefined;
  if (!privateOnly && (typeof id !== "string" || !id.startsWith("expert:"))) return { id };
  if (!allowed || typeof id !== "string" || !id.startsWith("expert:") || !expert?.invocationId ||
      !sessionExpertSkills(expert).some(skill => skill.id === id)) {
    throw new Error("Expert skill unavailable");
  }
  return { id, expertInvocationId: expert.invocationId };
}

/** Private tools are sequential and scoped to a single Main invocation. */
export function sessionExpertTools(
  expert: ExpertResources | undefined,
  sessionId: string,
  host: RuntimeHost,
  allowed: () => boolean,
): AgentTool[] {
  const invocationId = expert?.invocationId;
  if (!invocationId?.trim() || !expert?.privateTools?.length) return [];
  const names = new Set<string>();
  return expert.privateTools.map(({ name, description, schema }): AgentTool => {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)) throw new Error("Invalid expert tool name");
    const base = `expert_${name.replaceAll("-", "_")}`;
    let wireName = base.slice(0, 64);
    for (let i = 1; names.has(wireName); i++) {
      const suffix = `_${i}`;
      wireName = base.slice(0, 64 - suffix.length) + suffix;
    }
    names.add(wireName);
    return {
      name: wireName, label: name, description,
      parameters: (schema ?? Type.Object({})) as AgentTool["parameters"],
      executionMode: "sequential",
      execute: async (toolCallId, args, signal) => {
        const check = () => {
          signal?.throwIfAborted();
          if (!allowed()) throw new Error("Session expert tool is no longer available");
        };
        check();
        // Main owns approval (default risk: medium), revocation and cancellation.
        // Neither the wire name nor model arguments can select an invocation.
        const result = await waitForRead(host.call<{ text: string }>("experts.executeTool", {
          sessionId, invocationId, name, args, toolCallId,
        }), signal);
        check();
        if (typeof result?.text !== "string") throw new Error("Invalid expert tool response");
        return { content: [{ type: "text", text: result.text }], details: {} };
      },
    };
  });
}
