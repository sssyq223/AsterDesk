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
/** Offsets in elapsed minutes from delivery (or manual opt-in). */
export type AssistantFollowUpSettings = {
  rounds: 1 | 2;
  firstMinutes: number;
  finalMinutes: number;
  cutoffMinutes: number;
};
export const DEFAULT_FOLLOW_UP_SETTINGS: Readonly<AssistantFollowUpSettings> = Object.freeze({
  rounds: 2, firstMinutes: 30, finalMinutes: 110, cutoffMinutes: 120,
});
export function isFollowUpSettings(value: unknown): value is AssistantFollowUpSettings {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4 ||
    !Object.keys(DEFAULT_FOLLOW_UP_SETTINGS).every(key => Object.hasOwn(value, key))) return false;
  const { rounds, firstMinutes, finalMinutes, cutoffMinutes } = value as AssistantFollowUpSettings;
  return [firstMinutes, finalMinutes, cutoffMinutes].every(n => Number.isInteger(n) && n >= 5 && n <= 720) &&
    (rounds === 1 ? firstMinutes === finalMinutes : rounds === 2 && finalMinutes >= firstMinutes + 5) &&
    cutoffMinutes >= finalMinutes + 5;
}
/** A future scheduled occurrence is the only handle for managing series consent. */
export type AssistantSeriesPolicyView = {
  /** Omitted by legacy hosts that support only fixed timing. */
  settings?: AssistantFollowUpSettings;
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
  rounds?: 1 | 2;
  timeZone?: string;
  status: "active" | "muted" | "finished";
  nextAt: number;
  finalAt: number;
  cutoffAt: number;
  sent: number;
  /** Only round two was reserved after the first slot was missed. */
  skippedFirst?: boolean;
};
/** A delivered occurrence, not a recurring series. Revision zero means no feedback yet. */
export type AssistantReminderCheckIn = {
  configurable?: true;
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
  /** Trusted recurring-series identity, also available when follow-up is disabled. */
  seriesId?: string;
} & (
  | { action: "setReminderCheckIn"; checked: boolean }
  | { action: "setReminderFollowUp"; operation: AssistantFollowUpOperation; settings?: AssistantFollowUpSettings }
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
  /** Missing mode is the backward-compatible executable task mode. */
  mode?: "execute" | "wake";
  wakePrompt?: string;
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
  mode?: "execute" | "wake";
  prompt?: string;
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

export type AssistantWakeFailureReason =
  | "response_error_flag" | "response_deferred" | "response_identity_mismatch" | "response_content_unsupported"
  | "response_truncated" | "response_not_final" | "response_tool_stop_mismatch"
  | "decision_text_missing" | "decision_json_syntax" | "decision_root_invalid" | "decision_field_missing"
  | "decision_extra_fields" | "decision_text_type" | "decision_text_too_long";
export type AssistantWakeStopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

/** Canonical safe diagnostics only; never provider bodies, credentials or reasoning. */
export type AssistantWakeFailure = {
  phase: "initial_request" | "tool_followup";
  request: number;
  code: string;
  status?: number;
  message: string;
  reason?: AssistantWakeFailureReason;
  stopReason?: AssistantWakeStopReason;
  endTurn?: boolean;
  textChars?: number;
};

/** Idle check consent is independent of retired model-scheduled wake settings. */
export type AssistantWakeState = {
  enabled: boolean; paused: boolean; waiting: boolean; silentCount: number;
  revision: number; day: string; timeZone: string; used: number; lastRunAt?: number;
  policy?: "idle-v1"; idleMinutes?: number; intervalMinutes?: number; cycleChecks?: number;
  nextCheckAt?: number;
  lastOutcome?: "sent" | "silent" | "skipped" | "failed" | "interrupted";
  lastOutcomeAt?: number;
  lastFailure?: AssistantWakeFailure;
};
export type AssistantWakeSnapshot = {
  sessionId: string; state: AssistantWakeState; pending: AssistantTaskView | null;
  status?: "disabled" | "paused" | "waiting" | "exhausted" | "daily_limit" | "quiet_hours" | "busy" | "no_owner" | "scheduled";
};
export type AssistantWakeCommand =
  | { kind: "wake.snapshot" }
  | { kind: "wake.configure"; expectedRevision: number; enabled?: boolean; paused?: boolean;
      policy?: "idle-v1"; idleMinutes?: number; intervalMinutes?: number }
  | { kind: "wake.runNow"; expectedRevision: number; confirmed: true };
