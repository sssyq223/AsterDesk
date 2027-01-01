import { isMetadataNetHost, isNetUrlAllowed, resolveMcpRefs, validateMcpServer } from "@asterdesk/plugin-sdk";
import { McpServerClient, type McpServerClientOptions } from "../plugin-mcp";
import type { ExpertMcp } from "./expert-resources";
import type { SessionExpertBinding } from "@asterdesk/shared";
import type { PluginMcpServerContrib } from "@asterdesk/plugin-sdk";

/** Validation is shared with public MCP; ownership and audit output are not. */
export function expertMcpClient(binding: SessionExpertBinding, config: ExpertMcp, raw: PluginMcpServerContrib,
  settings: Record<string, unknown>, services: Pick<McpServerClientOptions, "audit" | "fetchImpl" | "spawnImpl"> = {}) {
  const parsed = validateMcpServer(raw);
  if (!parsed.ok) throw new Error("Invalid private MCP configuration");
  const server = parsed.server;
  const assertUrlAllowed = (url: string) => {
    const target = new URL(url);
    if (!isNetUrlAllowed(url, config.netDomains) && !(config.anyHost && ["http:", "https:"].includes(target.protocol) && !isMetadataNetHost(target.hostname))) {
      throw new Error("Private MCP egress denied");
    }
  };
  if (server.transport === "http") assertUrlAllowed(String(server.url ?? ""));
  const refs = resolveMcpRefs(server.transport === "stdio" ? server.env : server.headers, settings,
    server.transport === "stdio" ? "env" : "headers");
  if (!refs.ok) throw new Error("Private MCP settings unavailable");
  // Server errors may echo credentials. Audit identifiers, timing and safe codes only.
  const audit: McpServerClientOptions["audit"] = entry => {
    const { api, ok, serverId, transport, toolCount, durationMs, ts } = entry;
    services.audit?.({ pluginId: binding.pluginId, api, ok, serverId, transport, toolCount, durationMs, ts,
      ...(ok ? {} : { errorCode: "EXPERT_MCP_FAILED" }) });
  };
  const client = new McpServerClient({ ...services, pluginId: binding.pluginId, rootPath: config.rootPath,
    server, values: refs.values, commandPolicy: "confined", auditScope: "expert.mcp", audit, assertUrlAllowed });
  let closed = false;
  return {
    connect: () => {
      if (closed) throw new Error("Private MCP lease closed");
      return client.connect();
    },
    callTool: (name: string, args: unknown) => {
      // Never silently reconnect with a different catalog under an old approval.
      if (closed || !client.isConnected()) throw new Error("Private MCP lease disconnected");
      return client.callTool(name, args);
    },
    close: () => { if (!closed) { closed = true; client.close(); } },
  };
}
