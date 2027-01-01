/** Project provider blocks atomically so a search never outruns its preceding text. */
import { captureAssistantParts, hostedSearchFromMessage, orderedAssistantParts, type UiMessage } from "@asterdesk/shared";
import { assistantContent, isRecord } from "./agent-messages.js";

export function projectAssistantDisplay(message: unknown, previous: UiMessage): UiMessage {
  if (!isRecord(message)) return previous;
  const content = assistantContent(message.content);
  const hostedSearch = hostedSearchFromMessage({ content: message.content, citations: message.hostedSearchCitations });
  const emptyReceipt = message.content === undefined ||
    (Array.isArray(message.content) && message.content.length === 0);
  const next: UiMessage = {
    ...previous,
    content: content.hasText ? content.text : previous.content,
    ...(content.hasThinking ? { thinking: content.thinking || undefined } : {}),
    hostedSearch: hostedSearch ?? (emptyReceipt ? previous.hostedSearch : undefined),
    assistantParts: captureAssistantParts(message.content),
  };
  // Some adapters finish with an empty receipt; retain the last coherent ranges.
  if (next.assistantParts?.length && orderedAssistantParts(next)) return next;
  next.assistantParts = emptyReceipt ? previous.assistantParts : undefined;
  if (!orderedAssistantParts(next)) next.assistantParts = undefined;
  return next;
}

export function assistantDisplayChanged(previous: UiMessage, next: UiMessage): boolean {
  return JSON.stringify(previous.assistantParts) !== JSON.stringify(next.assistantParts) ||
    JSON.stringify(previous.hostedSearch) !== JSON.stringify(next.hostedSearch);
}
