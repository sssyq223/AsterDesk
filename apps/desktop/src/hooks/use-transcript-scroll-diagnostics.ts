import { useEffect, useRef, type RefObject } from "react";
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
  useEffect(() => {
    if (!paneVisible || !sessionId) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void api.scrollDiagnostics().then(({ enabled }) => {
      const el = scrollRef.current;
      const content = contentRef.current;
      if (disposed || !enabled || !el || !content) return;
      stop = observeTranscriptDisplacement(el, content, sessionId, () => latest.current,
        batch => api.recordScrollDiagnostics(batch));
    }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, [sessionId, paneVisible, scrollRef, contentRef]);
}
