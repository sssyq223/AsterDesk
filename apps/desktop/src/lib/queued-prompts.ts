import type { QueuedTurnSummary } from "@asterdesk/shared";
import type { ComposerDraftSnapshot } from "./composer-smart-stop";

export type QueuedPrompt = {
  id: string;
  sessionId: string;
  content: string;
  /** Stable transcript id of a queued collaboration message, when supplied. */
  sessionMessageId?: string;
  userMessageId?: string;
  draft: ComposerDraftSnapshot;
  createdAt: number;
  /** Transient IPC state, independent of persisted delivery priority. */
  sendingNow?: boolean;
  /** Local-only transport row already shown in the transcript during Ctrl+Enter admission. */
  presentedInTranscript?: boolean;
  queueStatus?: QueuedTurnSummary["queueStatus"];
  /**
   * Legacy RACP priority block (Desktop immediate send uses steering instead).
   * Priority preserves ordering, not a receipt or cancellation lock.
   */
  priority?: number;
};

import { isUserQueuedPrompt as isHumanQueueEntry, isBackgroundCompletionContent } from "@asterdesk/shared";

export function isUserQueuedPrompt(prompt: { sessionMessageId?: string; content?: string }): boolean {
  return isHumanQueueEntry(prompt) && !isBackgroundCompletionContent(prompt.content);
}

export type QueuedPromptDirection = "up" | "down" | {
  sessionId: string;
  targetId: string;
  placement: "before" | "after";
};

export const QUEUE_DRAG_MIME = "application/x-asterdesk-queued-prompt";

export function isQueueTransportBusy(item: QueuedPrompt): boolean {
  return Boolean(item.sendingNow) || item.queueStatus === "sending";
}

export function isQueueReceiptGuarded(item: QueuedPrompt): boolean {
  return item.queueStatus === "ambiguous" || item.queueStatus === "delivered";
}

export function canReorderQueuedPrompt(item: QueuedPrompt): boolean {
  return !isQueueTransportBusy(item) && !isQueueReceiptGuarded(item) && !isPromotedQueuedPrompt(item);
}

/** Only live transport is immutable. Receipt rows remain clickable so the
 * action can reconcile with the Host instead of stranding a stale row. */
export function isQueueMutationLocked(item: QueuedPrompt): boolean {
  return isQueueTransportBusy(item);
}

export function readQueueDrag(data: string): { sessionId: string; id: string } | null {
  try {
    const value = JSON.parse(data);
    return typeof value?.sessionId === "string" && typeof value?.id === "string"
      ? { sessionId: value.sessionId, id: value.id } : null;
  } catch { return null; }
}

export type QueuedPrompts = Record<string, QueuedPrompt[]>;

function withSessionQueue(
  queues: QueuedPrompts,
  sessionId: string,
  queue: QueuedPrompt[],
): QueuedPrompts {
  const next = { ...queues };
  if (queue.length === 0) delete next[sessionId];
  else next[sessionId] = queue;
  return next;
}

export function enqueueQueuedPrompt(
  queues: QueuedPrompts,
  item: QueuedPrompt,
): QueuedPrompts {
  const queue = queues[item.sessionId] ?? [];
  return withSessionQueue(queues, item.sessionId, [...queue, item]);
}

export function removeQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const remaining = queue.filter((item) => item.id !== promptId);
  return remaining.length === queue.length
    ? queues
    : withSessionQueue(queues, sessionId, remaining);
}

/** Optimistic rows the Host has not acknowledged yet. */
export function isPendingQueuedPrompt(item: QueuedPrompt): boolean {
  return item.id.startsWith("pending:");
}

/** A legacy priority block retains its reorder boundary, but can still be unsent. */
export function isPromotedQueuedPrompt(
  item: QueuedPrompt,
): item is QueuedPrompt & { priority: number } {
  return item.priority !== undefined;
}

/**
 * Send now: promote one row behind the already promoted block. Click order is
 * priority order, and only the promoted block is ordered by priority.
 */
export function promoteQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const item = queue.find((candidate) => candidate.id === promptId);
  if (!item || isPromotedQueuedPrompt(item)) return queues;
  const remaining = queue.filter((candidate) => candidate.id !== promptId);
  const promoted = remaining.filter(isPromotedQueuedPrompt);
  const waiting = remaining.filter((candidate) => !isPromotedQueuedPrompt(candidate));
  const highest = promoted.reduce(
    (max, candidate) => Math.max(max, candidate.priority),
    -1,
  );
  return withSessionQueue(queues, sessionId, [
    ...promoted,
    { ...item, priority: highest + 1 },
    ...waiting,
  ]);
}

/**
 * Move one waiting row past its adjacent waiting neighbour. Promoted rows are
 * locked, so the promoted block boundary is a no-op.
 */
export function reorderQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
  direction: QueuedPromptDirection,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const index = queue.findIndex((item) => item.id === promptId);
  const item = queue[index];
  if (!item || !canReorderQueuedPrompt(item)) return queues;
  const targetIndex = typeof direction === "string"
    ? (direction === "up" ? index - 1 : index + 1)
    : direction.sessionId === sessionId ? queue.findIndex((row) => row.id === direction.targetId) : -1;
  const target = queue[targetIndex];
  if (!target || index === targetIndex) return queues;
  // Match the Host: promoted, in-flight and uncertain receipt rows are hard
  // boundaries. Advertising a drop across them only produces a rejected RPC.
  if (queue.slice(Math.min(index, targetIndex), Math.max(index, targetIndex) + 1)
    .some((row) => !canReorderQueuedPrompt(row))) return queues;
  const next = queue.filter((row) => row.id !== promptId);
  const destination = typeof direction === "string" ? targetIndex
    : next.indexOf(target) + (direction.placement === "after" ? 1 : 0);
  if (destination === index) return queues;
  next.splice(destination, 0, item);
  return withSessionQueue(queues, sessionId, next);
}

export function queuedPromptForSession(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompt | undefined {
  return queues[sessionId]?.find((item) => item.id === promptId);
}
