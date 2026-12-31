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
  /** The settled successor was pruned; a repair must not recreate it. */
  successorPruned?: true;
  /** Stable within one owner; never a feedback key or permission to follow up. */
  seriesId?: string;
  id: string; sourceSessionId: string; registrationKey: string; requestFingerprint: string; messageId: string;
  reportTarget?: AssistantReportTarget; reportContent?: string; reportObservedAt?: number;
  recurrence?: AssistantReminderRecurrence;
  text: string; dueAt: number; revision: number; state: "scheduled" | "delivering" | "delivered" | "cancelled" | "failed";
  failures: number; retryAt?: number; createdAt: number; updatedAt: number; deliveryStartedAt?: number; deliveredAt?: number;
};
/** A delivered occurrence, not a recurring series. Revision zero means no feedback yet. */
/** A future scheduled occurrence is the only handle for managing series consent. */
export type AssistantSeriesPolicyView = {
  id: string;
  revision: number;
  policyRevision: number;
  enabled: boolean;
  timeZone: string;
};
export type AssistantSeriesPolicyCommand = AssistantSeriesPolicyView & {
  action: "setReminderSeriesPolicy";
  requestId: string;
};
export type AssistantReminderFollowUp = {
  timeZone?: string;
  status: "active" | "muted" | "finished";
  nextAt: number;
  finalAt: number;
  cutoffAt: number;
  sent: number;
  /** Only round two was reserved after the first slot was missed. */
  skippedFirst?: boolean;
};
export type AssistantReminderCheckIn = {
  /** Absent on older hosts without occurrence skipping. */
  skipped?: boolean;
  followUp?: AssistantReminderFollowUp;
  messageId: string;
  text: string;
  checked: boolean;
  revision: number;
  checkedAt: number;
};
export type AssistantFollowUpOperation = "start" | "mute" | "snooze" | "skip";
export type AssistantCheckInCommand = {
  messageId: string;
  expectedRevision: number;
  requestId: string;
} & (
  | { action: "setReminderCheckIn"; checked: boolean }
  | { action: "setReminderFollowUp"; operation: AssistantFollowUpOperation }
);
export type AssistantCheckInResult = {
  entries: AssistantReminderCheckIn[];
  outcome?: "applied" | "conflict" | "replayed";
};
export type AssistantReminderCommand = { action: "list" | "create" | "update" | "cancel"; id?: string; revision?: number; text?: string; dueAt?: string; reportTarget?: AssistantReportTarget; recurrence?: AssistantReminderRecurrence | null };
export type AssistantReminderResult = { userMessage?: string; now: string; timeZone: string; reminder?: AssistantReminder; scheduledFor?: string; reminders: AssistantReminder[] };
export type AssistantTaskState = "scheduled" | "pending" | "selecting" | "dispatching" | "running" | "retry_wait" | "needs_confirmation" | "paused" | "cancelling" | "completed" | "cancelled";
export type AssistantCandidate = { sessionId: string; projectPath: string; summary: string; reusable: boolean };
export type AssistantReceipt = { sessionId: string; messageId: string };
export type AssistantOutcome = { status: "pending" | "running" | "waiting_user" | "completed" | "failed" | "cancelled" | "interrupted"; summary?: string; retryable?: boolean };
export type AssistantReport = { taskId: string; sourceSessionId: string; title: string; state: AssistantTaskState; summary?: string; reason?: string; observedAt: number };
export type AssistantTaskView = {
  id: string; sourceSessionId: string; projectPath?: string; title: string; objective: string; acceptance: string;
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
  state: AssistantTaskState; createdAt: number; updatedAt: number;
  attempt: number; retryAt?: number; dispatchKey: string; selectedSessionId?: string;
  initialSessionId?: string | null; workSessionId?: string; receipt?: AssistantReceipt; candidates?: AssistantCandidate[];
  summary?: string; reason?: string; reportAt?: number; reported?: boolean;
  resumeState?: AssistantTaskState; transportFailures?: number; transportRetryAt?: number; lastError?: string;
  reportFailures?: number; reportRetryAt?: number; reportError?: string; preparedReport?: AssistantReport;
  pausedState?: AssistantTaskState; pausedReason?: string;
  events: { at: number; state: AssistantTaskState; note: string }[];
};

export type AssistantCreateInput = {
  requestId: string; sourceSessionId: string; projectPath?: string; title: string; objective: string; acceptance: string;
  reportAt?: number; startAt?: number | null; recurrence?: AssistantReminderRecurrence | null;
  modelKey?: string | null; thinkingLevel?: ThinkingLevel | null;
  sessionId?: string | null; directMessage?: boolean;
};
export type AssistantControlInput = {
  id: string; action: "pause" | "resume" | "cancel" | "run_now" | "reschedule";
  sessionId?: string; startAt?: number; recurrence?: AssistantReminderRecurrence | null;
};
export type AssistantSnapshot = {
  reminders?: AssistantReminder[]; available:boolean; primarySessionId?:string; proposals?: (AssistantCreateInput & {createdAt:number;candidates?:AssistantCandidate[]})[]; tasks:AssistantTaskView[]; sessions:{projectPath:string;sessionId:string}[]; pending:{id:string;sourceSessionId:string;title:string;error:string;cancelled?:boolean}[]; reports:(AssistantReport & {key:string})[] };
