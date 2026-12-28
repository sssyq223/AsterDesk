import {
  DEFAULT_SUBAGENT_TOOLS, isSubagentAssignableTool, normalizeSubagentName,
  SUBAGENT_THINKING_LEVELS, type SubagentDefinition,
} from "@asterdesk/shared";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RuntimeHost } from "./host-client.js";
import { sessionExpertTools, type ExpertSubagent, type SessionExpertPrompt } from "./session-expert.js";
import { SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";

export type ExpertGrant = {
  resources: ExpertSubagent;
  tools: AgentTool[];
  allowed(): boolean;
};

type Child = { stopRequested: boolean; abort(): void; completion: Promise<void> };

/** Grants are keyed by the projected definition object, never by a name from a model or history. */
export class ExpertDelegates {
  readonly globals: SubagentDefinition[];
  private readonly grants = new Map<SubagentDefinition, ExpertGrant>();
  private readonly children = new Set<Child>();

  constructor(expert: SessionExpertPrompt | undefined, globals: SubagentDefinition[], enabled: boolean,
    sessionId: string, host: RuntimeHost, private readonly live: () => boolean) {
    const policy = expert?.subagents;
    this.globals = policy && !policy.inheritGlobal ? [] : globals;
    if (!policy || !enabled || !expert.invocationId?.trim()) return;
    const names = new Set(this.globals.map(definition => normalizeSubagentName(definition.name)));
    const ids = new Set([expert.invocationId]);
    for (const resources of policy.local) {
      const { name, description, prompt, builtinTools, invocationId } = resources;
      const key = normalizeSubagentName(name);
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) || key === "main" || names.has(key)) {
        throw new Error(`Invalid or conflicting expert subagent name: ${name}`);
      }
      if (!invocationId?.trim() || ids.has(invocationId)) throw new Error("Invalid expert subagent invocation");
      ids.add(invocationId);
      names.add(key);
      // Never spread an external declaration into an ordinary definition (inherit, permission, pins).
      const definition: SubagentDefinition = {
        name, description, prompt, source: "user",
        tools: [...new Set((builtinTools ?? DEFAULT_SUBAGENT_TOOLS).filter(isSubagentAssignableTool))],
        thinkingLevel: SUBAGENT_THINKING_LEVELS.find(level => level === resources.thinkingLevel),
      };
      const allowed = () => this.grants.has(definition) && this.live();
      const tools = sessionExpertTools(resources, sessionId, host, allowed);
      this.grants.set(definition, { resources, tools, allowed });
    }
  }

  available(): SubagentDefinition[] {
    return this.grants.size ? [...this.grants.keys(), ...this.globals] : this.globals;
  }

  find(requested: string) {
    return [...this.grants.keys()].find(candidate => candidate.name === requested.trim()) ??
      this.globals.find(candidate => candidate.name === normalizeSubagentName(requested));
  }

  grant(definition: SubagentDefinition) { return this.grants.get(definition); }

  extraNames(definition: SubagentDefinition): string[] {
    const grant = this.grant(definition);
    if (!grant) return [];
    const names = grant.tools.map(tool => tool.name);
    if (grant.resources.skills.length) names.push(SKILL_TOOL_NAME);
    return names;
  }

  track(child: Child) {
    this.children.add(child);
    void child.completion.then(() => this.children.delete(child));
  }

  /** Unlike normal background tasks these actors cannot outlive Main's lease. */
  close() {
    this.grants.clear();
    for (const child of this.children) {
      child.stopRequested = true;
      child.abort();
    }
  }

  get settlement() {
    return this.children.size ? Promise.all([...this.children].map(child => child.completion)) : undefined;
  }
}
