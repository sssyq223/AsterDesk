import type { UiMessage } from "@asterdesk/shared";

export type ConversationMinimapMarker = {
  id: string;
  role: "user" | "assistant";
  preview: string;
  /** Timestamp of the message this marker actually anchors, not the turn end. */
  createdAt?: string;
};

export const CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS = 280;

export function shouldRenderConversationMinimap({
  markerCount,
  overflows,
  hasEarlier,
  hasLater = false,
}: {
  markerCount: number;
  overflows: boolean;
  hasEarlier: boolean;
  hasLater?: boolean;
}): boolean {
  return hasEarlier || hasLater || (markerCount >= 2 && overflows);
}

function appendPreview(current: string, next: string): string {
  if (!next || current.length >= CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS) {
    return current;
  }
  return `${current}${current ? "\n\n" : ""}${next}`.slice(
    0,
    CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  );
}

/** Build one user marker and one assistant marker per conversational turn. */
export function buildConversationMinimapMarkers(
  messages: UiMessage[],
): ConversationMinimapMarker[] {
  const markers: ConversationMinimapMarker[] = [];
  let assistantMarkerIndex: number | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      // Guidance belongs to the current response, not a new outline entry.
      if (message.steering) continue;
      markers.push({
        id: message.id,
        role: "user",
        ...(message.createdAt ? { createdAt: message.createdAt } : {}),
        preview: (message.content || "")
          .trim()
          .slice(0, CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS),
      });
      assistantMarkerIndex = null;
      continue;
    }
    if (message.role !== "assistant") continue;

    const content = (message.content || "").trim();
    if (!content) continue;
    if (assistantMarkerIndex === null) {
      markers.push({
        id: message.id,
        role: "assistant",
        ...(message.createdAt ? { createdAt: message.createdAt } : {}),
        preview: content.slice(0, CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS),
      });
      assistantMarkerIndex = markers.length - 1;
      continue;
    }

    const marker = markers[assistantMarkerIndex];
    marker.preview = appendPreview(marker.preview, content);
  }

  return markers;
}
