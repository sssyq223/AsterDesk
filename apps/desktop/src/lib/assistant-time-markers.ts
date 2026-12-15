import type { UiMessage } from "@asterdesk/shared";
import { assistantTimeBreaks as visibleTimeBreaks, assistantTimeLabel } from "@asterdesk/chat-ui/assistant-time";
import { assistantWorkLink } from "./assistant-work-links";

export { assistantTimeLabel };

export function localDayKey(value: number): string {
  const d = new Date(value);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function visibleRows(messages: readonly UiMessage[]): UiMessage[] {
  const rows: UiMessage[] = [];
  const receipts = new Set<string>();
  for (const message of messages) {
    const dialogue = (message.role === "user" || message.role === "assistant") &&
      (message.content?.trim() || (message.role === "user" && message.attachments?.length));
    const link = message.role === "tool" && !message.error ? assistantWorkLink(message) : undefined;
    if (!dialogue && !link) continue;
    if (link) {
      if (receipts.has(link.messageId)) continue;
      receipts.add(link.messageId);
    }
    rows.push(message);
  }
  return rows;
}

/** Visible dialogue and dispatch cards share gaps; hidden tools/thinking do not. */
export function assistantTimeBreaks(messages: readonly UiMessage[]): ReadonlyMap<string, string> {
  return visibleTimeBreaks(visibleRows(messages));
}
