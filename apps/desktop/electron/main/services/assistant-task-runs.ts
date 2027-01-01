import { createHash } from "node:crypto";
import type { AssistantTask, TaskLedger, TaskReceipt } from "./assistant-tasks";
import type { TaskLookup } from "./assistant-reads";
import { readOwnedReportReceipt } from "./assistant-progress-report";
import { DESKTOP_ASSISTANT, type AssistantTaskGrant } from "./session-collaboration";

// An index into Host-owned results, not another copy of the worker transcript.
export type RunIndex = {
  taskId: string; occurrence: number; attempt: number; eventIndex: number;
  grantId: string; receipt: TaskReceipt; digest: string;
};
type Client = Parameters<typeof readOwnedReportReceipt>[0];
export type VerifyRuns = (task: AssistantTask, runs: RunIndex[]) => Promise<(string | undefined)[]>;

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function boundedTaskKey(id: string, suffix: string) {
  const candidate = id + suffix;
  return candidate.length <= 80 ? candidate : hash(id).slice(0, 80 - suffix.length) + suffix;
}
export function dispatchKeyFor(id: string, occurrence: number | undefined, attempt: number) {
  return boundedTaskKey(id, occurrence ? `:occ${occurrence}:${attempt}` : `:${attempt}`);
}

export function validateRunIndex(ledger: TaskLedger) {
  if (ledger.completedRuns === undefined) return;
  const invalid = () => Error("Invalid assistant task run index; recovery required");
  if (!Array.isArray(ledger.completedRuns)) throw invalid();
  const tasks = new Map(ledger.tasks.map(task => [task.id, task]));
  const previous = new Map<string, RunIndex>();
  const receipts = new Set<string>();
  const number = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const id = (s: string) => typeof s === "string" && s.length > 0 && s.length <= 256;
  for (const run of ledger.completedRuns) {
    const task = tasks.get(run?.taskId), last = previous.get(run?.taskId);
    if (!task || !number(run.occurrence) || run.occurrence >= (task.occurrence ?? 0) || !number(run.attempt) ||
        !number(run.eventIndex) || task.events[run.eventIndex]?.state !== "scheduled" ||
        (last && (run.occurrence <= last.occurrence || run.eventIndex <= last.eventIndex)) ||
        !id(run.grantId) || !id(run.receipt?.sessionId) || !id(run.receipt?.messageId) || receipts.has(run.receipt.messageId) ||
        typeof run.digest !== "string" || !/^[0-9a-f]{64}$/.test(run.digest)) throw invalid();
    previous.set(task.id, run);
    receipts.add(run.receipt.messageId);
  }
}

export function recordRun(ledger: TaskLedger, task: AssistantTask, grantId: string, summary: string) {
  if (!task.receipt || task.dispatchKey !== dispatchKeyFor(task.id, task.occurrence, task.attempt)) throw Error("Invalid recurring dispatch");
  (ledger.completedRuns ??= []).push({
    taskId: task.id, occurrence: task.occurrence ?? 0, attempt: task.attempt, eventIndex: task.events.length,
    receipt: { sessionId: task.receipt.sessionId, messageId: task.receipt.messageId }, grantId, digest: hash(summary),
  });
}

export async function completedRunPage(ledger: TaskLedger, owner: string, query: TaskLookup, verify?: VerifyRuns) {
  if (!query.taskId || !ledger.completedRuns?.length) return {};
  const task = ledger.tasks.find(row => row.id === query.taskId && row.sourceSessionId === owner);
  if (!task || task.state === "cancelling" || task.state === "cancelled") return {};
  const selected = ledger.completedRuns.filter(run => run.taskId === task.id && (!query.timeline ||
    (run.eventIndex >= query.offset && run.eventIndex < query.offset + query.limit)));
  const runs = query.timeline ? selected : selected.slice(-1);
  if (!runs.length) return {};
  const results = await verify?.(task, runs);
  return { completedRuns: runs.map(({ occurrence, attempt, receipt, digest }, index) => {
    const result = results?.[index];
    if (!result?.trim() || hash(result) !== digest) return { occurrence, attempt, status: "unavailable" };
    return { occurrence, attempt, status: "verified", receipt: { sessionId: receipt.sessionId, messageId: receipt.messageId },
      summary: result.slice(0, 800), ...(result.length > 800 && { truncated: true }) };
  }) };
}

export function matchesTaskGrant(grant: AssistantTaskGrant, id: string, task: AssistantTask, occurrence: number) {
  if (grant.id !== id || grant.pluginId !== DESKTOP_ASSISTANT || grant.sourceSessionId !== task.sourceSessionId ||
      grant.projectPath !== (task.projectPath ?? "")) return false;
  if (grant.taskId === task.id) return true;
  const suffix = /:occ:(0|[1-9]\d*)(?::r:[1-9]\d*)?$/.exec(grant.taskId);
  return !!suffix && Number(suffix[1]) <= occurrence && grant.taskId === boundedTaskKey(task.id, suffix[0]);
}

// A rotated grant can prove a past dispatch, but never grants current access.
export async function verifyTaskRuns(client: Client, task: AssistantTask, runs: RunIndex[], currentId: string,
  stillCurrent: () => boolean, log: (error: unknown) => void) {
  const sessionId = task.sourceSessionId;
  const get = async (grantId: string) => (await client.call<{ grant: AssistantTaskGrant }>(
    "session.collaboration.taskGrant.get", { grantId })).grant;
  const session = async (id: string) => (await client.call<{ session?: { id: string; projectPath?: string } }>(
    "session.get", { id, summaryOnly: true })).session;
  async function authorized() {
    const current = await get(currentId);
    return matchesTaskGrant(current, currentId, task, task.occurrence ?? 0) && current.revokedAt == null &&
      (await session(sessionId))?.id === sessionId &&
      (await client.call<{ isAssistant: boolean }>("session.assistant.is", { sessionId })).isAssistant === true && stillCurrent();
  }
  try {
    if (!await authorized()) return [];
    const results = await Promise.all(runs.map(async run => {
      try {
        const { grantId, receipt } = run;
        if (!matchesTaskGrant(await get(grantId), grantId, task, run.occurrence)) return;
        const { owned } = await client.call<{ owned: boolean }>("session.collaboration.taskGrant.ownsReceipt", {
          grantId, messageId: receipt.messageId, idempotencyKey: dispatchKeyFor(task.id, run.occurrence, run.attempt),
        });
        if (owned !== true) return;
        const worker = await session(receipt.sessionId);
        if (worker?.id !== receipt.sessionId || (worker.projectPath ?? "") !== (task.projectPath ?? "")) return;
        const message = await readOwnedReportReceipt(client, sessionId, receipt);
        if (message.pluginId === DESKTOP_ASSISTANT && message.status === "completed" && message.taskOutcome?.state !== "paused" &&
            typeof message.result === "string") return message.result.slice(0, 8000);
      } catch (error) { log(error); }
    }));
    return await authorized() ? results : [];
  } catch (error) { log(error); return []; }
}
