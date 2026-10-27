import type { SessionMessageOrigin } from "./session-collaboration.js";

/** Presentation only: never change the Host-owned message or model input. */
export function sessionMessageDisplayText(
  content: string,
  origin: SessionMessageOrigin | undefined,
  label: (key: string) => string,
): string {
  if (origin?.kind !== "completion") return content;
  let report: unknown;
  try { report = JSON.parse(content); } catch { return content; }
  if (!report || typeof report !== "object" || Array.isArray(report)) return content;
  const data = report as Record<string, unknown>;
  if (data.sessionId !== origin.sourceSessionId || typeof data.messageId !== "string" || !data.messageId) return content;
  if (origin.replyToMessageId && data.messageId !== origin.replyToMessageId) return content;
  const keys: Record<string, string> = {
    completed: "sessionCollaboration.statusCompleted",
    failed: "sessionCollaboration.statusFailed",
    cancelled: "sessionCollaboration.statusCancelled",
    interrupted: "sessionCollaboration.statusInterrupted",
  };
  const statusKey = typeof data.status === "string" && Object.hasOwn(keys, data.status) ? keys[data.status] : undefined;
  if (!statusKey || (data.result != null && typeof data.result !== "string") || (data.error != null && typeof data.error !== "string")) return content;
  const result = typeof data.result === "string" ? data.result.trim() : "";
  const error = typeof data.error === "string" ? data.error.trim() : "";
  if (data.status === "completed" && !error) return result || label(statusKey);
  return [label(statusKey), error, result].filter(Boolean).join("\n\n");
}

/** UI policy only; never infer collaboration identity from message text. */
export function isUserQueuedPrompt(prompt: { sessionMessageId?: string }): boolean {
  return !prompt.sessionMessageId;
}

/** Shared by desktop AskTool and remote input cards; no transport or UI dependency. */
export function questionAnswerValues(values: readonly string[], customText: string, customSelected: boolean): string[] {
  return [...values, ...(customSelected && customText.trim() ? [customText.trim()] : [])];
}
