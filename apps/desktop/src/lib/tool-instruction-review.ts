/** Presentation only. Runtime and persisted tool outcomes remain unchanged. */
export function instructionReviewRequired(message: {
  toolStatus?: string;
  toolResult?: unknown;
}): boolean {
  if (message.toolStatus !== "error") return false;
  const result = message.toolResult;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const envelope = result as Record<string, unknown>;
  const details = envelope.details ?? envelope;
  return !!details && typeof details === "object" && !Array.isArray(details) &&
    (details as Record<string, unknown>).errorCode === "INSTRUCTIONS_REVIEW_REQUIRED";
}
