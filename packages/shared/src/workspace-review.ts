import type {
  DiffHunk,
  ReviewChange,
  ReviewChangeState,
  ReviewChangeStatus,
} from "./types/workpanel.js";
import type { UiMessage } from "./types/messages.js";

const REVIEW_CHANGE_TOOLS = new Set(["Write", "Edit"]);
const REVIEW_CHANGE_STATUSES = new Set<ReviewChangeStatus>([
  "added",
  "modified",
  "deleted",
]);
const REVIEW_CHANGE_OPERATIONS = new Set(["write", "edit", "delete"]);
const REVIEW_CHANGE_STATES = new Set<ReviewChangeState>([
  "active",
  "rolledBack",
]);

/** Built-in mutation tools may be namespaced by a plugin or transport. Keep
 * the change summary tied to the operation, rather than to one exact label. */
function isMutationToolName(toolName: string | undefined): boolean {
  const normalized = (toolName || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  return REVIEW_CHANGE_TOOLS.has(toolName || "") ||
    normalized.endsWith("edit") ||
    normalized.endsWith("write") ||
    normalized.endsWith("applypatch");
}

export type ReviewChangeEntry = {
  message: UiMessage;
  change: ReviewChange;
};

export type ReviewChangesSummary = {
  changeCount: number;
  activeCount: number;
  rolledBackCount: number;
  additions: number;
  deletions: number;
};

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function toolResultDetails(message: UiMessage): Record<string, unknown> | null {
  return recordValue(recordValue(message.toolResult)?.details);
}

function firstNonNegativeInteger(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = nonNegativeInteger(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Tool adapters do not all wrap edit statistics in the workspace-review
 * envelope. Some return the pair directly, or use the common `stats`/`diff`
 * names. Keep the transcript row driven by explicit numeric metadata while
 * accepting those equivalent result shapes.
 */
function explicitLineCounts(value: unknown): ChangeLineCounts | null {
  const record = recordValue(value);
  if (!record) return null;
  const additions = firstNonNegativeInteger(record, [
    "additions",
    "added",
    "linesAdded",
    "insertions",
  ]);
  const deletions = firstNonNegativeInteger(record, [
    "deletions",
    "deleted",
    "linesDeleted",
    "removals",
  ]);
  return additions !== null || deletions !== null
    ? { additions: additions ?? 0, deletions: deletions ?? 0 }
    : null;
}

/**
 * Read only a complete, host-provided line delta. A partial or binary result
 * must stay unknown; treating missing fields as zero would make the aggregate
 * look like a complete total.
 */
function completeChangeStats(value: unknown): ChangeLineCounts | null {
  const record = recordValue(value);
  if (
    !record ||
    record.version !== 1 ||
    record.complete !== true ||
    record.binary === true
  ) {
    return null;
  }
  const additions = nonNegativeInteger(record.additions);
  const deletions = nonNegativeInteger(record.deletions);
  return additions !== null && deletions !== null &&
    Number.isSafeInteger(additions) && Number.isSafeInteger(deletions)
    ? { additions, deletions }
    : null;
}

function parseHunks(value: unknown): DiffHunk[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((hunk) => {
    const record = recordValue(hunk);
    const header = nonEmptyString(record?.header);
    if (!header || !Array.isArray(record?.lines)) return [];
    const lines: DiffHunk["lines"] = record.lines.flatMap((line) => {
      const lineRecord = recordValue(line);
      const type = lineRecord?.type;
      const text = typeof lineRecord?.text === "string" ? lineRecord.text : null;
      const lineType =
        type === "add" || type === "del" || type === "context" ? type : null;
      if (
        text === null ||
        lineType === null
      ) {
        return [];
      }
      return [{ type: lineType, text }];
    });
    return [{ header, lines }];
  });
}

/**
 * Read the durable change record embedded in one successful tool message.
 * The message owns this evidence; no current Git state is consulted.
 */
export function reviewChangeFromMessage(message: UiMessage): ReviewChange | null {
  if (
    message.role !== "tool" ||
    message.toolStatus !== "success" ||
    !isMutationToolName(message.toolName)
  ) {
    return null;
  }

  const details = toolResultDetails(message);
  if (details?.root !== "workspace") return null;
  const review = recordValue(details.review);
  if (!review || review.version !== 1) return null;

  const snapshotId = nonEmptyString(review.snapshotId);
  const messageId = nonEmptyString(review.messageId);
  const path = nonEmptyString(review.path);
  const operation = review.operation;
  const status = review.status;
  const state = review.state;
  const additions = nonNegativeInteger(review.additions);
  const deletions = nonNegativeInteger(review.deletions);
  if (
    !snapshotId ||
    !messageId ||
    !path ||
    typeof operation !== "string" ||
    !REVIEW_CHANGE_OPERATIONS.has(operation) ||
    typeof status !== "string" ||
    !REVIEW_CHANGE_STATUSES.has(status as ReviewChangeStatus) ||
    typeof state !== "string" ||
    !REVIEW_CHANGE_STATES.has(state as ReviewChangeState) ||
    additions === null ||
    deletions === null
  ) {
    return null;
  }

  const exactStats = review.truncated ? completeChangeStats(details?.changeStats) : null;
  return {
    version: 1,
    snapshotId,
    messageId,
    path,
    operation: operation as ReviewChange["operation"],
    status: status as ReviewChangeStatus,
    state: state as ReviewChangeState,
    additions: exactStats?.additions ?? additions,
    deletions: exactStats?.deletions ?? deletions,
    hunks: parseHunks(review.hunks),
    ...(review.binary === true ? { binary: true } : {}),
    ...(review.truncated === true ? { truncated: true } : {}),
    reversible: review.reversible === true,
  };
}

export type ChangeLineCounts = {
  additions: number;
  deletions: number;
};

/**
 * Read the bounded line counts returned by a successful workspace Write/Edit.
 * Newer messages also carry a durable `review` record; older or non-review
 * sessions only have `details.changeStats`, which is still enough for the
 * compact transcript row.
 */
export function changeLineCountsFromMessage(message: UiMessage): ChangeLineCounts | null {
  if (
    message.role !== "tool" ||
    message.toolStatus !== "success" ||
    !isMutationToolName(message.toolName)
  ) {
    return null;
  }
  const review = reviewChangeFromMessage(message);
  if (review) return { additions: review.additions, deletions: review.deletions };

  const rawResult = recordValue(message.toolResult);
  const details = toolResultDetails(message);
  const directCandidates: unknown[] = [
    details,
    rawResult,
    details?.stats,
    details?.diff,
    details?.changeStats,
    rawResult?.stats,
    rawResult?.diff,
    rawResult?.changeStats,
  ];
  if (Array.isArray(details?.fileChanges)) {
    directCandidates.push(...details.fileChanges);
  }
  if (Array.isArray(rawResult?.fileChanges)) {
    directCandidates.push(...rawResult.fileChanges);
  }
  for (const candidate of directCandidates) {
    const direct = explicitLineCounts(candidate);
    if (direct) return direct;
  }
  if (details?.root !== "workspace") return null;
  const candidates = Array.isArray(details.fileChanges)
    ? details.fileChanges
    : [details];
  let additions = 0;
  let deletions = 0;
  let found = false;
  for (const candidate of candidates) {
    const record = recordValue(candidate);
    if (record?.root && record.root !== "workspace") continue;
    const stats = recordValue(record?.changeStats);
    if (
      stats?.version !== 1 ||
      stats.complete !== true ||
      stats.binary === true ||
      nonNegativeInteger(stats.additions) === null ||
      nonNegativeInteger(stats.deletions) === null
    ) {
      continue;
    }
    additions += stats.additions as number;
    deletions += stats.deletions as number;
    found = true;
  }
  return found ? { additions, deletions } : null;
}

export function reviewChangesFromMessages(
  messages: UiMessage[],
): ReviewChangeEntry[] {
  return messages.flatMap((message) => {
    const change = reviewChangeFromMessage(message);
    return change ? [{ message, change }] : [];
  });
}

export function summarizeReviewChanges(
  changes: ReviewChangeEntry[] | ReviewChange[],
): ReviewChangesSummary {
  return changes.reduce<ReviewChangesSummary>(
    (summary, entry) => {
      const change = "change" in entry ? entry.change : entry;
      summary.changeCount += 1;
      summary.additions += change.additions;
      summary.deletions += change.deletions;
      if (change.state === "rolledBack") summary.rolledBackCount += 1;
      else summary.activeCount += 1;
      return summary;
    },
    {
      changeCount: 0,
      activeCount: 0,
      rolledBackCount: 0,
      additions: 0,
      deletions: 0,
    },
  );
}

/** Update only the persisted message-local review state after a rollback. */
export function withReviewChangeState(
  message: UiMessage,
  state: ReviewChangeState,
): UiMessage {
  const toolResult = recordValue(message.toolResult);
  const details = recordValue(toolResult?.details);
  const review = recordValue(details?.review);
  if (!toolResult || !details || !review) return message;
  return {
    ...message,
    toolResult: {
      ...toolResult,
      details: {
        ...details,
        review: {
          ...review,
          state,
        },
      },
    },
  };
}

export type ReviewFileSummary = {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  hasTextChanges: boolean;
};

/** Loaded session evidence only: cumulative edits, never a Git/net diff.
 * Rollback is terminal: a stale duplicate cannot resurrect that snapshot.
 * Binary records count as files but contribute no invented text line counts.
 */
export function summarizeActiveReviewFiles(
  entries: ReviewChangeEntry[] | ReviewChange[],
) {
  const snapshots = new Map<string, ReviewChange>();
  for (const entry of entries) {
    const change = "change" in entry ? entry.change : entry;
    const key = JSON.stringify([change.snapshotId, change.path]);
    if (snapshots.get(key)?.state !== "rolledBack") {
      snapshots.set(key, change);
    }
  }
  const byPath = new Map<string, ReviewFileSummary>();
  let additions = 0;
  let deletions = 0;
  let hasTextChanges = false;
  let countsIncomplete = false;
  for (const change of snapshots.values()) {
    if (change.state === "rolledBack") continue;
    const file = byPath.get(change.path) ?? {
      path: change.path, additions: 0, deletions: 0,
      binary: false, truncated: false, hasTextChanges: false,
    };
    if (change.binary || change.truncated) {
      file.binary ||= change.binary === true;
      file.truncated ||= change.truncated === true;
      countsIncomplete = true;
    } else {
      file.hasTextChanges = hasTextChanges = true;
      file.additions += change.additions;
      file.deletions += change.deletions;
      additions += change.additions;
      deletions += change.deletions;
    }
    byPath.set(change.path, file);
  }
  return { files: [...byPath.values()], fileCount: byPath.size, additions, deletions, hasTextChanges, countsIncomplete };
}

export type SessionFileSummary = ReviewFileSummary & {
  key: string;
  root: "workspace" | "external";
  countsIncomplete: boolean;
  reviewAvailable: boolean;
};

/** Successful built-in file operations in loaded history. Never infer line
 * counts from a model's prose, byte count, Edit instruction count, or Git. */
export function summarizeSessionFileChanges(messages: UiMessage[], workspacePath?: string) {
  type Evidence = {
    path: string; root: "workspace" | "external"; additions: number; deletions: number;
    complete: boolean; binary: boolean; truncated: boolean; reviewAvailable: boolean; rolledBack: boolean;
  };
  const records = new Map<string, Evidence>();
  for (const message of messages) {
    if (message.role !== "tool" || message.toolStatus !== "success" || !isMutationToolName(message.toolName)) continue;
    const details = toolResultDetails(message);
    if (!details) continue;
    const review = reviewChangeFromMessage(message);
    // Multi-path moves cannot be represented by the old single-path snapshot.
    if (review && !Array.isArray(details.fileChanges)) {
      const stats = recordValue(details.changeStats);
      const exactStats = completeChangeStats(stats);
      const recovered = review.truncated && exactStats;
      const key = JSON.stringify(["review", review.snapshotId, review.path]);
      if (!records.get(key)?.rolledBack) records.set(key, {
        path: review.path, root: "workspace",
        additions: recovered ? exactStats!.additions : review.additions,
        deletions: recovered ? exactStats!.deletions : review.deletions,
        complete: !review.binary && (!review.truncated || !!recovered), binary: !!review.binary, truncated: !!review.truncated && !recovered,
        reviewAvailable: true, rolledBack: review.state === "rolledBack",
      });
      continue;
    }
    if (review?.state === "rolledBack") continue;
    const changes = Array.isArray(details.fileChanges) ? details.fileChanges : [details];
    for (const value of changes) {
      const change = recordValue(value);
      const root = change?.root;
      const path = nonEmptyString(change?.path);
      if (!path || (root !== "workspace" && root !== "external")) continue;
      const stats = recordValue(change?.changeStats);
      const additions = nonNegativeInteger(stats?.additions);
      const deletions = nonNegativeInteger(stats?.deletions);
      const complete = stats?.version === 1 && stats.complete === true && stats.binary !== true &&
        additions !== null && deletions !== null && Number.isSafeInteger(additions) && Number.isSafeInteger(deletions);
      records.set(JSON.stringify(["tool", message.id, root, path]), {
        path, root, additions: complete ? additions! : 0, deletions: complete ? deletions! : 0,
        complete, binary: stats?.binary === true, truncated: false, reviewAvailable: false, rolledBack: false,
      });
    }
  }
  const byPath = new Map<string, SessionFileSummary>();
  let additions = 0, deletions = 0, hasTextChanges = false, countsIncomplete = false, hasReview = false;
  for (const change of records.values()) {
    if (change.rolledBack) continue;
    let normalized = change.path.replace(/\\/g, "/");
    if (/^(?:[a-z]:[\\/]|\\\\)/i.test(change.path) || (change.root === "workspace" && /^(?:[a-z]:[\\/]|\\\\)/i.test(workspacePath || ""))) normalized = normalized.toLowerCase();
    const key = JSON.stringify([change.root, normalized]);
    const file = byPath.get(key) ?? {
      key, path: change.path, root: change.root, additions: 0, deletions: 0, binary: false,
      truncated: false, hasTextChanges: false, countsIncomplete: false, reviewAvailable: false,
    };
    file.reviewAvailable ||= change.reviewAvailable;
    hasReview ||= change.reviewAvailable;
    file.binary ||= change.binary;
    file.truncated ||= change.truncated;
    if (!change.complete) file.countsIncomplete = countsIncomplete = true;
    else {
      file.hasTextChanges = hasTextChanges = true;
      file.additions += change.additions; additions += change.additions;
      file.deletions += change.deletions; deletions += change.deletions;
    }
    // Keep the latest operation order as well as the accumulated file totals.
    byPath.delete(key);
    byPath.set(key, file);
  }
  return { files: [...byPath.values()], fileCount: byPath.size, additions, deletions, hasTextChanges, countsIncomplete, hasReview };
}
