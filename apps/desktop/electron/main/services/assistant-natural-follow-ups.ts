import type { AssistantNaturalFollowUpInput, AssistantNaturalFollowUpSnapshot, AssistantReminder, UiMessage } from "@asterdesk/shared";
import { naturalFollowUpQuestion } from "./assistant-natural-follow-up-text";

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
const POLL_MS = 30_000;
const REMINDER_SLOT_MS = 5 * 60_000;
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
const daytime = (now: number) => { const hour = new Date(now).getHours(); return hour >= 8 && hour < 22; };

/** No timer, model, local ledger or notification. Controller owns serialization and lifetime. */
export function createAssistantNaturalFollowUps(p: Ports) {
  let generation = 0, inFlight = false, wakeAt = 0;
  let lastHost: Host | null | undefined, lastOwner: string | undefined;
  let lastReminderAt = -Infinity;
  const invalidate = () => { generation++; wakeAt = 0; };
  const reminderDelivered = () => { lastReminderAt = p.now(); };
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
    await verify(c);
    const result = input.action === "snapshot"
      ? await c.host.call<AssistantNaturalFollowUpSnapshot>("session.naturalFollowUpSnapshot", { sessionId: c.sessionId })
      : input.action === "setEnabled"
      ? await c.host.call<AssistantNaturalFollowUpSnapshot>("session.setNaturalFollowUpEnabled", { sessionId: c.sessionId, enabled: input.enabled, expectedRevision: input.expectedRevision })
      : await c.host.call<AssistantNaturalFollowUpSnapshot>("session.actNaturalFollowUp", { sessionId: c.sessionId, id: input.id, operation: input.action, expectedRevision: input.expectedRevision });
    c.assertCurrent();
    wakeAt = 0;
    return publicSnapshot(result, c.sessionId);
  }
  async function reminderOwnsSlot(c: ReturnType<typeof capture>) {
    if (p.now() - lastReminderAt <= REMINDER_SLOT_MS) return true;
    const rows = await p.reminders();
    c.assertCurrent();
    const now = p.now();
    if (rows.some(row => row.sourceSessionId === c.sessionId && (row.state === "delivering" ||
      (row.state === "scheduled" && row.dueAt <= now + REMINDER_SLOT_MS) ||
      (row.state === "delivered" && typeof row.deliveredAt === "number" && Math.abs(row.deliveredAt - now) <= REMINDER_SLOT_MS)))) return true;
    if (!rows.some(row => row.state === "delivered" && !row.reportTarget)) return false;
    const feedback = await c.host.call<{ entries: { followUp?: { status: string; nextAt: number; cutoffAt: number } }[] }>("assistant.reminderCheckIns", { sessionId: c.sessionId });
    c.assertCurrent();
    return feedback.entries.some(entry => entry.followUp?.status === "active" && entry.followUp.nextAt <= p.now() + REMINDER_SLOT_MS && entry.followUp.cutoffAt > p.now());
  }
  async function tick() {
    if (inFlight || !p.running() || p.canTick?.() === false || !p.sessionId()) return;
    const owner = p.sessionId(), host = p.host();
    if (owner === lastOwner && host === lastHost && p.now() < wakeAt) return;
    lastOwner = owner; lastHost = host; wakeAt = p.now() + POLL_MS;
    inFlight = true;
    try {
      const c = capture();
      const eligible = () => c.current() && p.canTick?.() !== false && daytime(p.now()) && !p.isBusy(c.sessionId);
      if (!eligible()) return;
      await verify(c);
      if (!eligible()) return;
      const snapshot = publicSnapshot(await c.host.call<AssistantNaturalFollowUpSnapshot>("session.naturalFollowUpSnapshot", { sessionId: c.sessionId }), c.sessionId);
      if (!eligible() || !snapshot.enabled) return;
      // Host retires expired slots; old entries must not freeze later input processing.
      if (await reminderOwnsSlot(c) || !eligible()) return;
      const live = await c.host.call<{ status: string }>("session.collaboration.status", { sessionId: c.sessionId });
      if (!eligible() || !["idle", "completed", "failed", "cancelled"].includes(live.status)) return;
      const questionText = naturalFollowUpQuestion(p.getLocale?.());
      const result = await c.host.call<AssistantNaturalFollowUpSnapshot & { messages: UiMessage[] }>("session.tickNaturalFollowUps", { sessionId: c.sessionId, questionText });
      if (!eligible()) return;
      publicSnapshot(result, c.sessionId);
      if (!Array.isArray(result.messages) || result.messages.length > 1 || result.messages.some(message =>
        message.role !== "assistant" || message.status !== "complete" || message.content !== questionText)) throw Error("Invalid natural follow-up Host messages");
      for (const message of result.messages) p.delivered(c.sessionId, message);
    } catch (error) {
      // Bounded retry on the same Host, immediate recovery when its identity changes.
      p.log(error);
    } finally { inFlight = false; }
  }
  return { request, tick, invalidate, reminderDelivered };
}
