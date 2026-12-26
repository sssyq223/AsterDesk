import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Entry } from "./pi-runtime-types.js";
import type { AgentStatus } from "@asterdesk/shared";

export type ContextUsageDisplay = Pick<AgentStatus, "contextUsageState" | "contextDisplayTokens">;

/** Only completed provider accounting is a confirmation, never a local estimate. */
export function actualContextTokens(message: AgentMessage): number | undefined {
  if (message.role !== "assistant" || !message.usage || message.stopReason === "error" || message.stopReason === "aborted") return undefined;
  const values = [message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite];
  if (!values.every(value => Number.isFinite(value) && value >= 0)) return undefined;
  const tokens = values.reduce((sum, value) => sum + value, 0);
  return tokens > 0 ? tokens : undefined;
}

/** Reconstruct display provenance without feeding it back into the context budget. */
export function checkpointDisplayUsage(
  entries: Entry[], checkpoint: UsageCheckpoint | undefined,
  identity: { providerId: string; modelId: string; contextWindow: number },
): ContextUsageDisplay {
  const current = checkpoint ? checkpointUsageEntries(entries, checkpoint) : entries;
  for (let i = current.length - 1; i >= 0; i--) {
    const entry = current[i]!;
    if (entry.type !== "message") continue;
    const tokens = actualContextTokens(entry.message);
    if (tokens !== undefined) return { contextUsageState: "actual", contextDisplayTokens: tokens };
  }
  const details = checkpoint?.details as Record<string, unknown> | undefined;
  const prior = details?.contextUsageBefore as (typeof identity & { tokens: number }) | undefined;
  const tokens = prior && prior.providerId === identity.providerId && prior.modelId === identity.modelId &&
    prior.contextWindow === identity.contextWindow && Number.isFinite(prior.tokens) && prior.tokens >= 0
    ? prior.tokens : undefined;
  return { contextUsageState: checkpoint ? "awaiting" : "estimated", contextDisplayTokens: tokens };
}

/** Context-only copy: original transcript usage remains available for billing. */
export function clearPreCompactionUsage(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant") return message;
  return {
    ...message,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

type UsageCheckpoint = {
  throughMessageId: string;
  createdAt: string;
  details?: unknown;
};

/**
 * Requests before checkpoint installation measured a different context window.
 * Exclude that usage, but keep their exact text/tool calls/results. New-generation
 * requests still calibrate the durable estimate (including its usage floor).
 */
export function checkpointUsageEntries(entries: Entry[], checkpoint: UsageCheckpoint): Entry[] {
  const details = checkpoint.details && typeof checkpoint.details === "object"
    ? checkpoint.details as Record<string, unknown> : undefined;
  const boundary = typeof details?.usageInvalidThroughMessageId === "string"
    ? entries.findIndex(entry => entry.id === details.usageInvalidThroughMessageId) : -1;
  const summaryBoundary = entries.findIndex(entry => entry.id === checkpoint.throughMessageId);
  const createdAt = Date.parse(checkpoint.createdAt);
  const invalidIds = new Set(Array.isArray(details?.usageInvalidMessageIds) ? details.usageInvalidMessageIds : []);
  return entries.map((entry, index) => {
    if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
    // Old checkpoints have no installation marker. Their retained tail is always
    // cleared separately; post-boundary messages at/before creation belong to the
    // previous generation too. Do not discard later valid provider usage.
    const stale = invalidIds.has(entry.id) || entry.id === details?.usageInvalidThroughMessageId || (boundary >= 0 ? index <= boundary :
      index <= summaryBoundary || (Number.isFinite(createdAt) && entry.timestamp <= createdAt));
    return stale ? { ...entry, message: clearPreCompactionUsage(entry.message) } : entry;
  });
}
