import { THINKING_LEVELS, type AssistantReminderRecurrence, type AssistantTaskView } from "@asterdesk/shared";
import { catalogs, resolveLocale } from "@asterdesk/i18n";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { completedRunPage, dispatchKeyFor, recordRun, validateRunIndex, type RunIndex, type VerifyRuns } from "./assistant-task-runs";
import { readTaskStatus, type TaskLookup } from "./assistant-reads";
import { queueTaskChatNotice, validateTaskChatNotices, deliverTaskChatNotices, type PendingTaskChatNotice } from "./assistant-task-notices";
import { nextRecurringDueAt, normalizeRecurrence } from "./assistant-reminders";

/** Overdue scheduled dispatches within 30 min auto catch up; older ones pause for confirmation. */
export const MISSED_SCHEDULE_GRACE_MS = 30 * 60_000;

export type TaskState = "scheduled" | "pending" | "selecting" | "dispatching" | "running" | "retry_wait" | "needs_confirmation" | "paused" | "cancelling" | "completed" | "cancelled";
export type Candidate = { sessionId: string; projectPath: string; summary: string; reusable: boolean };
export type TaskReceipt = { sessionId: string; messageId: string };
export type TaskOutcome = { status: "pending" | "running" | "waiting_user" | "completed" | "failed" | "cancelled" | "interrupted"; summary?: string; retryable?: boolean; grantId?: string };
export type TaskReport = { taskId: string; sourceSessionId: string; title: string; state: TaskState; summary?: string; reason?: string; observedAt: number };
export type TaskChatNotice = { kind: "started" | "missed" | "completed" | "needs_attention"; task: AssistantTask; idempotencyKey: string };
type TickError = { taskId: string; error: string };
export type AssistantTask = AssistantTaskView & { kind?: "session" | "message" | "wake"; wakePrompt?: string };
export type TaskLedger = { version: 1 | 2; tasks: AssistantTask[]; chatNotices?: PendingTaskChatNotice[]; completedRuns?: RunIndex[] };
const LEDGER_VERSION = 2;
// A rearmed schedule can show the last result until the next occurrence starts.
function clearPreviousResult(task: AssistantTask) {
  if (!task.occurrence) return;
  const state = task.state === "paused" ? task.pausedState : task.state;
  if (state !== "scheduled" && state !== "completed" && state !== "cancelled") {
    task.summary = undefined;
  }
}

