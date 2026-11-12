import type { UiMessage } from "@asterdesk/shared";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import { assistantWorkLink, type AssistantWorkLink } from "../../../lib/assistant-work-links";
import { isDecisionMessage } from "../../../lib/decision-record";

/** Read known error envelopes only; never display their raw payloads. */
function errorText(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return "";
  if (typeof value === "string") {
    try { return errorText(JSON.parse(value), depth + 1); } catch { return value; }
  }
  if (typeof value !== "object" || Array.isArray(value)) return "";
  const data = value as Record<string, unknown>;
  return [data.error, data.message, data.details,
    ...(Array.isArray(data.content) ? data.content.map(item =>
      item && typeof item === "object" ? (item as Record<string, unknown>).text : undefined) : []),
  ].map(item => errorText(item, depth + 1)).join("\n");
}

/** Never surface raw tool payloads in the personal assistant conversation. */
export function assistantToolFailure(message: UiMessage): string {
  const raw = [message.error?.message, errorText(message.toolResult), errorText(message.content)].join("\n");
  if (raw.includes("target permission mode exceeds the sending session's authorization")) {
    return "未能转交给该会话：目标会话的权限高于助理，已阻止这次转交。允许单次工具调用不会提升助理的权限模式。";
  }
  if (raw.includes("Cross-project read access is disabled")) {
    return "跨项目只读访问未开启。请点助理顶部的记忆按钮，在记忆管理中勾选“允许助理跨项目、跨会话只读检索记忆”，然后重新提问。此权限不允许修改或执行操作。";
  }
  if (message.toolStatus === "denied") return "这项操作未获授权，未执行。";
  return "这次操作未成功；不代表后续尝试或整个任务失败。";
}

type AssistantVisiblePart =
  | { kind: "message"; message: UiMessage }
  | { kind: "error"; id: string; text: string }
  | { kind: "decision"; message: UiMessage }
  | { kind: "work-link"; link: AssistantWorkLink; messageId: string };

export function assistantVisibleParts(parts: readonly AssistantTurnPart[]): AssistantVisiblePart[] {
  const seenErrors = new Set<string>();
  const seenReceipts = new Set<string>();
  const seenDecisionIds = new Set<string>();
  const seenDecisionCalls = new Set<string>();
  const visible: AssistantVisiblePart[] = [];
  for (const part of parts) {
    if (part.kind === "message" && part.message.role === "user" && part.message.steering && !part.message.sessionMessage) {
      // Real user guidance belongs to this turn, not to hidden collaboration activity.
      // Preserve attachment-only input as well as text; MessageRow owns its presentation.
      visible.push({ kind: "message", message: part.message });
    } else if (part.kind === "message" && part.message.role === "assistant" && part.message.content?.trim()) {
      visible.push({ kind: "message", message: part.message });
    } else if (part.kind === "activity") {
      for (const item of part.items) {
        const message = item.message;
        // Preserve the durable row's activity position, including unreadable previews.
        // Decision failures belong to their receipt, not a second generic error.
        if (isDecisionMessage(message)) {
          if (!seenDecisionIds.has(message.id) && !(message.toolCallId && seenDecisionCalls.has(message.toolCallId))) {
            visible.push({ kind: "decision", message });
          }
          seenDecisionIds.add(message.id);
          if (message.toolCallId) seenDecisionCalls.add(message.toolCallId);
          continue;
        }
        if (message.status === "error" || message.toolStatus === "error" || message.toolStatus === "denied" || message.error) {
          const text = assistantToolFailure(message);
          if (!seenErrors.has(text)) {
            seenErrors.add(text);
            visible.push({ kind: "error", id: message.id, text });
          }
          continue;
        }
        const link = assistantWorkLink(message);
        if (link && !seenReceipts.has(link.messageId)) {
          seenReceipts.add(link.messageId);
          visible.push({ kind: "work-link", link, messageId: message.id });
        }
      }
    }
  }
  return visible;
}
