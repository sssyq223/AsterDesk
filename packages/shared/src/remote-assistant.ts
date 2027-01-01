import Type from "typebox";
import { isFollowUpSettings } from "./assistant-tasks.js";
import type { AssistantSeriesPolicyView, AssistantReminderCheckIn, AssistantReminder, AssistantReport, AssistantTaskView, AssistantCreateInput } from "./assistant-tasks.js";

const id = Type.String({ minLength: 1, maxLength: 256 });
const revision = Type.Integer({ minimum: 1 });
const text = Type.String({ minLength: 1, maxLength: 2000 });
const dueAt = Type.String({ minLength: 1, maxLength: 64 });
const strict = { additionalProperties: false };
const minutes = Type.Integer({ minimum: 5, maximum: 720 });
const settings = Type.Refine(Type.Object({
  rounds: Type.Union([Type.Literal(1), Type.Literal(2)]), firstMinutes: minutes, finalMinutes: minutes, cutoffMinutes: minutes,
}, strict), isFollowUpSettings);
const feedbackIdentity = {
  messageId: Type.String({ pattern: "^assistant-reminder:[a-zA-Z0-9-]+$", maxLength: 256 }),
  requestId: Type.String({ pattern: "^[a-zA-Z0-9_-]+$", minLength: 1, maxLength: 256 }),
  expectedRevision: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
};
const frequency = Type.Union([Type.Literal("daily"), Type.Literal("weekly"), Type.Literal("monthly")]);
const recurrence = Type.Union([
  frequency,
  Type.Object({
    frequency,
    interval: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
    weekdays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7, uniqueItems: true })),
    monthDays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 31 }), { minItems: 1, maxItems: 31, uniqueItems: true })),
  }, strict),
]);
const thinkingLevel = Type.Union([
  Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"),
  Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"),
]);
const sessionThinkingLevel = Type.Union([thinkingLevel, Type.Literal("omit")]);
const assistantPermissionMode = Type.Union([
  Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("inherit"),
]);
const memoryScope = Type.Union([
  Type.Literal("daily"), Type.Literal("project"), Type.Literal("session"), Type.Literal("global"),
]);
const dayString = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const profileSection = Type.Union([
  Type.Literal("work_learning"),
  Type.Literal("personal"),
  Type.Literal("stable_preferences"),
  Type.Literal("current_focus"),
  Type.Literal("recent_activity"),
]);
export const RemoteAssistantCommandSchema = Type.Union([
  Type.Object({ action: Type.Literal("open") }, strict),
  Type.Object({
    action: Type.Literal("confirm"),
    id,
    sessionId: Type.Optional(Type.Union([id, Type.Null()])),
    startAt: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    modelKey: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 256 }), Type.Null()])),
    thinkingLevel: Type.Optional(Type.Union([thinkingLevel, Type.Null()])),
  }, strict),
  Type.Object({ action: Type.Union([Type.Literal("pause"), Type.Literal("cancel"), Type.Literal("run_now")]), id }, strict),
  Type.Object({ action: Type.Literal("resume"), id, sessionId: Type.Optional(id) }, strict),
  Type.Object({ action: Type.Literal("reschedule"), id, startAt: Type.Integer({ minimum: 1 }), recurrence: Type.Optional(Type.Union([recurrence, Type.Null()])) }, strict),
  Type.Object({ action: Type.Literal("createReminder"), requestId: id, text, dueAt, recurrence: Type.Optional(recurrence) }, strict),
  Type.Object({
    action: Type.Literal("updateReminder"),
    id,
    revision,
    text: Type.Optional(text),
    dueAt,
    recurrence: Type.Optional(Type.Union([recurrence, Type.Null()])),
  }, strict),
  Type.Object({ action: Type.Literal("cancelReminder"), id, revision }, strict),
  Type.Object({
    action: Type.Literal("setReminderSeriesPolicy"), id, revision,
    requestId: feedbackIdentity.requestId, policyRevision: feedbackIdentity.expectedRevision,
    enabled: Type.Literal(true), timeZone: Type.String({ minLength: 1, maxLength: 128 }), settings: Type.Optional(settings),
  }, strict),
  Type.Object({
    action: Type.Literal("setReminderSeriesPolicy"), id, revision,
    requestId: feedbackIdentity.requestId, policyRevision: feedbackIdentity.expectedRevision,
    enabled: Type.Literal(false), timeZone: Type.String({ minLength: 1, maxLength: 128 }),
  }, strict),
  Type.Object({
    action: Type.Literal("setReminderFollowUp"),
    ...feedbackIdentity,
    operation: Type.Literal("start"), settings: Type.Optional(settings),
  }, strict),
  Type.Object({
    action: Type.Literal("setReminderFollowUp"),
    ...feedbackIdentity,
    operation: Type.Union([Type.Literal("mute"), Type.Literal("snooze"), Type.Literal("skip")]),
  }, strict),
  Type.Object({
    action: Type.Literal("setReminderCheckIn"),
    ...feedbackIdentity,
    checked: Type.Boolean(),
  }, strict),
  Type.Object({ action: Type.Literal("edit"), id, revision, title: Type.String({ minLength: 1, maxLength: 200 }), content: Type.String({ minLength: 1, maxLength: 16000 }) }, strict),
  Type.Object({ action: Type.Literal("archive"), id, revision }, strict),
  Type.Object({
    action: Type.Literal("saveProfileDocument"),
    expectedVersionId: Type.Union([id, Type.Null()]),
    sections: Type.Array(Type.Object({
      section: profileSection,
      content: Type.String({ maxLength: 20000 }),
    }, strict), { minItems: 1, maxItems: 5 }),
  }, strict),
  Type.Object({ action: Type.Literal("forgetMemory"), id, scope: memoryScope, date: Type.Optional(dayString) }, strict),
  Type.Object({ action: Type.Literal("restoreMemory"), id, scope: memoryScope, date: Type.Optional(dayString) }, strict),
  Type.Object({
    action: Type.Literal("savePersona"),
    assistantPersona: Type.String({ maxLength: 8000 }),
    assistantTimeAwareness: Type.Boolean(),
    assistantName: Type.String({ maxLength: 80 }),
  }, strict),
  Type.Object({
    action: Type.Literal("saveConfig"),
    providerId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    thinkingLevel: Type.Optional(sessionThinkingLevel),
    permissionMode: Type.Optional(assistantPermissionMode),
    consentAuto: Type.Optional(Type.Boolean()),
  }, strict),
]);
export type RemoteAssistantCommand = Type.Static<typeof RemoteAssistantCommandSchema>;
export type RemoteProfileSection = Type.Static<typeof profileSection>;
export type RemoteProfileSectionContent = { section: RemoteProfileSection; content: string };
export type RemoteProfileVersion = { id: string; major: number; minor: number; createdAt: number; day?: string | null; source: "compaction" | "manual" | "daily" };
export type RemoteProfileDocument = RemoteProfileVersion & { sections: RemoteProfileSectionContent[] };
export type RemoteProfileDocumentState = {
  versions: RemoteProfileVersion[];
  currentVersionId: string | null;
  document: RemoteProfileDocument | null;
};
export type RemoteAssistantCandidate = { sessionId: string; summary: string; reusable: boolean };
export type RemoteAssistantSettings = {
  assistantName: string;
  assistantPersona: string;
  assistantTimeAwareness: boolean;
  session?: {
    id: string;
    providerId?: string;
    modelId?: string;
    thinkingLevel: string;
    permissionMode: "ask" | "accept-edits" | "auto" | "inherit";
    isRunning: boolean;
  };
};
export type RemoteAssistantSnapshot = {
  timeZone?: string;
  reminderCheckIns?: Array<AssistantReminderCheckIn & { seriesId?: string }>;
  reminderSeriesPolicies?: AssistantSeriesPolicyView[];
  primarySessionId?: string;
  tasks: (Pick<AssistantTaskView, "id" | "title" | "state" | "updatedAt" | "summary" | "reason" | "workSessionId" | "startAt" | "recurrence" | "modelKey" | "thinkingLevel" | "permissionCeiling" | "initialSessionId"> & {
    resumable: boolean;
    canScheduleManage?: boolean;
    candidates?: RemoteAssistantCandidate[];
  })[];
  proposals: (Omit<AssistantCreateInput, "sourceSessionId"> & { candidates?: RemoteAssistantCandidate[] })[];
  pending: { id: string; title: string; error?: string }[];
  reports: Pick<AssistantReport, "taskId" | "title" | "state" | "summary" | "reason" | "observedAt">[];
  reminders: (Pick<AssistantReminder, "id" | "revision" | "text" | "dueAt" | "state" | "recurrence" | "deliveredAt"> & Partial<Pick<AssistantReminder, "seriesId" | "messageId">> & {
    reportTarget?: boolean;
    payloadLocked?: boolean;
  })[];
};
export type RemoteProfileEntry = { id: string; revision: number; title: string; content: string };
export const RemoteAssistantChatSchema = Type.Object({
  sessionId: id,
  messageIds: Type.Array(id, { maxItems: 16, uniqueItems: true }),
}, strict);
export type RemoteAssistantChatQuery = Type.Static<typeof RemoteAssistantChatSchema>;
export type RemoteAssistantChat = {
  proposals: (RemoteAssistantSnapshot["proposals"][number] & { createdAt: number })[];
  receipts: { messageId: string; sessionId: string; title: string; status: import("./session-collaboration.js").SessionMessageStatus; paused: boolean; waitingPermission?: boolean; retrying?: boolean }[];
};
export type RemoteAssistantAccess = {
  chat?(query: RemoteAssistantChatQuery): Promise<RemoteAssistantChat>;
  settings?(): Promise<RemoteAssistantSettings>;
  snapshot(): Promise<RemoteAssistantSnapshot>;
  profile(offset: number, versionId?: string): Promise<{ memories: RemoteProfileEntry[]; total: number; profile?: RemoteProfileDocumentState }>;
  command(input: RemoteAssistantCommand): Promise<{ sessionId?: string }>;
};
