import { randomUUID } from "node:crypto";
import { DEFAULT_FOLLOW_UP_SETTINGS, isFollowUpSettings, type AssistantFollowUpSettings, type AssistantReminderCheckIn, type AssistantSeriesPolicyView } from "@asterdesk/shared";
import { hasReminderSuccessor, type AssistantReminder } from "./assistant-reminders";
import type { FeedbackPorts } from "./assistant-check-ins";

type Policy = { seriesId: string; enabled: boolean; revision: number; fromDueAt: number; timeZone: string; settings?: AssistantFollowUpSettings };
type Result = { outcome: "applied" | "conflict" | "replayed" };
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const scheduled = (row: AssistantReminder) => row.state === "scheduled" && row.recurrence && row.seriesId && !row.reportTarget;

const canEnable = (row: AssistantReminder, now: number) => row.dueAt > now && row.deliveryStartedAt === undefined;

/** All callers run on the controller's serial lane. Never accept a series identity from a client. */
async function authority(p: FeedbackPorts) {
  const { sessionId } = p;
  const host = p.host();
  await p.verify(sessionId);
  function current() {
    if (host !== p.host()) throw Error("Reminder Host changed");
  }
  current();
  const { policies, configurable } = await host.call<{ policies: Policy[]; configurable?: true }>("assistant.reminderSeriesPolicies", { sessionId });
  current();
  const bySeries = new Map(policies.map(policy => [policy.seriesId, policy]));
  async function set(seriesId: string, enabled: boolean, expectedRevision: number, requestId: string, fromDueAt: number, timeZone: string, settings?: AssistantFollowUpSettings) {
    current();
    const result = await host.call<Result>("assistant.setReminderSeriesPolicy", {
      sessionId, seriesId, enabled, expectedRevision, requestId, fromDueAt, timeZone, ...(settings ? { settings } : {}),
    });
    current();
    if (result.outcome === "applied") p.changed();
    return result;
  }
  return { bySeries, set, host, current, configurable: configurable === true };
}

export async function listSeriesPolicies(p: FeedbackPorts) {
  const ledger = await p.list(p.sessionId);
  const rows = ledger.filter(row => scheduled(row) && !hasReminderSuccessor(ledger, row));
  if (!rows.length) return { policies: [] };
  const { bySeries, configurable } = await authority(p);
  const now = p.now();
  const visible = rows.filter(row => bySeries.get(row.seriesId!)?.enabled || canEnable(row, now));
  const policies: AssistantSeriesPolicyView[] = visible.map(({ id, revision, seriesId }) => {
    const policy = bySeries.get(seriesId!);
    return { id, revision, policyRevision: policy?.revision ?? 0, enabled: policy?.enabled ?? false,
      timeZone: policy?.enabled ? policy.timeZone : localZone(),
      ...(configurable ? { settings: policy?.enabled ? policy.settings : DEFAULT_FOLLOW_UP_SETTINGS } : {}) };
  });
  return { policies };
}

