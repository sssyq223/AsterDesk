import type { AssistantNaturalFollowUpInput, AssistantNaturalFollowUpSnapshot, AssistantReminder, UiMessage } from "@asterdesk/shared";

type Host = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };
type Ports = {
  sessionId(): string | undefined;
  host(): Host | null | undefined;
  running(): boolean;
  canTick?(): boolean;
  now(): number;
  getLocale?(): string;
  isBusy(sessionId: string): boolean;
  reminders(): Promise<AssistantReminder[]>;
  delivered(sessionId: string, message: UiMessage): void;
  log(error: unknown): void;
};
const revision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseInput(raw: unknown): AssistantNaturalFollowUpInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid natural follow-up input");
  const input = raw as Record<string, unknown>;
  const keys = input.action === "snapshot" ? ["action"] : input.action === "setEnabled"
    ? ["action", "enabled", "expectedRevision"] : ["action", "id", "expectedRevision"];
  if (Object.keys(input).length !== keys.length || !keys.every(key => Object.hasOwn(input, key))) throw Error("Invalid natural follow-up fields");
  if (input.action === "snapshot") return { action: "snapshot" };
  if (!revision(input.expectedRevision)) throw Error("Invalid natural follow-up revision");
  if (input.action === "setEnabled" && typeof input.enabled === "boolean") return { action: input.action, enabled: input.enabled, expectedRevision: input.expectedRevision };
  if ((input.action === "complete" || input.action === "cancel") && typeof input.id === "string" && input.id.trim() === input.id && input.id.length > 0 && input.id.length <= 256) {
    return { action: input.action, id: input.id, expectedRevision: input.expectedRevision };
  }
  throw Error("Invalid natural follow-up action");
}

function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function publicSnapshot(value: AssistantNaturalFollowUpSnapshot, sessionId: string): AssistantNaturalFollowUpSnapshot {
  if (!value || value.sessionId !== sessionId || typeof value.enabled !== "boolean" || !revision(value.revision) ||
      (value.nextCheckAt !== null && !Number.isFinite(value.nextCheckAt)) || !Array.isArray(value.items)) throw Error("Invalid natural follow-up Host snapshot");
  const rate = value.rateLimit;
  if (rate !== undefined && (!rate || rate.dailyLimit !== 1 || rate.minGapMinutes !== 60 ||
      !revision(rate.deliveredToday) || (rate.nextAllowedAt !== null && !Number.isFinite(rate.nextAllowedAt)))) {
    throw Error("Invalid natural follow-up rate limit");
  }
  for (const item of value.items) {
    if ((item.targetDate !== undefined && (typeof item.targetDate !== "string" || !validCalendarDate(item.targetDate))) ||
        (item.windowEndsAt !== undefined && (!Number.isFinite(item.windowEndsAt) || item.windowEndsAt <= item.dueAt)) ||
        (item.timeZone !== undefined && (typeof item.timeZone !== "string" || !item.timeZone.trim() || item.timeZone.length > 128 || /[\u0000-\u001f]/.test(item.timeZone)))) {
      throw Error("Invalid natural follow-up window");
    }
  }
  return { sessionId, enabled: value.enabled, revision: value.revision, nextCheckAt: value.nextCheckAt, items: value.items,
    ...(rate !== undefined && { rateLimit: rate }) };
}
/** Retired compatibility surface. No polling, model call, fixed question, or delivery. */
export function createAssistantNaturalFollowUps(p: Ports) {
  let generation = 0;
  function capture() {
    const sessionId = p.sessionId(), host = p.host(), epoch = generation;
    if (!sessionId || !host || !p.running()) throw Error("Personal assistant natural follow-up unavailable");
    const current = () => p.running() && generation === epoch && p.sessionId() === sessionId && p.host() === host;
    const assertCurrent = () => { if (!current()) throw Error("Stale natural follow-up lifecycle; refresh the panel"); };
    return { sessionId, host, current, assertCurrent };
  }
  async function verify(c: ReturnType<typeof capture>) {
    const identity = await c.host.call<{ isAssistant: boolean }>("session.assistant.is", { sessionId: c.sessionId });
    c.assertCurrent();
    if (identity?.isAssistant !== true) throw Error("Natural follow-ups require the current personal assistant");
    const detail = await c.host.call<{ session?: { id: string; projectPath?: string | null; archivedAt?: string | null } }>("session.get", { id: c.sessionId, summaryOnly: true });
    c.assertCurrent();
    if (detail?.session?.id !== c.sessionId || detail.session.projectPath || detail.session.archivedAt) throw Error("Natural follow-ups require the current projectless personal assistant");
  }
  async function request(raw: unknown): Promise<AssistantNaturalFollowUpSnapshot> {
    const input = parseInput(raw), c = capture();
    if (input.action !== "snapshot" && !(input.action === "setEnabled" && !input.enabled)) throw Error("Legacy natural follow-ups are retired");
    await verify(c);
    const result = input.action === "snapshot"
      ? await c.host.call<AssistantNaturalFollowUpSnapshot>("session.naturalFollowUpSnapshot", { sessionId: c.sessionId })
      : await c.host.call<AssistantNaturalFollowUpSnapshot>("session.setNaturalFollowUpEnabled", { sessionId: c.sessionId, enabled: false, expectedRevision: input.expectedRevision });
    c.assertCurrent();
    return publicSnapshot(result, c.sessionId);
  }
  return {
    request,
    async tick(): Promise<void> {},
    invalidate() { generation++; },
    reminderDelivered() {},
  };
}
