import type { AgentMessage, Entry } from "@earendil-works/pi-agent-core";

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
  return entries.map((entry, index) => {
    if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
    // Old checkpoints have no installation marker. Their retained tail is always
    // cleared separately; post-boundary messages at/before creation belong to the
    // previous generation too. Do not discard later valid provider usage.
    const stale = boundary >= 0 ? index <= boundary :
      index <= summaryBoundary || (Number.isFinite(createdAt) && entry.timestamp <= createdAt);
    return stale ? { ...entry, message: clearPreCompactionUsage(entry.message) } : entry;
  });
}
