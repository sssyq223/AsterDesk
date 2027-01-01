import type {
  ContextCompactionFallback,
  ContextCompactionMark,
  ContextCompactionRecord,
  ContextCompactionProgress,
} from "./types.js";

/** Identity of the durable checkpoint governing the session's next request. */
export function compactionRecordId(session: unknown): string | null {
  if (typeof session !== "object" || session === null) return null;
  const compaction = (session as { compaction?: unknown }).compaction;
  if (typeof compaction !== "object" || compaction === null) return null;
  const id = (compaction as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/**
 * The generation counter rides inside the checkpoint's opaque `details` value:
 * the host persists that field verbatim, so it survives the transcript round
 * trip without a record schema change.
 */
export function checkpointGeneration(details: unknown): number {
  const value = (details as { generation?: unknown } | null | undefined)
    ?.generation;
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : 1;
}

/** Same four-characters-per-token heuristic the runtime uses for estimates. */
export function estimateSummaryTokens(summary: string): number {
  return Math.ceil(summary.length / 4);
}

/**
 * Whether the checkpoint's summary came from the model. The no-summary family
 * stamps `strategy: "fresh_window"` into the same opaque `details` value and
 * fills the summary with a fixed rollover marker instead.
 */
export function checkpointSummarized(details: unknown): boolean {
  const value = (details as { strategy?: unknown } | null | undefined)?.strategy;
  return value !== "fresh_window";
}

/**
 * Whether the checkpoint is the retained-tail recovery written after summary
 * generation failed (ADR 0049). Its `summary` is a carried-forward earlier
 * summary plus a fixed recovery notice, never a fresh model summary.
 */
export function checkpointFallback(
  details: unknown,
): ContextCompactionFallback | undefined {
  const value = (details as { fallback?: unknown } | null | undefined)?.fallback;
  return value === "retained_tail" ? value : undefined;
}

export function contextCompactionMark(
  record: ContextCompactionRecord,
): ContextCompactionMark {
  const fallback = checkpointFallback(record.details);
  const presentation = compactionPresentation(record.details);
  return {
    id: presentation?.id ?? record.id,
    ...((record.details as { manual?: unknown } | null)?.manual === true ? { manual: true as const } : {}),
    ...(presentation ? { contextThroughMessageId: record.throughMessageId } : {}),
    ...(record.summary ? { summary: record.summary } : {}),
    throughMessageId: presentation?.throughMessageId ?? record.throughMessageId,
    ...(!presentation && record.firstKeptMessageId
      ? { firstKeptMessageId: record.firstKeptMessageId }
      : {}),
    generation: checkpointGeneration(record.details),
    summaryTokens: estimateSummaryTokens(record.summary ?? ""),
    summarized: checkpointSummarized(record.details),
    ...(fallback ? { fallback } : {}),
  };
}

export function compactionPresentation(details: unknown): Pick<ContextCompactionProgress, "id" | "throughMessageId"> | undefined {
  const p = (details as { presentation?: Partial<ContextCompactionProgress> } | null)?.presentation;
  return p && typeof p.id === "string" && p.id && typeof p.throughMessageId === "string" && p.throughMessageId
    ? { id: p.id, throughMessageId: p.throughMessageId } : undefined;
}

export function compactionProgressMark(progress: ContextCompactionProgress): ContextCompactionMark {
  return { id: progress.id, throughMessageId: progress.throughMessageId,
    phase: progress.phase, attempt: progress.attempt,
    ...(progress.startedAt !== undefined ? { startedAt: progress.startedAt } : {}),
    ...(progress.phase === "prepared" && progress.preview ? { preview: progress.preview } : {}),
    generation: 0, summaryTokens: 0, summarized: false };
}

/** Completed receipts win over delayed progress snapshots of the same row. */
export function transcriptCompactionMarks(marks: ContextCompactionMark[], progress?: ContextCompactionProgress): ContextCompactionMark[] {
  if (!progress || marks.some(mark => mark.id === progress.id && !mark.phase)) return marks;
  return mergeCompactionMark(marks, compactionProgressMark(progress));
}

function progressPhaseOrder(phase: ContextCompactionProgress["phase"]): number {
  return phase === "running" ? 0 : phase === "prepared" ? 1 : 2;
}

/** Preserve row order and ignore stale progress echoes after preparation, failure or completion. */
export function mergeCompactionMark(marks: ContextCompactionMark[] = [], mark: ContextCompactionMark): ContextCompactionMark[] {
  const identityIndex = marks.findIndex(existing => existing.id === mark.id);
  const index = identityIndex >= 0 ? identityIndex : marks.findIndex(existing =>
    !existing.phase && !mark.phase && existing.throughMessageId === mark.throughMessageId && existing.generation === mark.generation);
  if (index < 0) return [...marks, mark];
  const current = marks[index];
  if (mark.phase && (!current.phase || (current.attempt ?? 0) > (mark.attempt ?? 0) ||
      (current.attempt === mark.attempt && progressPhaseOrder(current.phase) > progressPhaseOrder(mark.phase)))) return marks;
  // A durable prepared echo has no memory-only preview. Keep enrichment only
  // within the exact same attempt; terminal/retry/receipt replacement still wins.
  if (current.phase === "prepared" && mark.phase === "prepared" &&
      current.attempt === mark.attempt && current.preview && !mark.preview) return marks;
  return marks.map((existing, i) => i === index ? mark : existing);
}
