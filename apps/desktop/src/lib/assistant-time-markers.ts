import type { UiMessage } from "@asterdesk/shared";
import { assistantWorkLink } from "./assistant-work-links";
import { assistantTimeBreaks as visibleTimeBreaks } from "@asterdesk/chat-ui/assistant-time";
export { assistantTimeLabel } from "@asterdesk/chat-ui/assistant-time";

function* visibleRows(messages: readonly UiMessage[], hidden?: ReadonlySet<string>) {
  const receipts = new Set<string>();
  for (const message of messages) {
    const dialogue = (message.role === "user" || message.role === "assistant") &&
      (message.content?.trim() || (message.role === "user" && message.attachments?.length));
    const link = message.role === "tool" && !message.error ? assistantWorkLink(message) : undefined;
    if (!dialogue && !link) continue;
    if (link) {
      if (hidden?.has(link.messageId) || receipts.has(link.messageId)) continue;
      receipts.add(link.messageId);
    }
    yield message;
  }
}

/** Visible dialogue and dispatch cards share gaps; hidden tools/thinking do not. */
export function assistantTimeBreaks(messages: readonly UiMessage[], hidden?: ReadonlySet<string>): ReadonlyMap<string, string> {
  return visibleTimeBreaks(visibleRows(messages, hidden));
}
