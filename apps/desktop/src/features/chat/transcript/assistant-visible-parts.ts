import type { UiMessage } from "@asterdesk/shared";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";

/** Never surface raw tool payloads in the personal assistant conversation. */
export function assistantToolFailure(message: UiMessage): string {
  const raw = message.error?.message || message.content || "";
  if (raw.includes("Cross-project read access is disabled")) {
    return "跨项目只读访问未开启。请点助理顶部的记忆按钮，在记忆管理中勾选“允许助理跨项目、跨会话只读检索记忆”，然后重新提问。此权限不允许修改或执行操作。";
  }
  if (message.toolStatus === "denied") return "这项操作未获授权，未执行。";
  return "这项操作未成功，助理会说明影响及下一步。";
}

export function assistantVisibleParts(parts: readonly AssistantTurnPart[]) {
  const seen = new Set<string>();
  const visible: Array<{ kind: "message"; message: UiMessage } | { kind: "error"; id: string; text: string }> = [];
  for (const part of parts) {
    if (part.kind === "message" && part.message.role === "assistant" && part.message.content?.trim()) {
      visible.push({ kind: "message", message: part.message });
    } else if (part.kind === "activity") {
      for (const item of part.items) {
        const message = item.message;
        if (!(message.status === "error" || message.toolStatus === "error" || message.toolStatus === "denied" || message.error)) continue;
        const text = assistantToolFailure(message);
        if (seen.has(text)) continue;
        seen.add(text);
        visible.push({kind: "error", id: message.id, text});
      }
    }
  }
  return visible;
}
