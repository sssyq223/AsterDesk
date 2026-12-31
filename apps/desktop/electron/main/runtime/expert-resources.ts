import type { PluginMcpServerContrib } from "@asterdesk/plugin-sdk";
import { grantedMcpServers, type ExpertRoles } from "./expert-roles";
import type { SessionExpertBinding } from "@asterdesk/shared";
import type { McpServerClient, McpTool } from "../plugin-mcp";

export type ExpertSkill = { id: string; name: string; description?: string };
export type ExpertMcp = { rootPath: string; servers: PluginMcpServerContrib[]; netDomains: string[]; anyHost?: boolean; settingsDefaults?: Record<string, unknown> };
export type ExpertResources = { skills?: ExpertSkill[]; mcp?: ExpertMcp; roles?: ExpertRoles };
export type ExpertMcpClient = Pick<McpServerClient, "connect" | "callTool" | "close">;
export type ExpertResourceOptions = {
  protectedPaths?: () => readonly string[];
  openMcp: (binding: SessionExpertBinding, config: ExpertMcp, server: PluginMcpServerContrib) => Promise<ExpertMcpClient>;
};
export type ResourceLease = {
  clients: ExpertMcpClient[];
  mcpTools: Map<string, { client: ExpertMcpClient; tool: string; serverId: string; approvalName: string }>;
};

function closeClient(client: ExpertMcpClient) {
  try { client.close(); }
  catch { console.warn("Private MCP transport cleanup failed"); }
}

export function closeResources(lease: ResourceLease) {
  const clients = lease.clients.splice(0);
  lease.mcpTools.clear();
  for (const client of clients) closeClient(client);
}

/** No registry mutation: the catalog and transports belong only to this invocation. */
export async function startResources(
  binding: SessionExpertBinding, resources: ExpertResources | undefined, lease: ResourceLease,
  options: ExpertResourceOptions | undefined, authorize: () => Promise<void>,
) {
  const declared: { name: string; description: string; schema?: Record<string, unknown> }[] = [];
  const config = resources?.mcp;
  if (!config || !resources) return declared;
  const allowed = grantedMcpServers(resources);
  for (const [i, server] of config.servers.entries()) {
    if (allowed && !allowed.has(server.id)) continue;
    if (!options) throw new Error("Expert MCP service unavailable");
    await authorize();
    const client = await options.openMcp(binding, config, server).catch(() => { throw new Error("Private MCP configuration unavailable"); });
    try { await authorize(); } catch (error) { closeClient(client); throw error; }
    lease.clients.push(client);
    const tools: McpTool[] = await client.connect().catch(() => { throw new Error("Private MCP connection failed"); });
    await authorize();
    if (!Array.isArray(tools) || tools.length + declared.length > 128) throw new Error("Invalid private MCP catalog size");
    const seen = new Set<string>();
    for (const [j, tool] of tools.entries()) {
      if (!tool || typeof tool.name !== "string" || seen.has(tool.name) ||
          (tool.description != null && (typeof tool.description !== "string" || tool.description.length > 4096)) ||
          Buffer.byteLength(JSON.stringify(tool)) > 65_536) throw new Error("Invalid private MCP catalog entry");
      seen.add(tool.name);
      if (!tool.name || tool.name.length > 1024 || /[\x00-\x1f\x7f]/.test(tool.name)) throw new Error("Invalid private MCP tool");
      if (tool.inputSchema != null && (typeof tool.inputSchema !== "object" || Array.isArray(tool.inputSchema))) throw new Error("Invalid private MCP schema");
      const name = "mcp_" + i + "_" + j;
      lease.mcpTools.set(name, { client, tool: tool.name, serverId: server.id, approvalName: "mcp:" + server.id + ":" + tool.name });
      declared.push({ name, description: tool.description ?? server.label ?? server.id,
        schema: tool.inputSchema as Record<string, unknown> | undefined });
    }
  }
  return declared;
}

/** The same session-bound bridge is used by Desktop and transport integration tests. */
export function wireExpertToolBridge(
  sidecar: Pick<import("@asterdesk/host-runtime").SessionSidecarPool, "setLocalTool" | "setExpertToolHandler">,
  getHost: () => Pick<import("../host-process").HostProcess, "call">,
  turns: ReadonlyMap<string, string>, supervisor: import("./expert-supervisor").ExpertSupervisor,
  ordinarySkill: import("@asterdesk/host-runtime").LocalToolHandler,
) {
  sidecar.setLocalTool("Skill", async params => {
    const args = params.args as Record<string, unknown>;
    if (typeof args?.id !== "string" || !args.id.trim().startsWith("expert:")) return ordinarySkill(params);
    const skill = await supervisor.readSkill(getHost(), params.sessionId, turns.get(params.sessionId), args);
    return { ok: true, content: "# Skill: " + skill.name + " (" + skill.id + ")\n\n" + skill.body };
  });
  sidecar.setExpertToolHandler((params, method) => {
    if (typeof params.sessionId !== "string") throw new Error("Expert runtime unavailable");
    if (method === "experts.beforeTurnFinish" || method === "experts.confirmations.request") {
      return supervisor.checkDelivery(getHost(), turns.get(params.sessionId), method, params);
    }
    return supervisor.execute(getHost(), turns.get(params.sessionId), params);
  });
}
