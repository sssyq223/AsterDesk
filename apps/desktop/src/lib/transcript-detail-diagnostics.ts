import { transcriptScrollDiagnostics } from "./transcript-scroll-diagnostics";

type DetailEvent = { sessionId: string; stage: "before" | "after" };
const listeners = new Set<(event: DetailEvent) => void>();

/** Internal synchronous notification: no messages or persistent identifiers leave this bus. */
export function subscribeTranscriptDetailDiagnostics(listener: (event: DetailEvent) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function withTranscriptDetailDiagnostics(
  sessionId: string,
  action: () => void,
  diagnostics = transcriptScrollDiagnostics,
) {
  if (!diagnostics.accepts(sessionId)) { action(); return; }
  const emit = (stage: DetailEvent["stage"]) => {
    if (diagnostics.accepts(sessionId)) {
      for (const listener of listeners) {
        // A diagnostic failure must not cancel a session selection or mask its error.
        try { listener({ sessionId, stage }); }
        catch { console.warn("Transcript detail diagnostic observer failed"); }
      }
    }
  };
  emit("before");
  try { action(); } finally { emit("after"); }
}
