import type { UiMessage } from "@asterdesk/shared";
import { toolResultPayload } from "./tool-presentation";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Decode only actual tool output, never arguments or assistant prose. */
export function assistantToolReceipt(message: UiMessage) {
  if (message.displayTruncated || !["AssistantReminder", "AssistantProposeTask"].includes(message.toolName ?? "")) return;
  const payload = toolResultPayload(message);
  if (typeof payload !== "string") return record(payload);
  try { return record(JSON.parse(payload)); } catch { return undefined; }
}

/** A completed lookup is not a registration; success needs a matching receipt. */
export function assistantToolSummary(message: UiMessage) {
  const args = record(message.toolArgs);
  let action: string | undefined;
  if (message.toolName === "AssistantReminder") {
    if (["clock", "count", "list", "get"].includes(String(args?.action))) action = "queryReminder";
    if (args?.action === "create") action = "createReminder";
    if (args?.action === "update") action = "updateReminder";
    if (args?.action === "cancel") action = "cancelReminder";
  } else if (message.toolName === "AssistantProposeTask") {
    if (args?.mode === "wake") {
      if (args.wakeAction === undefined || args.wakeAction === "schedule") action = "wake";
      if (args.wakeAction === "cancel") action = "cancelWake";
      if (args.wakeAction === "pause") action = "pauseWake";
    } else if (args && (args.mode === undefined || args.mode === "execute")) action = "execute";
  }
  const result = assistantToolReceipt(message);
  const completed = !message.error && !message.isError && message.status !== "error" && message.status !== "aborted" &&
    (message.toolStatus === "success" || (!message.toolStatus && message.status === "complete"));
  let receipt: string | undefined;
  const envelope = message.displayTruncated ? undefined : record(message.toolResult);
  // Business failure can arrive in a successfully completed transport call.
  const rejected = result?.status === "rejected" || envelope?.status === "rejected";
  const failed = result?.status === "failed" || result?.ok === false || result?.isError === true ||
    envelope?.status === "failed" || envelope?.ok === false || envelope?.isError === true;
  if (completed && ["AssistantReminder", "AssistantProposeTask"].includes(message.toolName ?? "") && (rejected || failed)) {
    receipt = rejected ? "rejected" : "failed";
  } else if (completed && result) {
    const reminder = record(result.reminder);
    if ((action === "createReminder" || action === "updateReminder") &&
        typeof reminder?.id === "string" && reminder.id && reminder.state === "scheduled") receipt = "registered";
    if (action === "wake" && result.mode === "wake" && result.status === "registered" &&
        typeof result.taskId === "string" && result.taskId) receipt = "registered";
    const executionId = result.taskId ?? result.proposalId;
    if (action === "execute" && (result.mode === undefined || result.mode === "execute") &&
        typeof executionId === "string" && executionId.trim()) {
      if (result.status === "registered" || result.status === "scheduled") receipt = "registered";
      if (result.status === "registering") receipt = "registering";
      if (result.status === "awaiting_user_confirmation") receipt = "awaitingConfirmation";
    }
  }
  return { actionKey: action && `assistantExecutionTools.${action}`, receiptKey: receipt && `assistantExecutionTools.${receipt}` };
}
