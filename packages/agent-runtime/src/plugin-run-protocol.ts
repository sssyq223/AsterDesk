import type { ModelAuth, Tool } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@asterdesk/shared";
import type { PluginRunInput, PluginRunEvent, PluginRunResult } from "@asterdesk/plugin-sdk";
import type { RuntimeProviderConfig } from "./provider-binding.js";

// The child accepts only the serializable SDK surface; callbacks stay in Main.
export type RunInput = Omit<PluginRunInput, "onEvent">;
export type RunEvent = PluginRunEvent;
export type RunResult = PluginRunResult;
export type RunMessage = { id: string; role: "user"; content: string };
// Matches the native tools.execute result, without a general host RPC surface.
export type RunToolResult = { ok: boolean; content: unknown; isError?: boolean; errorCode?: string; denied?: boolean };
export type RunStart = {
  type: "start";
  input: RunInput;
  runId: string;
  provider: Omit<RuntimeProviderConfig, "resolveAuth">;
  thinkingLevel: ThinkingLevel;
  tools: Tool[];
};
export type RunInbound = RunStart
  | { type: "control"; action: "stop" | "pause" | "resume" | "send"; messages?: RunMessage[] }
  | { type: "toolResult"; id: string; result: RunToolResult }
  | { type: "authResult"; id: string; auth: ModelAuth };
export type RunOutbound = { type: "event"; event: RunEvent }
  | { type: "tool"; id: string; name: string; args: Record<string, unknown> }
  | { type: "auth"; id: string }
  | { type: "result"; result: RunResult };

export const RUN_LIMITS = {
  frameBytes: 2 * 1024 * 1024,
  contextBytes: 4 * 1024 * 1024,
  // Leaves room for worst-case JSON escaping within the frame cap.
  textBytes: 256 * 1024,
  argumentBytes: 64 * 1024,
  toolCalls: 128,
  turns: 32,
  queueMessages: 32,
  queueBytes: 64 * 1024,
  sentMessages: 256,
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

export function validateRunStart(value: unknown): asserts value is RunStart {
  if (!isRecord(value) || value.type !== "start" || typeof value.runId !== "string" ||
      !/^[\w-]{1,128}$/.test(value.runId) || !isRecord(value.input) || !isRecord(value.provider) ||
      !Array.isArray(value.tools)) throw new Error("INVALID_START");
  const input = value.input;
  if (typeof input.modelKey !== "string" || !input.modelKey ||
      (input.action !== undefined && input.action !== "start") ||
      (input.mode !== undefined && input.mode !== "agent") ||
      (input.permissionMode !== undefined && !["readOnly", "acceptEdits"].includes(String(input.permissionMode))) ||
      !Array.isArray(input.messages) || input.messages.length === 0 || input.messages.length > 1024 ||
      input.messages.some(m => !isRecord(m) || !["user", "assistant"].includes(String(m.role)) || typeof m.content !== "string") ||
      (input.system !== undefined && typeof input.system !== "string") ||
      (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.some(t => typeof t !== "string")))) {
    throw new Error("INVALID_INPUT");
  }
  for (const [key, max] of [["maxTurns", RUN_LIMITS.turns], ["maxTokens", Number.MAX_SAFE_INTEGER], ["timeoutMs", 300_000]] as const) {
    if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || Number(input[key]) < 1 || Number(input[key]) > max)) throw new Error("INVALID_LIMIT");
  }
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!levels.includes(String(value.thinkingLevel))) throw new Error("INVALID_THINKING_LEVEL");
  const provider = value.provider;
  if (["id", "name", "modelId", "apiKey"].some(k => typeof provider[k] !== "string") ||
      typeof provider.supportsReasoning !== "boolean" || !Array.isArray(provider.supportedThinkingLevels) ||
      provider.extensionAgentKey !== undefined || provider.resolveAuth !== undefined) throw new Error("INVALID_PROVIDER");
  if (input.scope !== undefined && (!isRecord(input.scope) ||
      (input.scope.readOnly !== undefined && typeof input.scope.readOnly !== "boolean") ||
      (input.scope.paths !== undefined && (!Array.isArray(input.scope.paths) || input.scope.paths.some(p => typeof p !== "string"))))) throw new Error("INVALID_SCOPE");
  const names = new Set<string>();
  for (const tool of value.tools) {
    if (!isRecord(tool) || typeof tool.name !== "string" || !["Read", "Glob", "Grep", "Write", "Edit"].includes(tool.name) ||
        names.has(tool.name) || typeof tool.description !== "string" || !isRecord(tool.parameters) ||
        (!Array.isArray(input.tools) || !(input.tools as string[]).includes(tool.name)) ||
        ((tool.name === "Write" || tool.name === "Edit") && (input.permissionMode !== "acceptEdits" || (isRecord(input.scope) && input.scope.readOnly === true)))) throw new Error("INVALID_TOOL_GRANT");
    names.add(tool.name);
  }
  if ((input.tools as string[] | undefined)?.some(name => !names.has(name))) throw new Error("MISSING_TOOL_GRANT");
  if (jsonBytes(input) + jsonBytes(value.tools) > RUN_LIMITS.contextBytes) throw new Error("CONTEXT_LIMIT");
}
