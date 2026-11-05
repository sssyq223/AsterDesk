import { normalizeChoiceDetails, type AskToolQuestion, type UiMessage } from "@asterdesk/shared";

export type DecisionRecord = {
  request: { requestId: string; questions: AskToolQuestion[] };
  answers: Array<string[] | null> | null;
  status: "answered" | "unanswered" | "interrupted";
};

function object(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Only terminal local question-tool rows are decision receipts, never model prose. */
export function isDecisionMessage(message: UiMessage): boolean {
  return message.role === "tool" && message.toolName === "asktool"
    && message.toolStatus !== "running" && message.status !== "streaming"
    && (message.toolStatus === "success" || message.toolStatus === "error"
      || message.toolStatus === "denied" || message.status === "aborted"
      || message.toolResult != null);
}

function questions(value: unknown): AskToolQuestion[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const result: AskToolQuestion[] = [];
  for (const item of value) {
    const row = object(item);
    if (!row || typeof row.question !== "string" || !row.question.trim()
      || !Array.isArray(row.options) || row.options.length === 0
      || !row.options.every(option => typeof option === "string" && option.trim())
      || (row.multiSelect !== undefined && typeof row.multiSelect !== "boolean")) return null;
    const options = [...row.options] as string[];
    const optionDetails = normalizeChoiceDetails(row.optionDetails, options);
    result.push({ question: row.question, options,
      ...(typeof row.multiSelect === "boolean" ? { multiSelect: row.multiSelect } : {}),
      ...(optionDetails ? { optionDetails } : {}),
    });
  }
  return result;
}

/** Exact persisted data only. Preview fragments are not historical evidence. */
export function readDecisionRecord(message: UiMessage): DecisionRecord | null {
  if (!isDecisionMessage(message) || message.displayTruncated) return null;
  const result = object(message.toolResult ?? message.content);
  const details = object(result?.details);
  const failed = message.toolStatus === "error" || message.toolStatus === "denied"
    || message.status === "error" || message.status === "aborted" || message.isError
    || Boolean(message.error) || result?.isError === true;
  const original = questions(details?.questions)
    ?? (failed ? questions(object(message.toolArgs)?.questions) : null);
  if (!original) return null;
  const request = { requestId: message.toolCallId || message.id, questions: original };
  if (failed) return { request, answers: null, status: "interrupted" };
  const values = details?.answers;
  if (!Array.isArray(values) || values.length !== original.length) return null;
  const answers: Array<string[] | null> = [];
  for (const value of values) {
    if (value === null) { answers.push(null); continue; }
    if (!Array.isArray(value) || value.length === 0
      || !value.every(answer => typeof answer === "string" && answer.trim())) return null;
    answers.push([...value] as string[]);
  }
  // Legacy all-null results also represent abort/disposal: never label them "declined".
  return { request, answers, status: answers.some(answer => answer?.length) ? "answered" : "unanswered" };
}
