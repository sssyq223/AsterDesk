import type { SessionCollaborationSummary } from "@asterdesk/shared";

export type AssistantWorkLink = {
  messageId: string;
  sessionId: string;
  title: string;
  taskTitle?: string;
  /** Original receipt-bound instructions, used for unnamed task summaries. */
  taskText?: string;
  /** Retain a compact completed card in chat so users can jump straight to the finished worker session. */
  keepCompleted?: boolean;
};

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") { try { return object(JSON.parse(value)); } catch { return; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function assistantWorkLink(message: { id?: string; toolName?: string; status?: string; toolStatus?: string; toolArgs?: unknown; toolResult?: unknown; content?: unknown }): AssistantWorkLink | undefined {
  if (!message.toolName?.endsWith("SessionTask") || (message.status === "error" || message.toolStatus === "error" || message.toolStatus === "denied")) return;
  const args = object(message.toolArgs);
  if (!args || !["send", "spawn"].includes(String(args.action)) || args.kind === "completion") return;
  const result = object(message.toolResult ?? message.content);
  if (!result || result.isError) return;
  const candidates = [object(result.details), result,
    ...(Array.isArray(result.content) ? result.content.map(x => object(object(x)?.text)) : [])];
  for (const data of candidates) {
    if (data?.accepted !== true || typeof data.messageId !== "string" || typeof data.sessionId !== "string" || !data.messageId.trim() || !data.sessionId.trim()) continue;
    const keepCompleted =
      data.scheduled === true ||
      args.scheduled === true ||
      (typeof message.id === "string" && message.id.startsWith("task-notice:") && message.id.endsWith(":pill"));
    return { messageId: data.messageId, sessionId: data.sessionId,
      ...(typeof args.title === "string" && args.title.trim() ? { taskTitle: args.title.trim().slice(0, 80) } : {}),
      ...(typeof args.text === "string" && args.text.trim() ? { taskText: args.text.trim() } : {}),
      ...(keepCompleted ? { keepCompleted: true } : {}),
      title: typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 80) : "已安排工作" };
  }
}
/** Explicit dispatch titles belong to receipts, not mutable worker identities. */
export function assistantWorkTitle(link: AssistantWorkLink, summaryTitle?: string, sessionTitle?: string): string {
  return link.taskTitle || summaryTitle || sessionTitle || link.title;
}
/** Compact project/model context for the work pill, omitting details already in the title. */
export function assistantWorkMeta(
  title: string,
  session?: { projectPath?: string; modelId?: string },
): string | undefined {
  if (!session) return;
  const parts: string[] = [];
  const rawPath = session.projectPath?.trim().replace(/[\\/]+$/, "");
  const project = rawPath ? rawPath.split(/[\\/]/).pop()?.trim() : "";
  const lowerTitle = title.toLowerCase();
  if (project && !lowerTitle.includes(project.toLowerCase())) parts.push(project);
  const model = session.modelId?.trim();
  if (model && !lowerTitle.includes(model.toLowerCase())) parts.push(model);
  return parts.length ? parts.join(" · ") : undefined;
}
export function assistantReceiptState(status: NonNullable<SessionCollaborationSummary["result"]>["status"], paused: boolean) {
  return status === "completed" ? (paused ? "paused" : "returned") : status;
}
/** Keep actionable outcomes such as pauses in the conversation. */
export function isHistoricalWork(state: string): state is "returned" | "cancelled" {
  return state === "returned" || state === "cancelled";
}
export function assistantWorkState(summary: SessionCollaborationSummary | undefined, id: string) {
  const receipt = summary?.result?.messageId === id ? summary.result : summary?.recentExchanges.find(row => row.messageId === id);
  if (receipt?.status === "running" && summary?.result?.messageId === id && summary?.status === "waiting_permission") return "waiting_permission";
  if (receipt?.status === "running" && summary?.activity?.state === "retrying" && summary.activity.messageId === id) return "retrying";
  // Transport completion only means the worker returned. This projection has no
  // receipt-bound acceptance/review outcome; prose and current session state are not evidence.
  return receipt ? assistantReceiptState(receipt.status, receipt.taskOutcome?.state === "paused") : "unknown";
}
