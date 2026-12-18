import { useEffect, type Dispatch, type SetStateAction } from "react";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "./api";
import { scheduleBoundedCollaborationRead } from "./assistant-work-links";
import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";

type Summaries = Record<string, SessionCollaborationSummary | undefined>;
type Receipt = { sessionId: string; messageId: string; sessionExists: boolean };

/** The overview observes receipts; it never starts workers or assumes execution success. */
export function useAssistantWorkReceipts(items: readonly Receipt[], setSummaries: Dispatch<SetStateAction<Summaries>>, owner?: string) {
  // Summary updates can reorder cards. Membership, not object identity or order, owns the readers.
  const receiptKey = JSON.stringify(items.filter(item => item.sessionExists)
    .map(item => [item.sessionId, item.messageId]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  useEffect(() => {
    let disposed = false;
    let stops: (() => void)[] = [];
    const receipts: [string, string][] = JSON.parse(receiptKey);
    const refresh = () => {
      for (const stop of stops) stop();
      stops = [];
      if (disposed) return;
      stops = receipts.map(([sessionId, messageId]) => observeSessionCollaboration({
        sessionId,
        read: () => scheduleBoundedCollaborationRead(async () => {
          const summary = await api.getSessionCollaboration(sessionId, messageId);
          if (!summary) throw Error("Collaboration receipt unavailable");
          return summary;
        }),
        isVisible: () => !disposed && document.visibilityState !== "hidden",
        onSummary: summary => setSummaries(previous => ({ ...previous, [messageId]: summary })),
        onUnavailable: () => setSummaries(previous => {
          if (previous[messageId] === undefined) return previous;
          const next = { ...previous }; delete next[messageId]; return next;
        }),
      }));
    };
    // A new owner or membership must not retain a deleted receipt's authoritative-looking status.
    setSummaries({});
    const off = api.onAssistantTasksChanged(refresh);
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      disposed = true; for (const stop of stops) stop(); off(); window.removeEventListener("focus", refresh);
    };
  }, [receiptKey, owner, setSummaries]);
}
