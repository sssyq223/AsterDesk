import { useAppStore } from "../stores/app-store";
import { resolveAssistantMascotState } from "../lib/assistant-mascot";
import "./assistant-mascot.css";

export const ASSISTANT_MASCOT_SIZE = 96;

/** Presentational custom element wrapper — no visible caption by design. */
export function DotMascot({
  state,
  size = ASSISTANT_MASCOT_SIZE,
}: {
  state: "waiting" | "thinking" | "replying";
  size?: number;
}) {
  return <dot-mascot state={state} size={size} decorative="" />;
}

/**
 * Assistant-only top-center mascot. It stays mounted across the empty welcome
 * and transcript views and tears down with the chat top bar.
 */
export function AssistantDotMascot({
  sessionId,
}: {
  sessionId?: string | null;
}) {
  const state = useAppStore((store) =>
    resolveAssistantMascotState({
      running: Boolean(sessionId && store.runningSessions[sessionId]),
      messages: sessionId
        ? (store.activeSessionId === sessionId
            ? store.messages
            : (store.retainedTranscripts[sessionId] ?? store.messages))
        : store.messages,
    }),
  );
  return (
    <span className="assistant-mascot-slot" aria-hidden="true">
      <DotMascot state={state} />
    </span>
  );
}
