import type { UiMessage } from "@asterdesk/shared";
import type { AssistantTurnPart } from "./assistant-turns";
import { assistantWorkLink, type AssistantWorkLink } from "@asterdesk/chat-ui/assistant-work";
export { isHistoricalWork, assistantWorkLink, assistantWorkMeta, assistantWorkState, assistantWorkTitle, type AssistantWorkLink } from "@asterdesk/chat-ui/assistant-work";

/** Receipt-bound text takes precedence over a mutable (often model-named) worker. */
export function assistantWorkCardTitle(
  link: AssistantWorkLink,
  summaryTitle?: string,
  sessionTitle?: string,
  models: ReadonlyArray<string | undefined> = [],
): string | undefined {
  const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  const text = clean(link.taskTitle || link.taskText || "");
  if (text) {
    const characters = Array.from(text);
    return characters.slice(0, 64).join("") + (characters.length > 64 ? "…" : "");
  }
  return [summaryTitle, sessionTitle, link.title].find(value => {
    const title = value?.trim();
    return title && title !== "已安排工作" && !models.some(model => model && (title === model || title.endsWith(`:${model}`)));
  });
}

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
