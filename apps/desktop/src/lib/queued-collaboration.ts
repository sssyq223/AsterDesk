import type { SessionCollaborationSummary } from "@asterdesk/shared";

export type QueuedCollaborationMessage = {
  messageId: string;
  senderTitle: string;
  senderSessionId?: string;
  preview: string;
  createdAt: string;
};

function compactPreview(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Extract incoming queued collaboration messages (e.g. assistant SessionTask sends)
 * from a session's collaboration summary in FIFO order, excluding internal completion
 * callbacks and already-running/settled messages.
 */
export function extractQueuedCollaborationMessages(
  summary: SessionCollaborationSummary | undefined,
): QueuedCollaborationMessage[] {
  if (!summary) return [];
  const byId = new Map<string, QueuedCollaborationMessage>();
  for (const exchange of summary.recentExchanges ?? []) {
    if (exchange.direction !== "incoming" || exchange.status !== "queued") continue;
    if (exchange.kind === "completion") continue;
    const messageId = exchange.messageId?.trim();
    if (!messageId || byId.has(messageId)) continue;
    byId.set(messageId, {
      messageId,
      senderTitle: exchange.peer?.title?.trim() || "",
      ...(exchange.peer?.sessionId ? { senderSessionId: exchange.peer.sessionId } : {}),
      preview: compactPreview(exchange.preview || ""),
      createdAt: exchange.createdAt || "",
    });
  }
  const current = summary.currentTask;
  if (current?.status === "queued" && current.messageId?.trim() && !byId.has(current.messageId.trim())) {
    const messageId = current.messageId.trim();
    byId.set(messageId, {
      messageId,
      senderTitle: current.senderSession?.title?.trim() || "",
      ...(current.senderSession?.sessionId ? { senderSessionId: current.senderSession.sessionId } : {}),
      preview: compactPreview(current.text || ""),
      createdAt: current.createdAt || "",
    });
  }
  return [...byId.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}
