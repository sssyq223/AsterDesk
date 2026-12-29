import { voiceMessageFromTool, type VoiceMessageResult, type UiMessage } from "@asterdesk/shared";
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

type ClassifiedToolFailure = { text: string; actionable: boolean };

function classifyToolFailure(message: UiMessage): ClassifiedToolFailure {
  const raw = [message.error?.message, errorText(message.toolResult), errorText(message.content)].join("\n");
  if (raw.includes("target permission mode exceeds the sending session's authorization")) {
    return {
      actionable: true,
      text: "未能转交给该会话：目标会话的权限高于助手，已阻止这次转交。允许单次工具调用不会提升助手的权限模式。",
    };
  }
  if (raw.includes("Cross-project read access is disabled")) {
    return {
      actionable: true,
      text: "跨项目只读访问未开启。请点侧栏「个人助手 → … → 助手记忆」，勾选“允许助手跨项目、跨会话只读检索记忆”后再试。此权限仅限只读，不会执行修改。",
    };
  }
  if (raw.includes("MODEL_NOT_CONFIGURED") || raw.includes("model is unavailable") || raw.includes("No matching configured model")) {
    return {
      actionable: true,
      text: "所选模型暂不可用，请检查模型配置后重试。",
    };
  }
  if (raw.includes("active worker limit")) {
    return {
      actionable: true,
      text: "当前并行工作会话已达上限，请等待已有会话完成后再派工。",
    };
  }
  if (message.toolStatus === "denied") {
    return {
      actionable: true,
      text: "这项操作未获授权，未执行。",
    };
  }
  return {
    actionable: false,
    text: "刚才那步执行出了点问题，你可以重试一下，或让我换种方式处理。",
  };
}

/** Never surface raw tool payloads in the personal assistant conversation. */
export function assistantToolFailure(message: UiMessage): string {
  return classifyToolFailure(message).text;
}

type AssistantVisiblePart =
  | { kind: "voice"; message: UiMessage; voice: VoiceMessageResult }
  | { kind: "message"; message: UiMessage }
  | { kind: "error"; id: string; text: string }
  | { kind: "decision"; message: UiMessage }
  | { kind: "work-link"; link: AssistantWorkLink; messageId: string };

type CandidatePart =
  | AssistantVisiblePart
  | { kind: "recoverable-error"; id: string; text: string };

export function assistantVisibleParts(
  parts: readonly AssistantTurnPart[],
  options?: { active?: boolean },
): AssistantVisiblePart[] {
  const active = options?.active === true;
  const seenErrors = new Set<string>();
  const seenReceipts = new Set<string>();
  const seenDecisionIds = new Set<string>();
  const seenDecisionCalls = new Set<string>();
  const candidates: CandidatePart[] = [];
  for (const part of parts) {
    if (part.kind === "message" && part.message.role === "user" && part.message.steering && !part.message.sessionMessage) {
      // Real user guidance belongs to this turn, not to hidden collaboration activity.
      // Preserve attachment-only input as well as text; MessageRow owns its presentation.
      candidates.push({ kind: "message", message: part.message });
    } else if (part.kind === "message" && part.message.role === "assistant" && part.message.content?.trim()) {
      candidates.push({ kind: "message", message: part.message });
    } else if (part.kind === "activity") {
      for (const item of part.items) {
        const message = item.message;
        // Preserve the durable row's activity position, including unreadable previews.
        // Decision failures belong to their receipt, not a second generic error.
        if (isDecisionMessage(message)) {
          if (!seenDecisionIds.has(message.id) && !(message.toolCallId && seenDecisionCalls.has(message.toolCallId))) {
            candidates.push({ kind: "decision", message });
          }
          seenDecisionIds.add(message.id);
          if (message.toolCallId) seenDecisionCalls.add(message.toolCallId);
          continue;
        }
        if (message.status === "error" || message.toolStatus === "error" || message.toolStatus === "denied" || message.error) {
          const failure = classifyToolFailure(message);
          if (!seenErrors.has(failure.text)) {
            seenErrors.add(failure.text);
            candidates.push({
              kind: failure.actionable ? "error" : "recoverable-error",
              id: message.id,
              text: failure.text,
            });
          }
          continue;
        }
        const voice = voiceMessageFromTool(message);
        if (voice && !seenReceipts.has(message.id)) {
          seenReceipts.add(message.id);
          candidates.push({ kind: "voice", message, voice });
          continue;
        }
        const link = assistantWorkLink(message);
        if (link && !seenReceipts.has(link.messageId)) {
          seenReceipts.add(link.messageId);
          candidates.push({ kind: "work-link", link, messageId: message.id });
        }
      }
    }
  }
  // Drop generic intermediate tool hiccups while the turn is still running or
  // once the assistant recovers later in the same turn with work, a card, or a reply.
  const visible: AssistantVisiblePart[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (item.kind !== "recoverable-error") {
      visible.push(item);
      continue;
    }
    if (active) continue;
    const recoveredLater = candidates.slice(i + 1).some(
      next => next.kind === "voice" || next.kind === "work-link" || next.kind === "decision" || (next.kind === "message" && next.message.role === "assistant"),
    );
    if (!recoveredLater) {
      visible.push({ kind: "error", id: item.id, text: item.text });
    }
  }
  return visible;
}

/**
 * The regular chat transcript renders process rows in a collapsible disclosure.
 * Lift terminal question rows out of that process so they stay visible as the
 * user's own quote bubbles, while every other tool row keeps its position.
 */
export function splitDecisionMessages(parts: readonly AssistantTurnPart[]): {
  processParts: AssistantTurnPart[];
  decisions: UiMessage[];
} {
  const processParts: AssistantTurnPart[] = [];
  const decisions: UiMessage[] = [];
  const seenIds = new Set<string>();
  const seenCalls = new Set<string>();
  for (const part of parts) {
    if (part.kind !== "activity") {
      processParts.push(part);
      continue;
    }
    const items = part.items.filter((item) => {
      const message = item.message;
      if (!isDecisionMessage(message)) return true;
      if (!seenIds.has(message.id) && !(message.toolCallId && seenCalls.has(message.toolCallId))) {
        decisions.push(message);
      }
      seenIds.add(message.id);
      if (message.toolCallId) seenCalls.add(message.toolCallId);
      return false;
    });
    if (items.length) processParts.push({ ...part, items });
  }
  return { processParts, decisions };
}
