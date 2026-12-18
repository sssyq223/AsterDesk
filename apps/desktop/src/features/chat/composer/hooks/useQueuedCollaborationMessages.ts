import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../../lib/api";
import {
  extractQueuedCollaborationMessages,
  type QueuedCollaborationMessage,
} from "../../../../lib/queued-collaboration";
import { observeSessionCollaboration } from "../../../sessions/session-collaboration-reader";

const ACTIVE_POLL_MS = 2_500;
const IDLE_POLL_MS = 10_000;

export type QueuedCollaborationState = {
  items: QueuedCollaborationMessage[];
  cancellingIds: ReadonlySet<string>;
  cancelMessage: (messageId: string) => Promise<void>;
};

export function useQueuedCollaborationMessages({
  sessionId,
  isRunning,
  enabled,
}: {
  sessionId?: string;
  isRunning: boolean;
  enabled: boolean;
}): QueuedCollaborationState {
  const [items, setItems] = useState<QueuedCollaborationMessage[]>([]);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const hasItemsRef = useRef(false);
  hasItemsRef.current = items.length > 0;

  useEffect(() => {
    setItems([]);
    setCancellingIds(new Set());
    if (!enabled || !sessionId || sessionId.startsWith("native-pi:")) return;
    // Only poll actively while the session is running or already has queued
    // collaboration messages; still perform an immediate check when isRunning
    // flips (e.g. a queued message drained or a running session started).
    if (!isRunning) {
      let cancelled = false;
      void api
        .getSessionCollaboration(sessionId)
        .then((summary) => {
          if (cancelled || sessionIdRef.current !== sessionId) return;
          setItems(extractQueuedCollaborationMessages(summary));
        })
        .catch(() => {
          if (cancelled || sessionIdRef.current !== sessionId) return;
          setItems([]);
        });
      return () => {
        cancelled = true;
      };
    }
    return observeSessionCollaboration({
      sessionId,
      read: (id) => api.getSessionCollaboration(id),
      isVisible: () => document.visibilityState !== "hidden",
      refreshMs: () => (isRunning || hasItemsRef.current ? ACTIVE_POLL_MS : IDLE_POLL_MS),
      onSummary: (summary) => {
        if (sessionIdRef.current !== sessionId) return;
        setItems(extractQueuedCollaborationMessages(summary));
      },
      onUnavailable: () => {
        // Keep last known items on transient slow read so the row doesn't flicker.
      },
    });
  }, [enabled, isRunning, sessionId]);

  const cancelMessage = useCallback(
    async (messageId: string) => {
      if (!sessionId || !messageId) return;
      setCancellingIds((prev) => {
        const next = new Set(prev);
        next.add(messageId);
        return next;
      });
      try {
        await api.cancelQueuedCollaborationMessage(sessionId, messageId);
        if (sessionIdRef.current !== sessionId) return;
        setItems((prev) => prev.filter((item) => item.messageId !== messageId));
      } finally {
        setCancellingIds((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Set(prev);
          next.delete(messageId);
          return next;
        });
      }
    },
    [sessionId],
  );

  return { items, cancellingIds, cancelMessage };
}
