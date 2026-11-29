import type { UiMessage, SessionCollaborationSummary } from "@asterdesk/shared";
import type { AssistantTurnPart } from "./assistant-turns";
export type AssistantWorkLink = { messageId: string; sessionId: string; title: string; taskTitle?: string };

// Bound concurrent receipt reads across inline cards and the orchestration overview
// so long assistant transcripts never saturate the Rust Host's general RPC semaphore.
const MAX_CONCURRENT_COLLABORATION_READS = 3;
let activeCollaborationReads = 0;
const queuedCollaborationReads: Array<() => void> = [];

export function scheduleBoundedCollaborationRead<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeCollaborationReads++;
      Promise.resolve()
        .then(run)
        .then(resolve, reject)
        .finally(() => {
          activeCollaborationReads--;
          const next = queuedCollaborationReads.shift();
          if (next) next();
        });
    };
    if (activeCollaborationReads < MAX_CONCURRENT_COLLABORATION_READS) start();
    else queuedCollaborationReads.push(start);
  });
}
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
export function assistantWorkState(summary: SessionCollaborationSummary | undefined, id: string) {
  const receipt = summary?.result?.messageId === id ? summary.result : summary?.recentExchanges.find(row => row.messageId === id);
  if (receipt?.status === "running" && summary?.result?.messageId === id && summary?.status === "waiting_permission") return "waiting_permission";
  if (receipt?.status === "running" && summary?.activity?.state === "retrying" && summary.activity.messageId === id) return "retrying";
  // Transport completion only means the worker returned. This projection has no
  // receipt-bound acceptance/review outcome; prose and current session state are not evidence.
  if (receipt?.status === "completed") return receipt.taskOutcome?.state === "paused" ? "paused" : "returned";
  return receipt?.status ?? "unknown";
}
/** True when any worker linked from the assistant transcript or durable task snapshot is actively running. */
export function hasRunningAssistantWork(
  messages: UiMessage[] | undefined,
  runningSessions: Record<string, boolean>,
  activeTasks?: ReadonlyArray<{ state: string; receipt?: { sessionId?: string } }>,
): boolean {
  if (activeTasks?.some((task) => task.state === "dispatching" || task.state === "running" || task.state === "reviewing")) {
    return true;
  }
  if (!messages?.length) return false;
  let anyRunning = false;
  for (const id in runningSessions) {
    if (runningSessions[id]) { anyRunning = true; break; }
  }
  if (!anyRunning) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const link = assistantWorkLink(messages[i]);
    if (link && runningSessions[link.sessionId]) return true;
  }
  return false;
}
