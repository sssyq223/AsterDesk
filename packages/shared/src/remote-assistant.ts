import Type from "typebox";
import type { AssistantReminder, AssistantReport, AssistantTaskView, AssistantCreateInput } from "./assistant-tasks.js";

const id = Type.String({ minLength: 1, maxLength: 256 });
const revision = Type.Integer({ minimum: 1 });
const text = Type.String({ minLength: 1, maxLength: 2000 });
const dueAt = Type.String({ minLength: 1, maxLength: 64 });
const strict = { additionalProperties: false };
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
  Type.Object({ action: Type.Literal("reschedule"), id, startAt: Type.Integer({ minimum: 1 }) }, strict),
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
  Type.Object({ action: Type.Literal("edit"), id, revision, title: Type.String({ minLength: 1, maxLength: 200 }), content: Type.String({ minLength: 1, maxLength: 16000 }) }, strict),
  Type.Object({ action: Type.Literal("archive"), id, revision }, strict),
]);
export type RemoteAssistantCommand = Type.Static<typeof RemoteAssistantCommandSchema>;
export type RemoteAssistantCandidate = { sessionId: string; summary: string; reusable: boolean };
export type RemoteAssistantSnapshot = {
  primarySessionId?: string;
  tasks: (Pick<AssistantTaskView, "id" | "title" | "state" | "updatedAt" | "summary" | "reason" | "workSessionId" | "startAt" | "recurrence" | "modelKey" | "thinkingLevel" | "permissionCeiling" | "initialSessionId"> & {
    resumable: boolean;
    canScheduleManage?: boolean;
    candidates?: RemoteAssistantCandidate[];
  })[];
  proposals: (Omit<AssistantCreateInput, "sourceSessionId"> & { candidates?: RemoteAssistantCandidate[] })[];
  pending: { id: string; title: string }[];
  reports: Pick<AssistantReport, "taskId" | "title" | "state" | "summary" | "reason" | "observedAt">[];
  reminders: (Pick<AssistantReminder, "id" | "revision" | "text" | "dueAt" | "state" | "recurrence" | "deliveredAt"> & {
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
  receipts: { messageId: string; sessionId: string; title: string; status: import("./session-collaboration.js").SessionMessageStatus; paused: boolean }[];
};
export type RemoteAssistantAccess = {
  chat?(query: RemoteAssistantChatQuery): Promise<RemoteAssistantChat>;
  snapshot(): Promise<RemoteAssistantSnapshot>;
  profile(offset: number): Promise<{ memories: RemoteProfileEntry[]; total: number }>;
  command(input: RemoteAssistantCommand): Promise<{ sessionId?: string }>;
};
