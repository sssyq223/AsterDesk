import { useEffect, useRef, useState } from "react";
import type { UiMessage } from "@asterdesk/shared";
import { api } from "../lib/api";

type Detail = {
  sessionId: string;
  source: UiMessage;
  message?: UiMessage;
  error?: string;
};

/** Display-only detail: never publish full payloads to the transcript/model cache. */
export function useToolMessageDetail(sessionId: string | undefined, source: UiMessage, open: boolean) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<{
    sessionId: string;
    source: UiMessage;
    promise: ReturnType<typeof api.getSessionMessage>;
  } | null>(null);
  const enabled = Boolean(sessionId && open && source.displayTruncated && source.role === "tool");

  useEffect(() => {
    setDetail(null);
    if (!enabled || !sessionId) return;
    let current = true;
    let request = pending.current;
    if (!request || request.sessionId !== sessionId || request.source !== source) {
      request = { sessionId, source, promise: api.getSessionMessage(sessionId, source.id) };
      pending.current = request;
    }
    const clear = () => { if (pending.current === request) pending.current = null; };
    void request.promise.then(({ message }) => {
      clear();
      if (!current) return;
      if (!message || message.id !== source.id || message.role !== "tool" || message.displayTruncated) {
        setDetail({ sessionId, source, error: "Full tool message is no longer available." });
        return;
      }
      setDetail({ sessionId, source, message });
    }, (error: unknown) => {
      clear();
      if (current) setDetail({ sessionId, source, error: error instanceof Error ? error.message : String(error) });
    });
    // Collapse, pane switch, revision/stream replacement, and unmount fence late results.
    return () => { current = false; };
  }, [enabled, sessionId, source, attempt]);

  const current = enabled && detail && detail.sessionId === sessionId && detail.source === source ? detail : null;
  return {
    message: current?.message ?? source,
    busy: enabled && !current,
    error: current?.error,
    retry: () => setAttempt(value => value + 1),
  };
}
