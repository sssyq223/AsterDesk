import type { AgentContext, AgentTool } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createExecTool } from "./tool.js";
import type { ExecBindings } from "./nested-reads.js";
import type { ExecPermissions } from "./permissions.js";

export function createSessionExecTool(options: Omit<ExecBindings, "issuingMessage"> & {
  model(): Model<Api>;
  context(): AgentContext;
  permissions?: ExecPermissions;
}): AgentTool {
  const bindings: ExecBindings = {
    ...options,
    issuingMessage: (call) => {
      const model = options.model();
      return {
        role: "assistant", content: [call], api: model.api, provider: model.provider, model: model.id,
        stopReason: "toolUse", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
    },
  };
  const tool = createExecTool(bindings);
  const permissions = options.permissions;
  if (!permissions) return tool;
  return { ...tool, execute: async (id, params, signal, onUpdate) => {
    if (!params || typeof params !== "object" || !("code" in params) || typeof params.code !== "string") throw new Error("exec requires JavaScript code.");
    const input = { code: params.code };
    if (!options.allowed()) return tool.execute(id, input, signal, onUpdate);
    const lease = await permissions.open(id, input.code, signal);
    try {
      return await createExecTool({ ...bindings, tools: () => bindings.tools().map(lease.bind) }).execute(id, input, signal, onUpdate);
    } finally { await lease.close(); }
  } };
}
