import type { AssistantTask, TaskChatNotice, TaskLedger } from "./assistant-tasks";

export type PendingTaskChatNotice = TaskChatNotice & { failures: number; retryAt: number; lastError?: string };

/** Immutable occurrence snapshots live beside the state transition, not in the renderer. */
export function queueTaskChatNotice(ledger: TaskLedger, notice: TaskChatNotice) {
  if (notice.task.startAt === undefined || notice.task.notifiedChatKey === notice.idempotencyKey) return;
  const pending = ledger.chatNotices ??= [];
  if (!pending.some(row => row.idempotencyKey === notice.idempotencyKey)) {
    pending.push({ ...structuredClone(notice), failures: 0, retryAt: 0 });
  }
}

export function validateTaskChatNotices(value: unknown, tasks: AssistantTask[], validateTask: (task: AssistantTask) => void) {
  if (value === undefined) return; // Existing v1/v2 ledgers have no outbox.
  if (!Array.isArray(value)) throw Error("Invalid task chat outbox");
  const keys = new Set<string>();
  for (const notice of value as PendingTaskChatNotice[]) {
    if (!notice || !["started", "missed", "completed", "needs_attention"].includes(notice.kind) ||
        typeof notice.idempotencyKey !== "string" || notice.idempotencyKey.length > 256 ||
        !Number.isInteger(notice.failures) || notice.failures < 0 || !Number.isFinite(notice.retryAt) ||
        (notice.lastError !== undefined && (typeof notice.lastError !== "string" || notice.lastError.length > 2000)) ||
        !notice.task || !tasks.some(task => task.id === notice.task.id && task.sourceSessionId === notice.task.sourceSessionId) ||
        !notice.idempotencyKey.startsWith("task-notice:" + notice.task.id + ":") || keys.has(notice.idempotencyKey)) {
      throw Error("Invalid persisted task chat notice");
    }
    validateTask(notice.task);
    if (notice.task.startAt === undefined) throw Error("Chat notice must belong to a scheduled task");
    keys.add(notice.idempotencyKey);
  }
}

/** Only appends messages: never dispatches, approves or mutates task execution state. */
const MAX_NOTICE_FAILURES = 5;

export async function deliverTaskChatNotices(
  ledger: TaskLedger, now: number, send: ((notice: TaskChatNotice) => Promise<void>) | undefined,
  save: (next: TaskLedger) => Promise<void>, errors: { taskId: string; error: string }[],
) {
  if (!send) return;
  let current = ledger;
  for (const notice of ledger.chatNotices ?? []) {
    if (notice.retryAt > now) continue;
    const task = current.tasks.find(row => row.id === notice.task.id)!;
    const actionable = notice.kind === "missed" || notice.kind === "needs_attention";
    const stale = actionable && (task.state !== "needs_confirmation" || task.startAt !== notice.task.startAt ||
      task.attempt !== notice.task.attempt || task.reason !== notice.task.reason);
    let failure: string | undefined;
    try { if (!stale) await send(structuredClone(notice)); }
    catch (error) { failure = String(error).slice(0, 2000); }
    const next = structuredClone(current);
    if (failure !== undefined) {
      const row = next.chatNotices!.find(row => row.idempotencyKey === notice.idempotencyKey)!;
      row.failures = Math.min(row.failures + 1, 32); row.lastError = failure;
      errors.push({ taskId: notice.task.id, error: failure });
      if (row.failures >= MAX_NOTICE_FAILURES) {
        // Drop permanently failing notices (e.g. retired/deleted session) instead of retrying forever.
        next.chatNotices = next.chatNotices!.filter(item => item.idempotencyKey !== notice.idempotencyKey);
        if (!next.chatNotices.length) delete next.chatNotices;
      } else {
        row.retryAt = now + Math.min(30 * 60_000, 30_000 * 2 ** Math.min(row.failures - 1, 6));
      }
    } else {
      next.chatNotices = next.chatNotices!.filter(row => row.idempotencyKey !== notice.idempotencyKey);
      const task = next.tasks.find(row => row.id === notice.task.id)!;
      if (!stale && task.occurrence === notice.task.occurrence) task.notifiedChatKey = notice.idempotencyKey;
      if (!next.chatNotices.length) delete next.chatNotices;
    }
    // A failed acknowledgement save retains the original stable ID for the next pass.
    await save(next); current = next;
  }
}
