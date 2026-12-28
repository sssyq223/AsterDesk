import { randomUUID } from "node:crypto";
import type { ExpertResources, ResourceLease } from "./expert-resources";
import type { ExpertAdmission } from "./expert-supervisor";

type Tool = NonNullable<ExpertAdmission["execution"]>["privateTools"][number];
export type ExpertGrant = { tools: string[]; mcp: string[]; skills: string[] };
type LocalRole = {
  name: string;
  description: string;
  prompt: string;
  builtinTools?: string[];
  model?: string;
  thinkingLevel?: string;
  grant: ExpertGrant;
};
export type ExpertRoles = { main: ExpertGrant; inheritGlobal: boolean; local: LocalRole[] };
type Invocation = { invocationId: string; role: string; grant: ExpertGrant };

/** Missing roles preserves the legacy primary grant; an empty grant grants nothing. */
export function grantedMcpServers(resources: ExpertResources): ReadonlySet<string> | undefined {
  const roles = resources.roles;
  return roles ? new Set([roles.main, ...roles.local.map(local => local.grant)].flatMap(grant => grant.mcp)) : undefined;
}

/** Capabilities belong to one supervisor lease, never to model-provided role names. */
export class ExpertRoleLease {
  private readonly invocations = new Map<string, Invocation>();
  private readonly main: Invocation;
  private readonly local: { declaration: LocalRole; invocation: Invocation }[];

  private readonly resources: ExpertResources | undefined;
  private readonly tools: Tool[];

  constructor(resources: ExpertResources | undefined, tools: Tool[]) {
    this.resources = resources;
    this.tools = tools;
    const roles = resources?.roles;
    this.main = this.issue("main", roles?.main ?? {
      tools: tools.map(tool => tool.name),
      mcp: resources?.mcp?.servers.map(server => server.id) ?? [],
      skills: resources?.skills?.map(skill => skill.id) ?? [],
    });
    this.local = (roles?.local ?? []).map(declaration => ({ declaration, invocation: this.issue(declaration.name, declaration.grant) }));
  }

  private issue(role: string, grant: ExpertGrant): Invocation {
    const invocation = { invocationId: randomUUID(), role,
      grant: { tools: [...grant.tools], mcp: [...grant.mcp], skills: [...grant.skills] } };
    this.invocations.set(invocation.invocationId, invocation);
    return invocation;
  }

  get(token: unknown): Invocation | undefined {
    return typeof token === "string" ? this.invocations.get(token) : undefined;
  }

  allowsTool(invocation: Invocation, name: unknown, lease: ResourceLease): boolean {
    if (typeof name !== "string") return false;
    const mcp = lease.mcpTools.get(name);
    return mcp ? invocation.grant.mcp.includes(mcp.serverId)
      : invocation.grant.tools.includes(name) && this.tools.some(tool => tool.name === name);
  }

  allowsSkill(invocation: Invocation, id: unknown): boolean {
    return typeof id === "string" && invocation.grant.skills.includes(id) &&
      !!this.resources?.skills?.some(skill => skill.id === id);
  }

  project(mcpTools: Tool[], lease: ResourceLease) {
    const catalog = [...this.tools, ...mcpTools];
    const project = (invocation: Invocation) => ({
      invocationId: invocation.invocationId,
      privateTools: catalog.filter(tool => this.allowsTool(invocation, tool.name, lease)),
      skills: (this.resources?.skills ?? []).filter(skill => this.allowsSkill(invocation, skill.id)),
    });
    const main = project(this.main);
    const roles = this.resources?.roles;
    return {
      invocationId: main.invocationId, privateTools: main.privateTools,
      ...(this.resources ? { skills: main.skills } : {}),
      ...(roles ? { subagents: { inheritGlobal: roles.inheritGlobal, local: this.local.map(({ declaration, invocation }) => ({
        name: declaration.name, description: declaration.description, prompt: declaration.prompt,
        ...(declaration.builtinTools !== undefined ? { builtinTools: declaration.builtinTools } : {}),
        ...(declaration.model !== undefined ? { model: declaration.model } : {}),
        ...(declaration.thinkingLevel !== undefined ? { thinkingLevel: declaration.thinkingLevel } : {}),
        ...project(invocation),
      })) } } : {}),
    };
  }
}
