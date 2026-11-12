import type { UiMessage, SessionCollaborationSummary } from "@asterdesk/shared";
import type { AssistantTurnPart } from "./assistant-turns";
export type AssistantWorkLink = { messageId: string; sessionId: string; title: string; taskTitle?: string };
function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") { try { return object(JSON.parse(value)); } catch { return; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function assistantWorkLink(message: UiMessage): AssistantWorkLink | undefined {
  if (!message.toolName?.endsWith("SessionTask") || (message.status === "error" || message.toolStatus === "error" || message.toolStatus === "denied")) return;
  const args = object(message.toolArgs);
  if (!args || !["send", "spawn"].includes(String(args.action)) || args.kind === "completion") return;
  const result = object(message.toolResult ?? message.content);
  if (!result || result.isError) return;
  const candidates = [object(result.details), result,
    ...(Array.isArray(result.content) ? result.content.map(x => object(object(x)?.text)) : [])];
  for (const data of candidates) {
    if (data?.accepted !== true || typeof data.messageId !== "string" || typeof data.sessionId !== "string" || !data.messageId.trim() || !data.sessionId.trim()) continue;
    return { messageId: data.messageId, sessionId: data.sessionId,
      ...(typeof args.title === "string" && args.title.trim() ? { taskTitle: args.title.trim().slice(0, 80) } : {}),
      title: typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 80) : "已安排工作" };
  }
}
export function assistantWorkLinks(parts: AssistantTurnPart[]): AssistantWorkLink[] {
  const links = new Map<string, AssistantWorkLink>();
  for (const part of parts) if (part.kind === "activity") {
    for (const item of part.items) {
      const link = assistantWorkLink(item.message);
      if (link) links.set(link.messageId, link);
    }
  }
  return [...links.values()];
}
/** Explicit dispatch titles belong to receipts, not mutable worker identities. */
export function assistantWorkTitle(link: AssistantWorkLink, summaryTitle?: string, sessionTitle?: string): string {
  return link.taskTitle || summaryTitle || sessionTitle || link.title;
}
export function assistantWorkState(summary: SessionCollaborationSummary | undefined, id: string) {
  const receipt = summary?.result?.messageId === id ? summary.result : summary?.recentExchanges.find(row => row.messageId === id);
  if (receipt?.status === "running" && summary?.activity?.state === "retrying" && summary.activity.messageId === id) return "retrying";
  // Transport completion only means the worker returned. This projection has no
  // receipt-bound acceptance/review outcome; prose and current session state are not evidence.
  if (receipt?.status === "completed") return receipt.taskOutcome?.state === "paused" ? "paused" : "returned";
  return receipt?.status ?? "unknown";
}
