import {
  extractAssistantMemoryTags,
  type AssistantMemoryTag,
} from "@asterdesk/chat-ui/assistant-memory";
import type { AssistantTurnPart } from "./assistant-turns";
import { toolResultPayload } from "./tool-presentation";

export type { AssistantMemoryTag };

/**
 * Extract completed `memory_save` / `memory_update` operations from an
 * assistant turn so the UI can show a subtle, transparent "已记住：… · 查看 / 撤销"
 * caption below the reply.
 */
export function extractTurnMemoryTags(parts: readonly AssistantTurnPart[]): AssistantMemoryTag[] {
  const tools = parts.flatMap((part) =>
    part.kind === "activity"
      ? part.items.filter((item) => item.kind === "tool").map((item) => item.message)
      : [],
  );
  return extractAssistantMemoryTags(tools, (msg) => toolResultPayload(msg as Parameters<typeof toolResultPayload>[0]));
}
