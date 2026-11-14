import type { UiMessage } from "@asterdesk/shared";
import { isBackgroundCompletionMessage } from "@asterdesk/shared";

type StartingQueuedMessage = UiMessage & { readonly queuedTurnStarting: true };

/** Renderer-only startup signal; the canonical user echo replaces this object. */
export function queuedTurnStartingMessage(message: UiMessage): StartingQueuedMessage {
  return { ...message, steering: false, queuedTurnStarting: true };
}

export function startingQueuedUserMessageId(messages: readonly UiMessage[]): string | undefined {
  const latest = messages.findLast(message =>
    message.role === "user" && !message.steering && !message.parentToolCallId);
  return latest && !isBackgroundCompletionMessage(latest)
    && "queuedTurnStarting" in latest && latest.queuedTurnStarting === true
    ? latest.id : undefined;
}
