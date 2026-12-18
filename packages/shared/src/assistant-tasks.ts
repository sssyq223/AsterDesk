import type { ThinkingLevel } from "./types/models.js";

export type AssistantReportTarget = { sessionId: string; messageId: string };
export type AssistantReminderFrequency = "daily" | "weekly" | "monthly";
export type AssistantReminderRecurrenceRule = {
  frequency: AssistantReminderFrequency;
  /** Repeat every N days/weeks/months (1..=365, default 1). */
  interval?: number;
  /** For weekly schedules: ISO weekdays 1..=7 (1=Mon .. 7=Sun), e.g. [1, 3, 6]. */
  weekdays?: number[];
  /** For monthly schedules: calendar days 1..=31, e.g. [5, 20]. */
  monthDays?: number[];
};
export type AssistantReminderRecurrence = AssistantReminderFrequency | AssistantReminderRecurrenceRule;
export type AssistantReminderInput = { text: string; dueAt: string; reportTarget?: AssistantReportTarget; recurrence?: AssistantReminderRecurrence };
export type AssistantReminder = {
  id: string; sourceSessionId: string; registrationKey: string; requestFingerprint: string; messageId: string;
  reportTarget?: AssistantReportTarget; reportContent?: string; reportObservedAt?: number;
  recurrence?: AssistantReminderRecurrence;
  text: string; dueAt: number; revision: number; state: "scheduled" | "delivering" | "delivered" | "cancelled" | "failed";
  failures: number; retryAt?: number; createdAt: number; updatedAt: number; deliveryStartedAt?: number; deliveredAt?: number;
};
export type AssistantReminderCommand = { action: "list" | "create" | "update" | "cancel"; id?: string; revision?: number; text?: string; dueAt?: string; reportTarget?: AssistantReportTarget; recurrence?: AssistantReminderRecurrence | null };
export type AssistantReminderResult = { userMessage?: string; now: string; timeZone: string; reminder?: AssistantReminder; scheduledFor?: string; reminders: AssistantReminder[] };
export type AssistantTaskState = "scheduled" | "pending" | "selecting" | "dispatching" | "running" | "reviewing" | "retry_wait" | "needs_confirmation" | "paused" | "cancelling" | "completed" | "cancelled";
export type AssistantTaskPhase = "work" | "review";
export type AssistantCandidate = { sessionId: string; projectPath: string; summary: string; reusable: boolean };
export type AssistantReceipt = { sessionId: string; messageId: string };
export type AssistantOutcome = { status: "pending" | "running" | "waiting_user" | "completed" | "failed" | "cancelled" | "interrupted"; summary?: string; retryable?: boolean };
export type AssistantReport = { taskId: string; sourceSessionId: string; title: string; state: AssistantTaskState; summary?: string; reason?: string; observedAt: number };
export type AssistantTaskView = {
  id: string; sourceSessionId: string; projectPath?: string; title: string; objective: string; acceptance: string;
  /** Missing only on previously authorized tasks, which included review. */
  independentReview?: boolean;
  /** Scheduled dispatch timestamp (Unix ms). Present for scheduled tasks even after dispatch begins. */
  startAt?: number;
  /** Optional recurrence rule for repeating scheduled dispatches (daily/weekly/monthly/custom weekdays). */
  recurrence?: AssistantReminderRecurrence;
  /** Zero-based occurrence counter for recurring scheduled dispatches. */
  occurrence?: number;
  /** Frozen provider/model key (providerId/modelId) for newly spawned sessions. */
  modelKey?: string;
  /** Frozen thinking level for newly spawned sessions. */
  thinkingLevel?: ThinkingLevel;
  /** Frozen permission ceiling from the task grant. */
  permissionCeiling?: "ask" | "accept-edits" | "auto";
  /** When true, scheduled dispatch into an existing target session sends `objective` verbatim without a task template. */
  directMessage?: boolean;
  /** Dedup key of the last chat notice pushed to the assistant transcript. */
  notifiedChatKey?: string;
  state: AssistantTaskState; phase: AssistantTaskPhase; createdAt: number; updatedAt: number;
  attempt: number; retryAt?: number; dispatchKey: string; selectedSessionId?: string;
  initialSessionId?: string | null; workSessionId?: string; receipt?: AssistantReceipt; candidates?: AssistantCandidate[];
  summary?: string; workSummary?: string; reviewSummary?: string; reason?: string; reportAt?: number; reported?: boolean;
  resumeState?: AssistantTaskState; transportFailures?: number; transportRetryAt?: number; lastError?: string;
  reportFailures?: number; reportRetryAt?: number; reportError?: string; preparedReport?: AssistantReport;
  pausedState?: AssistantTaskState; pausedReason?: string;
  events: { at: number; state: AssistantTaskState; note: string }[];
};

export type AssistantCreateInput = {
  requestId: string; sourceSessionId: string; projectPath?: string; title: string; objective: string; acceptance: string;
  reportAt?: number; startAt?: number | null; recurrence?: AssistantReminderRecurrence | null;
  modelKey?: string | null; thinkingLevel?: ThinkingLevel | null;
  sessionId?: string | null; independentReview?: boolean; directMessage?: boolean;
};
export type AssistantControlInput = {
  id: string; action: "pause" | "resume" | "complete" | "cancel" | "run_now" | "reschedule";
  sessionId?: string; startAt?: number; recurrence?: AssistantReminderRecurrence | null;
};
export type AssistantSnapshot = {
  reminders?: AssistantReminder[]; available:boolean; primarySessionId?:string; proposals?: (Omit<AssistantCreateInput, "independentReview"> & {createdAt:number;candidates?:AssistantCandidate[]})[]; tasks:AssistantTaskView[]; sessions:{projectPath:string;sessionId:string}[]; pending:{id:string;sourceSessionId:string;title:string;error:string;cancelled?:boolean}[]; reports:(AssistantReport & {key:string})[] };

/** Only a successful receipt for the last authorized phase allows acceptance. */
export function canAcceptAssistantTask(task: AssistantTaskView): boolean {
  if (task.state !== "needs_confirmation" || !task.receipt || task.resumeState) return false;
  return task.independentReview === false
    ? task.phase === "work" && task.receipt.sessionId === task.workSessionId && typeof task.workSummary === "string"
    : task.phase === "review" && task.receipt.sessionId !== task.workSessionId && typeof task.reviewSummary === "string";
}
