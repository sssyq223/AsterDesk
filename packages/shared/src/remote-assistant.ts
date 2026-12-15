import Type from "typebox";
import type { AssistantReminder, AssistantReport, AssistantTaskView, AssistantCreateInput } from "./assistant-tasks.js";

const id = Type.String({ minLength: 1, maxLength: 256 });
const revision = Type.Integer({ minimum: 1 });
const text = Type.String({ minLength: 1, maxLength: 2000 });
const dueAt = Type.String({ minLength: 1, maxLength: 64 });
const strict = { additionalProperties: false };
export const RemoteAssistantCommandSchema = Type.Union([
  Type.Object({ action: Type.Literal("open") }, strict),
  Type.Object({ action: Type.Literal("confirm"), id, independentReview: Type.Boolean() }, strict),
  Type.Object({ action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("cancel"), Type.Literal("complete")]), id }, strict),
  Type.Object({ action: Type.Literal("createReminder"), requestId: id, text, dueAt }, strict),
  Type.Object({ action: Type.Literal("updateReminder"), id, revision, text, dueAt }, strict),
  Type.Object({ action: Type.Literal("cancelReminder"), id, revision }, strict),
  Type.Object({ action: Type.Literal("edit"), id, revision, title: Type.String({ minLength: 1, maxLength: 200 }), content: Type.String({ minLength: 1, maxLength: 16000 }) }, strict),
  Type.Object({ action: Type.Literal("archive"), id, revision }, strict),
]);
export type RemoteAssistantCommand = Type.Static<typeof RemoteAssistantCommandSchema>;
export type RemoteAssistantSnapshot = {
  primarySessionId?: string;
  tasks: (Pick<AssistantTaskView, "id" | "title" | "state" | "updatedAt" | "summary" | "reason" | "workSessionId"> & { acceptable: boolean; resumable: boolean })[];
  proposals: Omit<AssistantCreateInput, "sourceSessionId" | "independentReview">[];
  pending: { id: string; title: string }[];
  reports: Pick<AssistantReport, "taskId" | "title" | "state" | "summary" | "reason" | "observedAt">[];
  reminders: Pick<AssistantReminder, "id" | "revision" | "text" | "dueAt" | "state" | "recurrence">[];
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