export async function setSeriesPolicy(p: FeedbackPorts, raw: Record<string, unknown>): Promise<Result> {
  const { id, revision, policyRevision, enabled, requestId, timeZone, settings } = raw;
  const suppliedSettings = Object.hasOwn(raw, "settings");
  if (Object.keys(raw).some(key => !["action", "id", "revision", "policyRevision", "enabled", "requestId", "timeZone", "settings"].includes(key)) ||
      (suppliedSettings && (enabled !== true || !isFollowUpSettings(settings))) ||
      typeof id !== "string" || !/^[a-zA-Z0-9-]{1,256}$/.test(id) || !Number.isSafeInteger(revision) ||
      typeof policyRevision !== "number" || !Number.isSafeInteger(policyRevision) || policyRevision < 0 ||
      typeof enabled !== "boolean" || typeof timeZone !== "string" || typeof requestId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,256}$/.test(requestId)) throw Error("Invalid series policy command");
  const ledger = await p.list(p.sessionId);
  const row = ledger.find(r => r.id === id && r.sourceSessionId === p.sessionId && !hasReminderSuccessor(ledger, r));
  if (!row?.seriesId || !scheduled(row) || row.revision !== revision) throw Error("Reminder changed; refresh before editing");
  const { bySeries, set, configurable } = await authority(p);
  if (suppliedSettings && !configurable) throw Error("Reminder Host does not support custom follow-up settings");
  const previous = bySeries.get(row.seriesId);
  if (enabled && (timeZone !== localZone() || !canEnable(row, p.now()))) {
    throw Error("Refresh the upcoming reminder and time zone before confirming");
  }
  if (!enabled && (!previous || previous.timeZone !== timeZone)) throw Error("Series policy changed");
  return set(row.seriesId, enabled, policyRevision, requestId, enabled ? row.dueAt : previous!.fromDueAt, timeZone,
    isFollowUpSettings(settings) ? settings : undefined);
}

/** Revoke before the ledger rename. On a failed save we prefer stopping over silently transferring consent. */
export async function revokeBeforeEdit(p: FeedbackPorts, seriesId: string, assertCurrent?: () => void) {
  assertCurrent?.();
  const { bySeries, set } = await authority(p);
  // A model edit may have lost its owner/turn while the policy RPC was pending.
  // Guard before submission; a revoke already submitted must never be re-enabled.
  assertCurrent?.();
  const grant = bySeries.get(seriesId);
  if (!grant?.enabled) return;
  const result = await set(seriesId, false, grant.revision, randomUUID(), grant.fromDueAt, grant.timeZone);
  assertCurrent?.();
  if (result.outcome !== "applied") throw Error("Series policy changed; refresh before editing");
}

/** Only untouched, indexed deliveries may inherit a grant. Recovery uses the delivery clock, never the restart clock. */
export async function enrollSeries(p: FeedbackPorts, rows: AssistantReminder[], entries: AssistantReminderCheckIn[], current: () => boolean) {
  const untouched = new Set(entries.filter(e => !e.checked && !e.followUp && e.revision === 0).map(e => e.messageId));
  const candidates = rows.filter(row => row.seriesId && row.recurrence && row.messageId && untouched.has(row.messageId) &&
    row.deliveredAt !== undefined && row.dueAt <= row.deliveredAt && row.deliveredAt <= p.now() && p.now() < row.deliveredAt + 720 * 60_000);
  const result = { changed: false, retryAt: Infinity };
  if (!candidates.length || !current()) return result;
  const { bySeries, host } = await authority(p);
  for (const { seriesId, deliveredAt, dueAt: retryAt, deliveryDueAt, messageId } of candidates) {
    const dueAt = deliveryDueAt ?? retryAt;
    const grant = bySeries.get(seriesId!);
    if (!current()) break;
    if (!grant?.enabled || dueAt < grant.fromDueAt) continue;
    const cutoff = deliveredAt! + (grant.settings?.cutoffMinutes ?? DEFAULT_FOLLOW_UP_SETTINGS.cutoffMinutes) * 60_000;
    if (p.now() >= cutoff) continue;
    if (!sameSeriesZone(grant.timeZone)) {
      result.retryAt = Math.min(result.retryAt, p.now() + 60_000, cutoff);
      continue;
    }
    if (new Date(deliveredAt!).toDateString() !== new Date(cutoff).toDateString()) continue;
    const { applied } = await host.call<{ applied: boolean }>("assistant.enrollReminderSeries", {
      sessionId: p.sessionId, seriesId, expectedRevision: grant.revision, messageId, dueAt, deliveredAt, now: p.now(), timeZone: grant.timeZone,
    });
    if (!current()) break;
    if (applied) { result.changed = true; p.changed(); }
  }
  return result;
}

export function sameSeriesZone(timeZone?: string) {
  return timeZone === undefined || timeZone === localZone();
}
