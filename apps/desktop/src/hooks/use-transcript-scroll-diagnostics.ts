import { useLayoutEffect, useRef, type RefObject } from "react";
import { api } from "../lib/api";
import { observeTranscriptDisplacement, type TranscriptDiagnosticState } from "../lib/transcript-displacement-diagnostics";

/** Explicit launch flag; only the visible conversation owns a recorder. */
export function useTranscriptScrollDiagnostics({ sessionId, paneVisible, scrollRef, contentRef, state }: {
  sessionId: string | undefined;
  paneVisible: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  state: TranscriptDiagnosticState;
}): void {
  const latest = useRef(state);
  latest.current = state;
  useLayoutEffect(() => {
    // Main passes this launch-only flag through preload before React mounts.
    // An async IPC query here misses the opening layout and first paint.
    if (!paneVisible || !sessionId || !window.piDesktop?.scrollDiagnosticsEnabled) return;
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    return observeTranscriptDisplacement(el, content, sessionId, () => latest.current,
      batch => api.recordScrollDiagnostics(batch));
  }, [sessionId, paneVisible, scrollRef, contentRef]);
}
