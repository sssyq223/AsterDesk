import { contextCompactionMark, type ContextCompactionMark, type ContextCompactionRecord, type UiMessage } from "@asterdesk/shared";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMark(value: unknown): value is ContextCompactionMark {
  return object(value) && typeof value.id === "string" && typeof value.throughMessageId === "string" &&
    typeof value.generation === "number" && typeof value.summaryTokens === "number" &&
    typeof value.summarized === "boolean" && value.summary === undefined &&
    (value.attempt === undefined || typeof value.attempt === "number") &&
    (value.phase === undefined || value.phase === "running" || value.phase === "prepared" || value.phase === "failed" || value.phase === "interrupted");
}

/** The canonical Task can be loaded lazily. Legacy receipts only carry the latest checkpoint. */
export function delegateMarks(task: UiMessage): ContextCompactionMark[] {
  const result = task.toolResult;
  if (!object(result) || !object(result.details)) return [];
  const { delegateCompactions, delegateContext } = result.details;
  const checkpoint = object(delegateContext) && delegateContext.version === 1 ? delegateContext.checkpoint : undefined;
  const details = object(checkpoint) && object(checkpoint.details) ? checkpoint.details : undefined;
  const raw = Array.isArray(delegateCompactions) ? delegateCompactions : details?.previousDelegateMarks;
  const marks = Array.isArray(raw) ? raw.slice(-128).filter(isMark) : [];
  if (object(checkpoint) && typeof checkpoint.id === "string" && typeof checkpoint.throughMessageId === "string" &&
      typeof checkpoint.summary === "string") {
    const latest = contextCompactionMark(checkpoint as ContextCompactionRecord);
    const index = marks.findIndex(mark => mark.id === latest.id);
    if (index < 0) marks.push(latest);
    else marks[index] = latest;
  }
  return marks;
}

/** Resolve child context ids only against that launch's rows, including host-prefixed history. */
export function anchorDelegateMarks(task: UiMessage, rows: UiMessage[], marks: ContextCompactionMark[]) {
  if (!marks.length) return [];
  const call = task.toolCallId || task.id;
  const anchors = new Map<string, string>();
  for (const row of rows) {
    const kind = row.role === "tool" ? "tool" : "assistant";
    const id = row.toolCallId ?? row.id;
    anchors.set(call + ":" + kind + ":" + id, row.id);
    anchors.set(call + ":" + kind + ":" + id.replace(/^[\da-f-]{36}:|^delegate-tool-/i, ""), row.id);
  }
  return marks.map(mark => ({
    ...mark,
    throughMessageId: anchors.get(mark.throughMessageId) ?? "delegate-task-" + task.id,
    firstKeptMessageId: undefined,
  }));
}
