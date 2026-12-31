import type { AgentActivity, UiMessage } from "@asterdesk/shared";
import { instructionReviewRequired } from "../../../lib/tool-instruction-review";
import type { AssistantTurnEntry } from "../../../lib/assistant-turns";

export type AssistantRun = {
  turnId?: string;
  turnStartedAt?: number;
  entry?: AssistantTurnEntry;
  activity?: AgentActivity;
  waitingFor?: "confirmation" | "answer";
  startedAt?: number;
};

export function toolIdentifier(message: UiMessage) {
  const name = message.toolName?.trim().replace(/^plugin_pi_session_orchestrator_/, "");
  return name && /^[a-zA-Z0-9_.:-]{1,128}$/.test(name) ? name : undefined;
}

function runningTool(message: UiMessage) {
  return message.toolStatus === "running" && !message.error && !message.isError &&
    message.status !== "aborted" && message.status !== "error";
}

export function toolOutcome(message: UiMessage, live: boolean) {
  if (instructionReviewRequired(message)) return "chat.toolReviewRules";
  if (message.toolStatus === "denied") return "chat.toolDenied";
  if (message.status === "aborted") return "chat.turnStopped";
  if (message.toolStatus === "error" || message.status === "error" || message.error || message.isError) return "chat.toolFailed";
  if (runningTool(message)) return live ? "chat.execCallRunning" : "chat.turnStopped";
  return message.toolStatus === "success" || message.status === "complete" ? "chat.toolCompleted" : undefined;
}

/** Only displayable progress contributes to the quiet clock. Never inspect tool payloads. */
export function assistantProgress({ entry, activity, waitingFor }: AssistantRun) {
  // A search-only frame can have an empty answer placeholder after its activity.
  const tail = entry?.parts.findLast(part => part.kind !== "message" ||
    (part.message.role === "assistant" && Boolean(part.message.content.trim())));
  const items = tail?.kind === "activity" ? tail.items : [];
  const last = items.at(-1);
  const message = tail?.kind === "message" ? tail.message : last?.message;
  const running = items.filter(item => item.kind === "tool" && runningTool(item.message));
  const signal = [activity?.phase, activity?.since, waitingFor, message?.id, message?.thinking?.length,
    message?.content?.length, message?.status, message?.toolStatus, running.map(item => item.message.id + ":" + item.message.content?.length),
    last?.kind === "hostedSearch" && last.round.id, last?.kind === "hostedSearch" && last.round.status].join("|");
  if (waitingFor) return { signal, key: waitingFor === "answer" ? "chat.awaitingReply" : "chat.awaitingConfirmation" };
  if (activity?.phase === "waiting-model" && activity.retryAttempt !== undefined &&
      (!message || Date.parse(message.createdAt) < activity.since)) return { signal, activity };
  if (activity && activity.phase !== "waiting-model" && activity.phase !== "starting") {
    return { signal, activity };
  }
  if (running.length) return { signal, key: "chat.toolBatchRunning", tool: toolIdentifier(running[0].message), count: running.length };
  if (message?.role === "assistant" && message.status === "streaming") {
    if (tail?.kind === "message" && message.content.trim()) return { signal, key: "chat.writingReply" };
    if (last?.kind === "hostedSearch" && last.round.status === "searching") return { signal, key: "chat.webSearching" };
    if (last?.kind === "thinking") return { signal, key: "chat.thinking" };
  }
  return { signal, key: "chat.waitingForModel" };
}
