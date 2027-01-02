import type { PluginRunControl, PluginRunInput } from "@asterdesk/plugin-sdk";

const invalid = (message: string): never => { throw Object.assign(new Error(message), { code: "INVALID_ARGUMENT" }); };
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("Expected an object");
  return value as Record<string, unknown>;
};
function keys(value: Record<string, unknown>, allowed: string[]) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`Unsupported agent.run field: ${key}`);
}
function integer(value: unknown, min: number, max: number, name: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(`Invalid ${name}`);
}
export function parseRunMessages(value: unknown, userOnly = false): PluginRunInput["messages"] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 512) return invalid("Expected 1 to 512 messages");
  let total = 0;
  return value.map(raw => {
    const item = record(raw);
    keys(item, ["role", "content"]);
    if (item.role !== "user" && (userOnly || item.role !== "assistant")) invalid("Invalid message role");
    if (typeof item.content !== "string" || !item.content.trim()) return invalid("Empty message");
    total += item.content.length;
    if (total > 200_000) invalid("Messages exceed 200k characters");
    return { role: item.role as "user" | "assistant", content: item.content };
  });
}
export function parsePluginRun(value: unknown): PluginRunInput | PluginRunControl {
  const input = record(value);
  if (input.action !== undefined && input.action !== "start") {
    keys(input, input.action === "send" ? ["action", "runId", "messages"] : ["action", "runId"]);
    if (!["stop", "pause", "resume", "send", "status"].includes(String(input.action))) invalid("Invalid action");
    if (typeof input.runId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.runId)) invalid("Invalid runId");
    const messages = input.action === "send" ? parseRunMessages(input.messages, true) : undefined;
    return { ...input, ...(messages ? { messages } : {}) } as PluginRunControl;
  }
  keys(input, ["action", "agentId", "mode", "permissionMode", "modelKey", "thinkingLevel", "messages", "system", "tools", "maxTurns", "maxTokens", "timeoutMs", "background", "scope"]);
  if (typeof input.modelKey !== "string" || input.modelKey.length > 512 || !/^[^\s/]+\/\S+$/.test(input.modelKey)) invalid("modelKey must be providerId/modelId");
  if (input.agentId !== undefined && (typeof input.agentId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(input.agentId))) invalid("Invalid agentId");
  if (input.mode !== undefined && input.mode !== "agent") invalid("Only agent mode is supported");
  if (input.permissionMode !== undefined && input.permissionMode !== "readOnly" && input.permissionMode !== "acceptEdits") invalid("Invalid permissionMode");
  if (input.thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(input.thinkingLevel))) invalid("Invalid thinkingLevel");
  if (input.system !== undefined && (typeof input.system !== "string" || input.system.length > 32_768)) invalid("system exceeds 32 KiB");
  if (input.background !== undefined && typeof input.background !== "boolean") invalid("Invalid background");
  if (input.maxTurns !== undefined) integer(input.maxTurns, 1, 32, "maxTurns");
  if (input.maxTokens !== undefined) integer(input.maxTokens, 1, Number.MAX_SAFE_INTEGER, "maxTokens");
  if (input.timeoutMs !== undefined) integer(input.timeoutMs, 1, 300_000, "timeoutMs");
  if (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length > 5 || new Set(input.tools).size !== input.tools.length || input.tools.some(tool => !["Read", "Glob", "Grep", "Write", "Edit"].includes(tool)))) invalid("Only explicit native file tools are supported");
  if (input.scope !== undefined) {
    const scope = record(input.scope);
    keys(scope, ["readOnly", "paths"]);
    if (scope.readOnly !== undefined && typeof scope.readOnly !== "boolean") invalid("Invalid readOnly");
    if (scope.paths !== undefined && (!Array.isArray(scope.paths) || scope.paths.length !== 1 || typeof scope.paths[0] !== "string" || !scope.paths[0].trim() || scope.paths[0].length > 4096 || scope.paths[0].includes("\0"))) invalid("paths must contain one project directory");
  }
  return { ...input, messages: parseRunMessages(input.messages), permissionMode: input.permissionMode ?? "readOnly", maxTurns: input.maxTurns ?? 8, timeoutMs: input.timeoutMs ?? 120_000, tools: input.tools ?? [] } as PluginRunInput;
}