// Older ledgers persisted the retired review phase and its acceptance wait.
const legacyReviewStates = new Set(["reviewing"]);
function legacyReviewTask(task: AssistantTask) {
  const raw = task as AssistantTask & { phase?: string; independentReview?: boolean; workSummary?: string; reviewSummary?: string };
  const reviewing = raw.phase === "review" || legacyReviewStates.has(task.state);
  const awaitingAcceptance = raw.phase !== "review" && task.state === "needs_confirmation" && !!task.receipt && !task.resumeState && typeof raw.workSummary === "string";
  if (reviewing || awaitingAcceptance) {
    const summary = raw.reviewSummary ?? raw.workSummary ?? task.summary;
    if (summary) task.summary = summary;
    task.state = "completed";
    task.reason = reviewing ? "独立评审阶段已移除，按工作结果结束" : "已收到工作结果";
    task.resumeState = undefined; task.pausedState = undefined; task.pausedReason = undefined;
    task.events = [...(Array.isArray(task.events) ? task.events : []), { at: task.updatedAt, state: "completed", note: task.reason }];
  }
  const legacyFields = raw.phase !== undefined || raw.independentReview !== undefined || raw.workSummary !== undefined || raw.reviewSummary !== undefined;
  delete raw.phase; delete raw.independentReview; delete raw.workSummary; delete raw.reviewSummary;
  return reviewing || awaitingAcceptance || legacyFields;
}
export interface TaskStore { load(): Promise<TaskLedger>; save(ledger: TaskLedger): Promise<void>; }
export interface TaskPorts {
  now(): number;
  getLocale?(): string;
  // Notify once per scheduler pass, including a partially committed pass.
  tickChanged?(): void;
  candidates(task: AssistantTask): Promise<Candidate[]>;
  // Adapter MUST persist this idempotencyKey and return the same receipt on replay.
  dispatch(task: AssistantTask, idempotencyKey: string): Promise<TaskReceipt>;
  verifyRuns?: VerifyRuns;
  outcome(task: AssistantTask, receipt: TaskReceipt): Promise<TaskOutcome>;
  // Delivery MUST be idempotent across process restarts; it cannot require an LLM.
  report(report: TaskReport, idempotencyKey: string): Promise<void>;
  // Idempotent chat append only; failures retry independently of task execution.
  notifyChat?(notice: TaskChatNotice): Promise<void>;
  // Revoke first. Resolve a missing receipt by its original key without dispatch.
  // Return pending until the exact delivery has stopped or is proven absent.
  cancel(task: AssistantTask, receipt?: TaskReceipt): Promise<void | "pending">;
}
// Older ledgers encoded a lost-dispatch cancellation as a retryable decision.
// Only this exact local reason distinguishes it from a normal dispatch failure.
function legacyCancellation(task: AssistantTask) {
  const paused = task.state === "paused";
  if ((paused ? task.pausedState : task.state) !== "needs_confirmation") return false;
  return task.resumeState === "cancelling" || (task.resumeState === "dispatching" && !task.receipt &&
    (paused ? task.pausedReason : task.reason) === "派工结果尚未确认，需先核对派工回执，不能声称已取消");
}
const copy = <T>(value: T): T => structuredClone(value);
function bounded(value: string, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`Invalid ${name}`);
  return value.trim();
}
const states = new Set<TaskState>(["scheduled", "pending", "selecting", "dispatching", "running", "retry_wait", "needs_confirmation", "paused", "cancelling", "completed", "cancelled"]);
export function validateLedger(value: unknown): asserts value is TaskLedger {
  const ledger = value as TaskLedger;
  if (!ledger || !Array.isArray(ledger.tasks) || (ledger.version !== 1 && ledger.version !== LEDGER_VERSION)) throw new Error("Invalid assistant task ledger; refusing to reset it");
  const ids = new Set<string>(), wakeOwners = new Set<string>();
  for (const task of ledger.tasks) {
    if (!task || !task.id || ids.has(task.id) || !(states.has(task.state) || legacyReviewStates.has(task.state)) ||
        !task.sourceSessionId || (task.projectPath !== undefined && (typeof task.projectPath !== "string" || !task.projectPath.trim() || task.projectPath.length > 4096)) || !task.objective || !task.acceptance || !task.dispatchKey ||
        !Number.isFinite(task.createdAt) || !Number.isFinite(task.updatedAt) || !Number.isInteger(task.attempt) || task.attempt < 0 || !Array.isArray(task.events)) {
      throw new Error("Invalid persisted assistant task; refusing to execute it");
    }
    if (task.kind !== undefined && !["session", "message", "wake"].includes(task.kind)) throw new Error("Invalid task kind");
    if (task.kind === "wake" && (task.mode !== "wake" || typeof task.wakePrompt !== "string" || !task.wakePrompt.trim() || task.wakePrompt.length > 4000 || !Number.isFinite(task.startAt) || task.recurrence || task.receipt)) throw new Error("Invalid wake task");
    if (task.mode === "wake" && task.kind !== "wake") throw new Error("Wake task kind is required");
    if (task.kind === "wake" && !["scheduled", "running", "completed", "cancelled"].includes(task.state)) throw new Error("Invalid wake state");
    if (task.kind === "wake" && task.state !== "completed" && task.state !== "cancelled") {
      if (wakeOwners.has(task.sourceSessionId)) throw new Error("Multiple pending wakes for one assistant");
      wakeOwners.add(task.sourceSessionId);
    }
    for (const key of ["startAt", "reportAt", "retryAt", "transportRetryAt", "reportRetryAt"] as const) {
      if (task[key] !== undefined && !Number.isFinite(task[key])) throw new Error(`Invalid task ${key}`);
    }
    if (task.recurrence !== undefined && normalizeRecurrence(task.recurrence) === undefined) throw new Error("Invalid task recurrence");
    if (task.occurrence !== undefined && (!Number.isInteger(task.occurrence) || task.occurrence < 0)) throw new Error("Invalid task occurrence");
    if (task.modelKey !== undefined && (typeof task.modelKey !== "string" || !task.modelKey.trim() || task.modelKey.length > 512)) throw new Error("Invalid task modelKey");
    if (task.thinkingLevel !== undefined && !THINKING_LEVELS.includes(task.thinkingLevel)) throw new Error("Invalid task thinkingLevel");
    if (task.permissionCeiling !== undefined && !["ask", "accept-edits", "auto"].includes(task.permissionCeiling)) throw new Error("Invalid task permissionCeiling");
    if (task.directMessage !== undefined && typeof task.directMessage !== "boolean") throw new Error("Invalid task directMessage");
    if (task.notifiedChatKey !== undefined && (typeof task.notifiedChatKey !== "string" || task.notifiedChatKey.length > 256)) throw new Error("Invalid task notifiedChatKey");
    if (task.initialSessionId !== undefined && task.initialSessionId !== null && (typeof task.initialSessionId !== "string" || !task.initialSessionId.trim() || task.initialSessionId.length > 200)) throw new Error("Invalid initial session selection");
    if (task.receipt && (!task.receipt.sessionId || !task.receipt.messageId)) throw new Error("Invalid task receipt");
    if (task.candidates && (!Array.isArray(task.candidates) || task.candidates.some(row => !row || typeof row.sessionId !== "string" || typeof row.summary !== "string" || typeof row.projectPath !== "string" || typeof row.reusable !== "boolean"))) throw new Error("Invalid session candidates");
    for (const state of [task.resumeState, task.pausedState]) if (state !== undefined && !states.has(state)) throw new Error("Invalid resume state");
    if (task.preparedReport && (task.preparedReport.taskId !== task.id || task.preparedReport.sourceSessionId !== task.sourceSessionId || !states.has(task.preparedReport.state) || !Number.isFinite(task.preparedReport.observedAt))) throw new Error("Invalid prepared report");
    for (const value of [task.transportFailures, task.reportFailures]) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) throw new Error("Invalid retry count");
    }
    ids.add(task.id);
  }
  validateRunIndex(ledger);
  validateTaskChatNotices(ledger.chatNotices, ledger.tasks, task => validateLedger({ version: LEDGER_VERSION, tasks: [task] }));
}
/** One main-process owner only. Never use a renderer path or a model-supplied path. */
export class FileTaskStore implements TaskStore {
  private readonly path: string;
  constructor(path: string) { this.path = path; }
  async load(): Promise<TaskLedger> {
    try {
      const value: unknown = JSON.parse(await readFile(this.path, "utf8"));
      validateLedger(value); return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: LEDGER_VERSION, tasks: [] };
      throw error;
    }
  }
  async save(ledger: TaskLedger): Promise<void> {
    validateLedger(ledger);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(ledger), "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, this.path);
    } finally { await unlink(temporary).catch(() => undefined); }
  }
}

