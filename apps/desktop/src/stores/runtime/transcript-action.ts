import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess } from "../slices/types";

/** Load canonical action input only when an explicit action targets old history. */
export async function prepareTranscriptAction(
  { get, set }: StoreAccess,
  runtime: Pick<SessionRuntime, "loadFullSessionMessages" | "cacheSessionTranscript">,
  messageId: string,
) {
  const state = get();
  const id = state.activeSessionId;
  if (!id || state.isRunning) return null;
  // Actions are initiated by rendered rows. A missing id is a stale click,
  // never a reason to hydrate and mount the whole conversation.
  if (!state.messages.some((message) => message.id === messageId)) return null;
  return state;
}
