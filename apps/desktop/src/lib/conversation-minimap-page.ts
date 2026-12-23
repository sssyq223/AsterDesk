import type { ConversationMinimapMarker } from "./conversation-minimap";
import { TRANSCRIPT_CONVERSATION_PAGE_SIZE } from "./transcript-reading";

/** An exclusive identity cursor survives prepends and streamed tail updates. */
export function conversationMinimapPage(
  markers: ConversationMinimapMarker[],
  beforeId: string | null,
) {
  const boundary = beforeId === null ? -1 : markers.findIndex(marker => marker.id === beforeId);
  const starts = markers.flatMap((marker, index) =>
    marker.role === "user" || index === 0 ? [index] : []);
  // A pending older page keeps the oldest outline until its first rows arrive.
  const end = boundary === 0
    ? starts[TRANSCRIPT_CONVERSATION_PAGE_SIZE] ?? markers.length
    : boundary > 0 ? boundary : markers.length;
  const groupsBeforeEnd = starts.filter(index => index < end);
  const start = groupsBeforeEnd.at(-TRANSCRIPT_CONVERSATION_PAGE_SIZE) ?? 0;
  const nextEnd = starts.filter(index => index >= end)[TRANSCRIPT_CONVERSATION_PAGE_SIZE];
  return {
    markers: markers.slice(start, end),
    hasEarlier: start > 0,
    hasLater: end < markers.length,
    nextEndId: nextEnd === undefined ? null : markers[nextEnd].id,
  };
}
