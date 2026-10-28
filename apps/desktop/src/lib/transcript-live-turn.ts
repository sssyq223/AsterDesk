/**
 * Live-turn detection for the transcript's running layout.
 *
 * The transcript decides whether it is "running" from store state that arrives
 * with the next runtime event: `agentStatuses[sessionId]` and
 * `runningSessions[sessionId]`. On the first render of a freshly opened
 * session neither is populated yet, so the pane paints its settled layout and
 * only switches to the live one a commit later. That second commit expands the
 * active tool group and restores the live timing header, which moves every row
 * below it - the one-frame jump seen when entering a session.
 *
 * The turn's own rows already say so: a streaming assistant message or a
 * running tool row is written into the transcript itself. That projection is
 * complete on the first render, so it can stand in until the runtime publishes
 * a status for the session.
 */

import type { UiMessage } from "@asterdesk/shared";

/**
 * True when the loaded transcript itself contains an in-flight turn: an
 * assistant message still streaming, or a tool row still running.
 *
 * Matches `isInFlightMessage` in `session-transcript.ts`; kept local because
 * that module is loaded directly by tests and must not gain a runtime import
 * cycle.
 */
export function transcriptHasLiveTurn(messages: readonly UiMessage[]): boolean {
  return messages.some(
    (message) =>
      message.status === "streaming" || message.toolStatus === "running",
  );
}

/**
 * Whether the transcript should paint its running layout.
 *
 * `runtimeReported` is false until the store holds any runtime status for the
 * session. Only in that pre-status window does the transcript's own live marker
 * stand in; once the runtime reports, its answer is authoritative so a turn
 * that actually finished still settles instead of staying live forever.
 */
export function resolveTranscriptRunning(input: {
  readingWindow: boolean;
  runtimeSignal: boolean;
  latched: boolean;
  runtimeReported: boolean;
  hasLiveTurn: boolean;
}): boolean {
  if (input.readingWindow) return false;
  if (input.runtimeSignal || input.latched) return true;
  return !input.runtimeReported && input.hasLiveTurn;
}
