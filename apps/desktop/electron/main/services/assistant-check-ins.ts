import { DEFAULT_FOLLOW_UP_SETTINGS, isFollowUpSettings, type AssistantCheckInResult, type AssistantReminder, type AssistantReminderCheckIn } from "@asterdesk/shared";

type StoredResult = Pick<AssistantCheckInResult, "outcome"> & {
  entries: (Omit<AssistantReminderCheckIn, "text"> & { pendingRound?: 1 | 2 })[];
};

export type FeedbackPorts = {
  now: () => number;
  sessionId: string;
  verify: (sessionId: string) => Promise<void>;
  list: (sessionId: string) => Promise<AssistantReminder[]>;
  host: () => { call<T>(method: string, params: Record<string, unknown>): Promise<T> };
  changed: () => void;
};

/** Called inside the controller's serialized UI path, never from AssistantReminder. */
export async function reminderCheckIns(
  ports: FeedbackPorts, raw: Record<string, unknown>,
  onPending?: (messageId: string, round: 1 | 2) => void,
): Promise<AssistantCheckInResult> {
  const { sessionId } = ports;
  const follow = raw.action === "setReminderFollowUp";
  const write = follow || raw.action === "setReminderCheckIn";
  const { messageId, checked, expectedRevision, requestId, settings } = raw;
  const suppliedSettings = Object.hasOwn(raw, "settings");
  const fields = ["action", "messageId", "expectedRevision", "requestId", follow ? "operation" : "checked"];
  const validFields = fields.every(key => Object.hasOwn(raw, key)) &&
    Object.keys(raw).every(key => fields.includes(key) || (key === "settings" && follow && raw.operation === "start"));
  if (write ? (!validFields || (suppliedSettings && !isFollowUpSettings(settings)) || typeof messageId !== "string" ||
      (follow ? !["start", "mute", "snooze", "skip"].some(value => raw.operation === value) : typeof checked !== "boolean") ||
      typeof expectedRevision !== "number" ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(requestId))
    : (raw.action !== "listReminderCheckIns" || Object.keys(raw).length !== 1)) {
    throw Error("Invalid reminder check-in");
  }
  if (!sessionId && !write) return { entries: [] };
  await ports.verify(sessionId);
  const delivered = (await ports.list(sessionId)).filter(row =>
    row.state === "delivered" && !row.reportTarget && row.sourceSessionId === sessionId &&
    row.messageId === "assistant-reminder:" + row.id);
  if (write && !delivered.some(row => row.messageId === messageId)) throw Error("Reminder is not available");
  if (!delivered.length) return { entries: [] };
  const host = ports.host();
  const now = ports.now();
  const minute = 60_000;
  const timing = isFollowUpSettings(settings) ? settings : DEFAULT_FOLLOW_UP_SETTINGS;
  const cutoffAt = now + timing.cutoffMinutes * minute;
  if (follow && raw.operation === "start" && new Date(now).toDateString() !== new Date(cutoffAt).toDateString()) {
    throw Error("Follow-up window crosses local midnight");
  }
  const result = follow
    ? await host.call<StoredResult>("assistant.setReminderFollowUp", {
      sessionId, messageId, expectedRevision, requestId, action: raw.operation, now,
      ...(raw.operation === "start" ? { nextAt: now + timing.firstMinutes * minute, finalAt: now + timing.finalMinutes * minute, cutoffAt,
        ...(suppliedSettings ? { settings } : {}) }
        : raw.operation === "snooze" ? { nextAt: now + 10 * minute } : {}),
    })
    : write
    ? await host.call<StoredResult>("assistant.setReminderCheckIn", { sessionId, messageId, checked, expectedRevision, requestId })
    : await host.call<StoredResult>("assistant.reminderCheckIns", { sessionId });
  if (host !== ports.host()) throw Error("Reminder Host changed");
  const byId = new Map(result.entries.map(entry => [entry.messageId, entry]));
  if (write && result.outcome === "applied") ports.changed();
  return {
    outcome: result.outcome,
    entries: delivered.flatMap(({ messageId, text, seriesId }) => {
      const row = byId.get(messageId);
      if (!row) return [];
      const { pendingRound, ...feedback } = { ...row, seriesId };
      if (!seriesId) delete feedback.seriesId;
      if (pendingRound === 1 || pendingRound === 2) onPending?.(messageId, pendingRound);
      return [{ ...feedback, text }];
    }),
  };
}
