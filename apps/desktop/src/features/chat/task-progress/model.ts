import { latestTaskProgress, parseTaskProgressSnapshots, TASK_PROGRESS_TOOL_NAME, type TaskProgressSnapshot, type UiMessage } from "@asterdesk/shared";
import type { AssistantTurnPart } from "../../../lib/assistant-turns";
import type { AgentTurnResult } from "../../../stores/app-state";

export type ProgressState = TaskProgressSnapshot["status"] | "awaiting" | "interrupted" | "stopped" | "error" | "readOnly";

export function isTerminalProgress(snapshot: TaskProgressSnapshot): boolean {
  return snapshot.status === "completed" || snapshot.status === "cancelled";
}

/** Runtime settlement never completes a task. Only an explicit receipt can. */
export function progressState(
  snapshot: TaskProgressSnapshot,
  running: boolean,
  result?: AgentTurnResult,
  readOnly = false,
  messages: readonly UiMessage[] = [],
  awaiting = false,
): ProgressState {
  if (isTerminalProgress(snapshot)) return snapshot.status;
  if (readOnly) return "readOnly";
  if (awaiting) return "awaiting";
  if (running) return snapshot.status;
  if (result?.errorCode === "TURN_ABORTED") return "stopped";
  if (result?.status === "failed") return "error";
  const lastReply = messages.findLast(message => message.role === "assistant" && !message.parentToolCallId);
  if (lastReply?.status === "aborted") return "stopped";
  if (lastReply?.status === "error" || lastReply?.error) return "error";
  return "interrupted";
}

export function currentProgressStep(snapshot: TaskProgressSnapshot) {
  return snapshot.steps.find(step => step.status === "blocked") ??
    snapshot.steps.find(step => step.status === "in_progress") ??
    snapshot.steps.find(step => step.status === "pending");
}

/** Updating timestamps/reasons must not restart the introductory disclosure. */
export function progressStageKey(snapshot: TaskProgressSnapshot): string {
  return JSON.stringify([snapshot.status, snapshot.steps.map(step => [step.id, step.status])]);
}

function isProgressTool(message: UiMessage): boolean {
  return message.role === "tool" && !message.parentToolCallId && message.toolName === TASK_PROGRESS_TOOL_NAME;
}

/** Keep failures inspectable; successful/pending receipts have a dedicated UI. */
export function withoutProgressTools(parts: readonly AssistantTurnPart[]): AssistantTurnPart[] {
  return parts.flatMap<AssistantTurnPart>(part => {
    if (part.kind !== "activity") return [part];
    const items = part.items.filter(item => item.kind !== "tool" || !isProgressTool(item.message) ||
      !(latestTaskProgress([item.message]) || (item.message.toolStatus === "running" && !item.message.isError)));
    return items.length ? [{ ...part, items }] : [];
  });
}

/** Project stage completion from each task's latest accepted snapshot. */
export function taskProgressSnapshots(parts: readonly AssistantTurnPart[]): TaskProgressSnapshot[] {
  const messages = parts.flatMap(part => part.kind === "activity"
    ? part.items.flatMap(item => item.kind === "tool" ? [item.message] : [])
    : []);
  return latestProgressByTask(messages).map(item => item.snapshot);
}

/** Share receipt validation and task identity between headers and history. */
function latestProgressByTask(messages: readonly UiMessage[]) {
  const latest = new Map<string, { snapshot: TaskProgressSnapshot; messageId: string }>();
  for (const message of messages) {
    if (!isProgressTool(message) || !latestTaskProgress([message])) continue;
    for (const snapshot of parseTaskProgressSnapshots(message.toolResult)) {
      latest.set(snapshot.taskId, { snapshot, messageId: message.id });
    }
  }
  return [...latest.values()];
}

/** One terminal summary for the latest task in the session. */
export function terminalProgressHistory(messages: readonly UiMessage[], currentTaskId: string | undefined) {
  if (!currentTaskId) return [];
  return latestProgressByTask(messages).filter(item =>
    item.snapshot.taskId === currentTaskId && isTerminalProgress(item.snapshot),
  );
}
