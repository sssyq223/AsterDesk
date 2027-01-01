import { hostedSearchRounds, orderedAssistantParts, type UiMessage } from "@asterdesk/shared";
import type { AssistantActivityItem } from "./assistant-turns";

/** Display slices retain the durable source for turn-level actions and accounting. */
export type AssistantDisplayMessage = {
  kind: "message";
  message: UiMessage;
  sourceMessage?: UiMessage;
  key?: string;
  sourceStart?: number;
};

export type AssistantDisplayPart = AssistantDisplayMessage | AssistantActivityItem;

/** Never inspect replay payloads here: shared validates all display-only offsets. */
export function projectAssistantDisplayParts(message: UiMessage): AssistantDisplayPart[] {
  const parts = orderedAssistantParts(message);
  const thinking = typeof message.thinking === "string" && message.thinking.trim() ? message.thinking : "";
  const rounds = hostedSearchRounds(message.hostedSearch);
  if (!parts) {
    return [
      ...(thinking ? [{ kind: "thinking" as const, message }] : []),
      ...rounds.map(round => ({ kind: "hostedSearch" as const, message, round })),
      ...((message.content || "").trim() || !thinking ? [{ kind: "message" as const, message }] : []),
    ];
  }

  const result: AssistantDisplayPart[] = [];
  for (const part of parts) {
    const key = `${message.id}:${part.type}:${part.type === "hostedSearch" ? part.roundId : part.start}`;
    if (part.type === "hostedSearch") {
      const round = rounds.find(round => round.id === part.roundId);
      if (round) result.push({ kind: "hostedSearch", message, round, key, sourceMessage: message });
    } else if (part.type === "thinking") {
      const text = (message.thinking ?? "").slice(part.start, part.end);
      if (text.trim()) result.push({ kind: "thinking", key, sourceMessage: message,
        message: { ...message, thinking: text } });
    } else {
      const content = message.content.slice(part.start, part.end);
      if (content.trim()) result.push({ kind: "message", key, sourceMessage: message, sourceStart: part.start,
        message: { ...message, content, thinking: undefined } });
    }
  }
  // Preserve empty/error/cancelled transport frames as status anchors, without
  // appending the merged content after an already projected search-only tail.
  if (!result.length) result.push({ kind: "message", message, sourceMessage: message, key: `${message.id}:empty` });
  return result;
}

export function assistantActivityKey(item: AssistantActivityItem): string {
  return item.key ?? (item.kind === "hostedSearch" ? `${item.message.id}:search:${item.round.id}` : item.message.id);
}