/** No timers, models, transcript reads or authorization shortcuts live in this core.
 * The host adapter supplies trusted provenance, approval decisions and clock ticks. */
export class AssistantTasks {
  private ledger: TaskLedger = { version: LEDGER_VERSION, tasks: [] };
  private ready = false;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly store: TaskStore;
  private readonly ports: TaskPorts;
  constructor(store: TaskStore, ports: TaskPorts) { this.store = store; this.ports = ports; }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action); this.tail = result.catch(() => undefined); return result;
  }
  private async load() {
    if (this.ready) return;
    const ledger = copy(await this.store.load()); validateLedger(ledger);
    const legacy = ledger.tasks.filter(legacyCancellation);
    if (legacy.length) {
      const note = catalogs[resolveLocale(this.ports.getLocale?.())].assistantPanel.taskState.cancelling;
      for (const task of legacy) {
        this.beginCancellation(task, note);
        task.updatedAt = this.ports.now();
      }
    }
    let normalized = legacy.length > 0;
    for (const task of ledger.tasks) if (legacyReviewTask(task)) normalized = true;
    // Keep an untouched v1 ledger byte-equivalent until the next write upgrades it,
    // so restart recovery can still match its durable backup digest.
    if (normalized) { ledger.version = LEDGER_VERSION; await this.store.save(ledger); }
    // Old in-flight rows may still carry a result. Reading alone must not rewrite
    // the ledger, emit events, or alter a prepared report awaiting retry.
    for (const task of ledger.tasks) clearPreviousResult(task);
    this.ledger = ledger; this.ready = true;
  }
  /** Hold the task queue across the Host reset and durable local commit. */
  exclusiveRestart<T>(action: (ledger: TaskLedger, clear: () => Promise<void>) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      // Re-read disk: recovery must not trust a cached pre-reset ledger.
      this.ready = false; await this.load();
      const ledger = this.ledger;
      if (ledger.tasks.some(task => task.state !== "completed" && task.state !== "cancelled")) {
        throw Error("请先在任务与汇报中完成或取消所有未结束任务（包括暂停、待确认及撤销中的任务），再重启助手");
      }
      return action(copy(ledger), async () => {
        const next: TaskLedger = { version: LEDGER_VERSION, tasks: [] };
        await this.store.save(next); this.ledger = next;
      });
    });
  }
  private async update(id: string, change: (task: AssistantTask, ledger: TaskLedger) => void, notice?: (task: AssistantTask) => TaskChatNotice | undefined) {
    const next = copy(this.ledger), task = next.tasks.find(row => row.id === id);
    if (!task) throw new Error("Task not found");
    change(task, next); task.updatedAt = this.ports.now();
    const chatNotice = notice?.(task);
    if (chatNotice && this.ports.notifyChat) queueTaskChatNotice(next, chatNotice);
    next.version = LEDGER_VERSION;
    await this.store.save(next); this.ledger = next; return copy(task);
  }
  private transition(task: AssistantTask, state: TaskState, note: string) {
    task.state = state; task.reason = note.slice(0, 2000);
    clearPreviousResult(task);
    task.events.push({ at: this.ports.now(), state, note: task.reason });
  }
  private beginCancellation(task: AssistantTask, note: string) {
    task.pausedState = undefined; task.pausedReason = undefined; task.resumeState = undefined;
    task.transportFailures = 0; task.transportRetryAt = undefined; task.lastError = undefined;
    this.transition(task, "cancelling", note);
  }
  /** Wake rows share the ledger, but never enter worker dispatch or transport retry. */
  createWake(input: { id: string; sourceSessionId: string; title: string; prompt: string; startAt: number }): Promise<AssistantTask> {
    return this.serial(async () => {
      await this.load();
      const existing = this.ledger.tasks.find(row => row.id === input.id);
      if (existing) {
        if (existing.kind !== "wake" || existing.sourceSessionId !== input.sourceSessionId || existing.title !== input.title || existing.wakePrompt !== input.prompt || existing.startAt !== input.startAt) throw Error("Wake registration idempotency conflict");
        return copy(existing);
      }
      if (!Number.isFinite(input.startAt)) throw Error("Invalid wake startAt");
      const now = this.ports.now(), next = copy(this.ledger);
      for (const row of next.tasks) if (row.kind === "wake" && row.sourceSessionId === input.sourceSessionId && !["completed", "cancelled"].includes(row.state)) {
        this.transition(row, "cancelled", "Superseded wake"); row.updatedAt = now;
      }
      const task: AssistantTask = {
        id: bounded(input.id, "wake id", 80), sourceSessionId: bounded(input.sourceSessionId, "source session", 200),
        kind: "wake", mode: "wake", title: bounded(input.title, "title", 200),
        wakePrompt: bounded(input.prompt, "wake prompt", 4000), objective: input.prompt, acceptance: "Bounded assistant wake",
        startAt: input.startAt, state: "scheduled", attempt: 0, dispatchKey: `wake:${input.id}`,
        createdAt: now, updatedAt: now, events: [{ at: now, state: "scheduled", note: "Wake scheduled" }],
      };
      next.tasks.push(task); next.version = LEDGER_VERSION;
      await this.store.save(next); this.ledger = next; return copy(task);
    });
  }
  updateWake(id: string, state: "running" | "completed" | "cancelled", note: string, failed = false): Promise<AssistantTask> {
    return this.serial(async () => {
      await this.load();
      const task = this.ledger.tasks.find(row => row.id === id);
      if (task?.kind !== "wake") throw Error("Wake not found");
      return this.update(id, row => { this.transition(row, state, note); if (failed) row.lastError = "failed"; });
    });
  }
  async create(input: Pick<AssistantTask, "sourceSessionId" | "projectPath" | "title" | "objective" | "acceptance" | "startAt" | "recurrence" | "modelKey" | "thinkingLevel" | "permissionCeiling" | "directMessage" | "reportAt" | "initialSessionId">, registrationId?: string): Promise<AssistantTask> {
    return this.serial(async () => {
      await this.load();
      const id = registrationId ? bounded(registrationId, "registration id", 80) : randomUUID(), now = this.ports.now();
      const recurrence = input.recurrence !== undefined ? normalizeRecurrence(input.recurrence) : undefined;
      if (input.recurrence !== undefined && !recurrence) throw new Error("Invalid recurrence rule");
      if (recurrence && input.startAt === undefined) throw new Error("Recurrence requires startAt");
      const normalizedProject = input.projectPath !== undefined && input.projectPath !== "" ? bounded(input.projectPath, "project", 4096) : undefined;
      const existing = this.ledger.tasks.find(task => task.id === id);
      if (existing) {

        if ((existing.projectPath ?? undefined) !== normalizedProject) throw new Error("Task registration idempotency conflict");
        if (JSON.stringify(existing.recurrence ?? null) !== JSON.stringify(recurrence ?? null)) throw new Error("Task registration idempotency conflict");
        if ((existing.directMessage ?? false) !== (input.directMessage ?? false)) throw new Error("Task registration idempotency conflict");
        for (const key of ["sourceSessionId", "title", "objective", "acceptance", "startAt", "modelKey", "thinkingLevel", "permissionCeiling", "reportAt", "initialSessionId"] as const) {
          if (existing[key] !== input[key]) throw new Error("Task registration idempotency conflict");
        }
        return copy(existing);
      }
      if (input.startAt !== undefined && (!Number.isFinite(input.startAt) || (input.startAt <= now && !registrationId))) throw new Error("startAt must be a future absolute timestamp");
      if (input.reportAt !== undefined && (!Number.isFinite(input.reportAt) || (input.reportAt < now && !registrationId))) throw new Error("reportAt must be a future absolute timestamp");
      if (input.initialSessionId != null) bounded(input.initialSessionId, "initial session", 200);
      const isScheduled = input.startAt !== undefined && input.startAt > now;
      const initialState: TaskState = isScheduled ? "scheduled" : "pending";
      const initialNote = isScheduled
        ? `已预约${recurrence ? "周期" : "定时"}${input.directMessage ? "消息发送" : "派工"}（${new Date(input.startAt!).toLocaleString()}）`
        : "任务已保存，等待安排工作会话";
      const task: AssistantTask = {
        id, sourceSessionId: bounded(input.sourceSessionId, "source session", 200),
        ...(normalizedProject ? { projectPath: normalizedProject } : {}),
        title: bounded(input.title, "title", 200), objective: bounded(input.objective, "objective", 16000), acceptance: bounded(input.acceptance, "acceptance", 8000),
        ...(input.startAt !== undefined ? { startAt: input.startAt } : {}),
        ...(recurrence ? { recurrence, occurrence: 0 } : {}),
        ...(input.modelKey ? { modelKey: bounded(input.modelKey, "modelKey", 512) } : {}),
        ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
        ...(input.permissionCeiling ? { permissionCeiling: input.permissionCeiling } : {}),
        ...(input.directMessage ? { directMessage: true } : {}),
        ...(input.initialSessionId !== undefined ? { initialSessionId: input.initialSessionId } : {}),
        state: initialState, attempt: 0, dispatchKey: dispatchKeyFor(id, recurrence ? 0 : undefined, 0), createdAt: now, updatedAt: now,
        ...(input.reportAt !== undefined ? { reportAt: input.reportAt } : {}),
        reason: initialNote,
        events: [{ at: now, state: initialState, note: initialNote }],
      };
      const next = copy(this.ledger); next.tasks.push(task); next.version = LEDGER_VERSION;
      await this.store.save(next); this.ledger = next; return copy(task);
    });
  }
  async list(sourceSessionId: string): Promise<AssistantTask[]> {
    return this.serial(async () => { await this.load(); return copy(this.ledger.tasks.filter(task => task.sourceSessionId === sourceSessionId)); });
  }
  /** Main-owned retirement reads every assistant, not only currently registered identities. */
  async listWakeTasks(): Promise<AssistantTask[]> {
    return this.serial(async () => { await this.load(); return copy(this.ledger.tasks.filter(task => task.kind === "wake")); });
  }
  async status(sourceSessionId: string, query: TaskLookup) {
    return this.serial(async () => {
      await this.load();
      const status = readTaskStatus(this.ledger.tasks, sourceSessionId, query, states);
      return { ...status, ...await completedRunPage(this.ledger, sourceSessionId, query, this.ports.verifyRuns) };
    });
  }
  /** Stops new dispatch/retries. An already running worker is not silently interrupted. */
  async pause(sourceSessionId: string, id: string): Promise<AssistantTask> {
    return this.serial(async () => {
      await this.load(); const task = this.ledger.tasks.find(row => row.id === id && row.sourceSessionId === sourceSessionId);
      if (!task) throw new Error("Task not found");
      if (["completed", "cancelled", "cancelling"].includes(task.state)) throw new Error("Task cannot be paused");
      if (task.state === "paused") return copy(task);
      return this.update(id, row => { row.pausedState = row.state; row.pausedReason = row.reason; this.transition(row, "paused", "任务调度已暂停；已运行的工作会话不会被自动中断"); });
    });
  }
  /** Only a trusted user-control adapter may call this. */
  async confirm(sourceSessionId: string, id: string, decision: { action: "resume" | "cancel" | "run_now" | "reschedule"; sessionId?: string; startAt?: number; recurrence?: AssistantReminderRecurrence | null; note: string }): Promise<AssistantTask> {
    return this.serial(async () => {
      await this.load(); const task = this.ledger.tasks.find(row => row.id === id && row.sourceSessionId === sourceSessionId);
      if (!task) throw new Error("Task not found");
      bounded(decision.note, "confirmation note", 2000);
      if (!["resume", "cancel", "run_now", "reschedule"].includes(decision.action)) throw new Error("Unknown confirmation action");
      if (task.state === "completed" || task.state === "cancelled") throw new Error("Task is already terminal");
      if (decision.action === "cancel") {
        // Persist a stop barrier before touching the worker, so a crash cannot re-dispatch.
        if (task.state === "cancelling") return copy(task);
        return this.update(id, row => this.beginCancellation(row, decision.note));
      }
      if (decision.action === "run_now") {
        const canRunNow = task.state === "scheduled" ||
          (task.state === "paused" && task.pausedState === "scheduled") ||
          (task.state === "needs_confirmation" && task.resumeState === "pending" && !task.receipt);
        if (!canRunNow) throw new Error("Task is not waiting for a scheduled start");
        return this.update(id, row => {
          row.pausedState = undefined; row.pausedReason = undefined; row.resumeState = undefined;
          row.transportFailures = 0; row.transportRetryAt = undefined;
          this.transition(row, "pending", decision.note);
        });
      }
      if (decision.action === "reschedule") {
        const canReschedule = task.state === "scheduled" ||
          (task.state === "paused" && task.pausedState === "scheduled") ||
          (task.state === "needs_confirmation" && ((task.resumeState === "pending" && !task.receipt) || Boolean(task.recurrence)));
        if (!canReschedule) throw new Error("Only unstarted scheduled tasks can be rescheduled");
        if (typeof decision.startAt !== "number" || !Number.isFinite(decision.startAt) || decision.startAt <= this.ports.now()) {
          throw new Error("Reschedule time must be in the future");
        }
        const nextStart = decision.startAt;
        const nextRecurrence = decision.recurrence === undefined
          ? undefined
          : decision.recurrence === null
            ? null
            : normalizeRecurrence(decision.recurrence);
        if (decision.recurrence !== undefined && decision.recurrence !== null && !nextRecurrence) {
          throw new Error("Invalid recurrence rule");
        }
        return this.update(id, row => {
          row.startAt = nextStart;
          if (nextRecurrence === null) row.recurrence = undefined;
          else if (nextRecurrence !== undefined) {
            row.recurrence = nextRecurrence;
            if (row.occurrence === undefined) row.occurrence = 0;
          }
          if (row.receipt) {
            const nextOccurrence = (row.occurrence ?? 0) + 1;
            row.occurrence = nextOccurrence;
            row.receipt = undefined;
            row.attempt = 0;
            row.dispatchKey = dispatchKeyFor(row.id, nextOccurrence, 0);
            row.selectedSessionId = undefined;
            row.notifiedChatKey = undefined;
          }
          row.pausedState = undefined; row.pausedReason = undefined; row.resumeState = undefined;
          row.transportFailures = 0; row.transportRetryAt = undefined;
          this.transition(row, "scheduled", `已改期至 ${new Date(nextStart).toLocaleString()}`);
        });
      }
      if (task.state === "paused" && decision.action === "resume") {
        return this.update(id, row => { const state = row.pausedState || "pending"; const reason = row.pausedReason || decision.note; row.pausedState = undefined; row.pausedReason = undefined; this.transition(row, state, reason); });
      }
      if (task.state !== "needs_confirmation") throw new Error("Task is not waiting for confirmation");
      if (task.resumeState) {
        return this.update(id, row => { const state = row.resumeState!; row.resumeState = undefined; row.transportFailures = 0; row.transportRetryAt = undefined; this.transition(row, state, decision.note); });
      }
      if (task.receipt) {
        // Active permission waits (waiting_user) must be resolved in the worker session;
        // only failed or interrupted receipts can be explicitly retried by resuming.
        const waitingApproval = task.resumeState === undefined && task.lastError !== "failed" && task.lastError !== "interrupted";
        if (waitingApproval) throw new Error("Resolve the worker's approval or cancellation before resuming");
        return this.update(id, row => {
          const priorSession = row.receipt?.sessionId;
          row.receipt = undefined;
          row.attempt++;
          row.dispatchKey = dispatchKeyFor(row.id, row.occurrence, row.attempt);
          row.selectedSessionId = decision.sessionId ?? row.selectedSessionId ?? priorSession;
          row.candidates = undefined;
          row.lastError = undefined;
          row.transportFailures = 0; row.transportRetryAt = undefined;
          this.transition(row, "dispatching", decision.note);
        });
      }
      if (decision.sessionId && !task.candidates?.some(row => row.sessionId === decision.sessionId && row.reusable)) throw new Error("Session is not an eligible candidate");
      return this.update(id, row => {
        row.selectedSessionId = decision.sessionId; row.candidates = undefined;
        this.transition(row, "dispatching", decision.note);
      });
    });
  }
  private async run(task: AssistantTask) {
    if (task.state === "cancelling") {
      if (await this.ports.cancel(copy(task), task.receipt) === "pending") return;
      await this.update(task.id, row => this.transition(row, "cancelled", "任务已取消，工作会话保留")); return;
    }
    if (task.state === "scheduled") {
      const due = task.startAt ?? 0;
      const current = this.ports.now();
      if (current < due) return;
      if (current - due > MISSED_SCHEDULE_GRACE_MS) {
        await this.update(task.id, row => {
          row.resumeState = "pending";
          this.transition(row, "needs_confirmation", `已错过预定派工时间（${new Date(due).toLocaleString()}）超过 30 分钟，未自动补跑；可点击「立即派工」或改期`);
        }, row => ({ kind: "missed", task: row, idempotencyKey: `task-notice:${task.id}:missed:${due}` }));
        return;
      }
      task = await this.update(task.id, row => this.transition(row, "pending", "到达预定时间，开始安排派工"));
    }
    if (task.state === "pending" || task.state === "selecting") {
      if (task.state === "pending") task = await this.update(task.id, row => this.transition(row, "selecting", "查找有相关上下文的工作会话"));
      // New registrations carry the user's choice from the first confirmation.
      // Missing means a legacy task: preserve its existing selection barrier.
      if (task.initialSessionId !== undefined && task.initialSessionId === null) {
        // Recurring scheduled tasks reuse their own prior worker session when it is
        // still available and idle, keeping cycle continuity without spawning duplicate
        // sidebar sessions; fall back to spawning fresh if deleted, archived, or busy.
        if (task.recurrence && task.workSessionId) {
          const reusablePrior = (await this.ports.candidates(copy(task))).find(
            row => row.reusable && row.sessionId === task.workSessionId && (task.projectPath ? row.projectPath === task.projectPath : !row.projectPath) && row.sessionId !== task.sourceSessionId,
          );
          await this.update(task.id, row => {
            row.selectedSessionId = reusablePrior?.sessionId;
            row.candidates = undefined;
            this.transition(
              row,
              "dispatching",
              reusablePrior ? "周期派工复用上次工作会话" : "上次周期工作会话不可复用，新建工作会话",
            );
          });
          return;
        }
        await this.update(task.id, row => {
          row.selectedSessionId = undefined; row.candidates = undefined;
          this.transition(row, "dispatching", "按首次确认的选择新建工作会话");
        }); return;
      }
      const candidates = (await this.ports.candidates(copy(task))).filter(
        row => row.reusable
          && (task.projectPath ? row.projectPath === task.projectPath : !row.projectPath)
          && row.sessionId !== task.sourceSessionId
          && (task.initialSessionId === row.sessionId ? true : row.sessionId !== task.workSessionId),
      );
      await this.update(task.id, row => {
        if (task.initialSessionId !== undefined) {
          const selected = candidates.find(candidate => candidate.sessionId === task.initialSessionId);
          row.selectedSessionId = selected?.sessionId;
          row.candidates = selected ? undefined : candidates.slice(0, 20);
          this.transition(row, selected ? "dispatching" : "needs_confirmation", selected ? "按首次确认的选择复用工作会话" : "原选会话已不可复用，请重新选择；未自动改派");
          return;
        }
        // A single same-project session is not proof that its context fits this objective.
        row.candidates = candidates.slice(0, 20).map(candidate => ({ ...candidate, summary: candidate.summary.slice(0, 2000) }));
        this.transition(row, candidates.length ? "needs_confirmation" : "dispatching", candidates.length ? "请确认复用哪个已有会话，或明确新开会话" : "未找到可复用会话，准备新建");
      }); return;
    }
    if (task.state === "retry_wait") {
      if ((task.retryAt ?? Infinity) > this.ports.now()) return;
      task = await this.update(task.id, row => this.transition(row, "dispatching", "到达重试时间"));
    }
    if (task.state === "dispatching") {
      // Intent/key were committed before dispatch. A lost response reuses this key.
      const receipt = await this.ports.dispatch(copy(task), task.dispatchKey);
      if (!receipt?.messageId || !receipt.sessionId) throw new Error("Invalid dispatch receipt");
      if (receipt.sessionId === task.sourceSessionId) throw new Error("Worker cannot be the assistant source session");
      if (task.selectedSessionId && receipt.sessionId !== task.selectedSessionId) throw new Error("Dispatch receipt does not match selected session");
      await this.update(task.id, row => {
        row.receipt = receipt; row.workSessionId = receipt.sessionId;
        this.transition(row, "running", "派工回执已保存");
      }, row => ({
        kind: "started", task: row,
        idempotencyKey: `task-notice:${task.id}:started${row.occurrence ? `:occ${row.occurrence}` : ""}:${row.attempt}`,
      }));
      return;
    }
    if (!["running", "needs_confirmation"].includes(task.state) || !task.receipt || task.resumeState !== undefined) return;
    const outcome = await this.ports.outcome(copy(task), task.receipt);
    if (outcome.status === "pending" || outcome.status === "running") {
      if (task.state === "needs_confirmation") await this.update(task.id, row => this.transition(row, "running", "工作会话已恢复"));
      return;
    }
    // A terminal worker status without a result is not evidence of delivery.
    const summary = typeof outcome.summary === "string" ? outcome.summary.slice(0, 8000) : undefined;
    const occSuffix = task.occurrence ? `:occ${task.occurrence}` : "";
    if (outcome.status === "completed" && summary?.trim()) {
      // Recurring scheduled tasks rearm for the next occurrence instead of terminating.
      const completedReceiptSnapshot = copy(task);
      completedReceiptSnapshot.summary = summary;
      let rearmedRecurring = false;
      await this.update(task.id, (row, ledger) => {
        row.summary = summary;
        if (row.recurrence && row.startAt !== undefined) {
          if (outcome.grantId) recordRun(ledger, row, outcome.grantId, summary);
          const nextStart = nextRecurringDueAt(row.startAt, row.recurrence, this.ports.now());
          const nextOccurrence = (row.occurrence ?? 0) + 1;
          row.occurrence = nextOccurrence;
          row.startAt = nextStart;
          row.receipt = undefined;
          row.attempt = 0;
          row.dispatchKey = dispatchKeyFor(row.id, nextOccurrence, 0);
          row.selectedSessionId = undefined;
          row.notifiedChatKey = undefined;
          row.transportFailures = 0;
          row.transportRetryAt = undefined;
          row.lastError = undefined;
          rearmedRecurring = true;
          this.transition(row, "scheduled", `本次周期派工已完成，已自动安排下一次（${new Date(nextStart).toLocaleString()}）`);
          return;
        }
        this.transition(row, "completed", row.startAt !== undefined ? "定时派工已完成" : "工作会话已结束，任务完成");
      }, row => {
        const completed = rearmedRecurring ? completedReceiptSnapshot : row;
        return { kind: "completed", task: completed, idempotencyKey: `task-notice:${task.id}:completed${occSuffix}:${completed.attempt}` };
      });
      return;
    }
    if (outcome.status === "failed" && outcome.retryable === true && task.attempt < 3) {
      await this.update(task.id, row => {
        row.attempt++; row.retryAt = this.ports.now() + Math.min(30 * 60_000, 60_000 * 2 ** (row.attempt - 1));
        row.receipt = undefined; row.selectedSessionId = task.receipt?.sessionId; row.dispatchKey = dispatchKeyFor(row.id, row.occurrence, row.attempt);
        this.transition(row, "retry_wait", "模型暂时不可用，任务已保存，等待重试");
      }); return;
    }
    if (outcome.status === "cancelled") {
      // Aborting a scheduled worker turn is already reported naturally via Host's
      // completion callback and kept visible on the inline work pill; do not push
      // a stale "needs_confirmation" badge or duplicate canned chat bubble.
      await this.update(task.id, row => {
        if (row.recurrence) {
          const nextStart = nextRecurringDueAt(row.startAt!, row.recurrence, this.ports.now());
          const nextOccurrence = (row.occurrence ?? 0) + 1;
          row.occurrence = nextOccurrence;
          row.startAt = nextStart;
          row.receipt = undefined;
          row.attempt = 0;
          row.dispatchKey = dispatchKeyFor(row.id, nextOccurrence, 0);
          row.selectedSessionId = undefined;
          row.notifiedChatKey = undefined;
          row.transportFailures = 0;
          row.transportRetryAt = undefined;
          row.lastError = undefined;
          this.transition(row, "scheduled", `本次周期派工已取消，已自动安排下一次（${new Date(nextStart).toLocaleString()}）`);
          return;
        }
        this.transition(row, "cancelled", outcome.summary || "定时派工已取消");
      });
      return;
    }
    const reason = outcome.status === "completed"
      ? catalogs[resolveLocale(this.ports.getLocale?.())].sessionCollaboration.missingTaskResult
      : (outcome.summary || (outcome.status === "waiting_user"
        ? "工作会话等待用户确认；不自动批准" : `执行${outcome.status}，需要用户处理`)).slice(0, 2000);
    // A repeated observation of the current receipt must not append another event.
    if (task.state === "needs_confirmation" && task.reason === reason) return;
    await this.update(task.id, row => {
      if (outcome.status === "failed" || outcome.status === "interrupted") {
        row.lastError = outcome.status;
      } else {
        row.lastError = undefined;
      }
      this.transition(row, "needs_confirmation", reason);
    }, row => ({
      kind: "needs_attention", task: row, idempotencyKey: `task-notice:${task.id}:attention${occSuffix}:${row.attempt}:${outcome.status}`,
    }));
  }
  private async advance(task: AssistantTask, errors: TickError[]) {
    const { id } = task;
    try {
      await this.run(task);
      if (task.transportFailures) await this.update(id, row => { row.transportFailures = 0; row.transportRetryAt = undefined; row.lastError = undefined; });
    } catch (error) {
      errors.push({ taskId: id, error: String(error) });
      const errText = String(error);
      let blockedNotice: AssistantTask | undefined;
      await this.update(id, row => {
        if (row.state === "dispatching" && !row.receipt && errText.includes("SESSION_BUSY:")) {
          row.transportFailures = 0; row.transportRetryAt = undefined; row.resumeState = undefined;
          row.lastError = errText.slice(0, 2000); row.selectedSessionId = undefined; row.candidates = [];
          this.transition(row, "needs_confirmation", "原选会话在派工前变忙，未派工；可选择新建会话继续");
          blockedNotice = copy(row);
          return;
        }
        if (row.state === "dispatching" && !row.receipt && (
          errText.includes("PERMISSION_DENIED:") ||
          errText.includes("MODEL_NOT_CONFIGURED:") ||
          errText.includes("LIMIT_EXCEEDED:")
        )) {
          const reason = errText.includes("target permission mode exceeds")
            ? "助手权限已在确认后调整，原任务授权不会自动升级，未派工；请取消后重新确认新任务（或改回原权限后恢复检查）。"
            : errText.includes("MODEL_NOT_CONFIGURED:")
              ? "原定模型当前不可用，未自动回退其他模型，未派工；请检查模型配置后恢复检查，或取消后重选模型。"
              : errText.includes("LIMIT_EXCEEDED:")
                ? "当前并行工作会话或任务派工次数已达上限，未派工；请等待其他任务结束后恢复检查，或取消任务。"
                : "任务授权校验未通过，未派工；请取消后重新确认任务。";
          row.transportFailures = 0; row.transportRetryAt = undefined; row.resumeState = "dispatching";
          row.lastError = errText.slice(0, 2000);
          this.transition(row, "needs_confirmation", reason);
          blockedNotice = copy(row);
          return;
        }
        row.transportFailures = (row.transportFailures || 0) + 1; row.lastError = errText.slice(0, 2000);
        if (row.transportFailures >= 3 && row.state !== "cancelling") {
          row.resumeState = row.state;
          this.transition(row, "needs_confirmation", "连续连接失败，任务已保存，等待确认后重试");
          blockedNotice = copy(row);
        } else {
          row.transportRetryAt = this.ports.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(row.transportFailures - 1, 5));
        }
      }, row => blockedNotice ? {
        kind: "needs_attention", task: row, idempotencyKey: `task-notice:${id}:dispatch-blocked:${row.attempt}:${row.updatedAt}`,
      } : undefined);
    }
  }
  private async reportDue(task: AssistantTask, errors: TickError[]) {
    const { id } = task;
    if (task.reportAt === undefined || task.reported || task.reportAt > this.ports.now() || (task.reportRetryAt ?? 0) > this.ports.now()) return;
    try {
      if (!task.preparedReport) task = await this.update(id, row => {
        row.preparedReport = {
          taskId: row.id, sourceSessionId: row.sourceSessionId, title: row.title, state: row.state,
          summary: row.summary,
          reason: row.reason, observedAt: this.ports.now(),
        };
      });
      await this.ports.report(copy(task.preparedReport!), `${id}:scheduled-report`);
      await this.update(id, row => { row.reported = true; row.reportError = undefined; row.reportRetryAt = undefined; });
    } catch (error) {
      errors.push({ taskId: id, error: String(error) });
      await this.update(id, row => {
        row.reportFailures = (row.reportFailures || 0) + 1; row.reportError = String(error).slice(0, 2000);
        row.reportRetryAt = this.ports.now() + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(row.reportFailures - 1, 5));
      });
    }
  }
  private activeReceipt(task: AssistantTask) {
    if (!task.receipt || !["running", "needs_confirmation", "cancelling"].includes(task.state) ||
        task.resumeState !== undefined || (task.transportRetryAt ?? 0) > this.ports.now()) return;
    return task.receipt;
  }
  activeReceipts(sessionId: string): Promise<TaskReceipt[]> {
    return this.serial(async () => {
      await this.load();
      return this.ledger.tasks.flatMap(task => {
        const receipt = this.activeReceipt(task);
        return receipt?.sessionId === sessionId ? [copy(receipt)] : [];
      });
    });
  }
  settle(receipt: TaskReceipt) { return this.pass(copy(receipt)); }
  tick(mode: "run" | "reports" = "run") { return this.pass(mode); }
  private pass(mode: "run" | "reports" | TaskReceipt) {
    return this.serial(async () => {
      await this.load();
      const errors: TickError[] = [], before = this.ledger;
      try {
        // Events only reconcile their own attempt. The clock owns all new work and reports.
        if (typeof mode !== "string") {
          const task = before.tasks.find(row => {
            const receipt = this.activeReceipt(row);
            return receipt?.sessionId === mode.sessionId && receipt.messageId === mode.messageId;
          });
          if (task) await this.advance(task, errors);
          return { errors };
        }
        // Updates replace the ledger without changing order. Observe existing
        // workers before freezing new evidence, never dispatch just to report.
        for (const [index, task] of before.tasks.entries()) {
          if (task.kind === "wake") continue;
          const runnable = mode === "run" && !["completed", "cancelled", "paused"].includes(task.state) &&
            !(task.state === "needs_confirmation" && task.resumeState !== undefined) && (task.transportRetryAt ?? 0) <= this.ports.now();
          const observeFirst = runnable && task.receipt && !task.preparedReport && task.state !== "cancelling";
          if (observeFirst) await this.advance(task, errors);
          await this.reportDue(this.ledger.tasks[index], errors);
          if (runnable && !observeFirst) await this.advance(this.ledger.tasks[index], errors);
        }
        return { errors };
      } finally {
        try {
          await deliverTaskChatNotices(this.ledger, this.ports.now(), this.ports.notifyChat?.bind(this.ports), async next => {
            await this.store.save(next); this.ledger = next;
          }, errors);
        } finally {
          if (before !== this.ledger) this.ports.tickChanged?.();
        }
      }
    });
  }
}
