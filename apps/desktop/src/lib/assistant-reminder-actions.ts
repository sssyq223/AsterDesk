import { useCallback, useSyncExternalStore } from "react";
import {
  formatSnoozeTimeLabel,
  parseDeliveredReminderMessage,
  SNOOZE_PRESETS,
  type ParsedDeliveredReminder,
} from "@asterdesk/chat-ui/assistant-reminder";
import { api } from "./api";
import { createCheckInStore, normalizeReminderKeyText } from "./assistant-check-in-store";

export { parseDeliveredReminderMessage, SNOOZE_PRESETS, type ParsedDeliveredReminder };

const CHECKIN_STORAGE_KEY = "asterdesk.assistant.reminderCheckins.v1";
const checkIns = createCheckInStore(api);

export function useGoalCheckIns() {
  const state = useSyncExternalStore(checkIns.subscribe, checkIns.snapshot, checkIns.serverSnapshot);
  return { entries: state.entries, loaded: state.loaded, unavailable: state.unavailable, refresh: checkIns.refresh };
}

type CheckInLedger = {
  doneKeys: Record<string, { text: string; checkedAt: number }>;
  countsByText: Record<string, number>;
};

let cachedLedger: CheckInLedger | null = null;

function readLedger(): CheckInLedger {
  if (cachedLedger) return cachedLedger;
  const empty: CheckInLedger = { doneKeys: {}, countsByText: {} };
  try {
    if (typeof localStorage === "undefined") {
      cachedLedger = empty;
      return empty;
    }
    const raw = localStorage.getItem(CHECKIN_STORAGE_KEY);
    if (!raw) {
      cachedLedger = empty;
      return empty;
    }
    const parsed = JSON.parse(raw) as Partial<CheckInLedger>;
    const doneKeys: CheckInLedger["doneKeys"] = {};
    const countsByText: CheckInLedger["countsByText"] = {};
    if (parsed?.doneKeys && typeof parsed.doneKeys === "object") {
      for (const [k, v] of Object.entries(parsed.doneKeys)) {
        if (k && v && typeof v.text === "string" && typeof v.checkedAt === "number") {
          doneKeys[k] = { text: v.text, checkedAt: v.checkedAt };
        }
      }
    }
    if (parsed?.countsByText && typeof parsed.countsByText === "object") {
      for (const [k, v] of Object.entries(parsed.countsByText)) {
        if (k && typeof v === "number" && Number.isFinite(v) && v > 0) {
          countsByText[k] = Math.floor(v);
        }
      }
    }
    cachedLedger = { doneKeys, countsByText };
    return cachedLedger;
  } catch {
    cachedLedger = empty;
    return empty;
  }
}

export function getReminderCheckInState(
  entryKey: string,
  text: string,
): { checked: boolean; count: number } {
  const ledger = readLedger();
  const normalized = normalizeReminderKeyText(text);
  return {
    checked: Boolean(entryKey && ledger.doneKeys[entryKey]),
    count: normalized ? ledger.countsByText[normalized] ?? 0 : 0,
  };
}

export function resetReminderCheckInsForTest(): void {
  cachedLedger = null;
}

const noopSubscribe = () => () => {};
export function reminderOccurrenceId(id: string) {
  return id.replace(/^assistant-followup:[12]:([a-zA-Z0-9-]+)$/, "assistant-reminder:$1");
}
export function matchesReminderDelivery(messageId: string, text: string, content: string,
  row: import("@asterdesk/shared").AssistantReminderCheckIn) {
  if (row.messageId !== reminderOccurrenceId(messageId) || normalizeReminderKeyText(row.text) !== normalizeReminderKeyText(text)) return false;
  if (messageId === row.messageId) return true;
  if (!/\n原定时间：\S/.test(content)) return false;
  const round = Number(messageId.split(":")[1]);
  const policy = row.followUp;
  return policy?.skippedFirst ? round === 2 && policy.sent === 1 : (policy?.sent ?? 0) >= round;
}
export function useReminderCheckIn(messageId: string, text: string, content = "") {
  const entryKey = reminderOccurrenceId(messageId);
  const state = useSyncExternalStore(
    entryKey && text ? checkIns.subscribe : noopSubscribe, checkIns.snapshot, checkIns.serverSnapshot,
  );
  const source = state.entries.get(entryKey);
  const entry = source && matchesReminderDelivery(messageId, text, content, source) ? source : undefined;
  // Historical, device-only marks are read-only. A Host entry (even unchecked) wins.
  const legacy = source || entryKey !== messageId || state.unavailable ? undefined : getReminderCheckInState(entryKey, text);
  const count = entry ? state.counts.get(normalizeReminderKeyText(entry.text)) ?? 0 : legacy?.count ?? 0;
  const toggle = useCallback(() => {
    if (state.unavailable) void checkIns.refresh();
    else if (entry) void checkIns.toggle(entryKey);
  }, [entryKey, entry, state.unavailable]);
  // Only older IDs predate Host feedback. A missing modern row could be
  // loading, pruned or already under a follow-up policy on another device.
  const legacyId = !messageId.startsWith("assistant-reminder:") && !messageId.startsWith("assistant-followup:");
  return {
    checked: entry?.checked ?? legacy?.checked ?? false, count, toggle, entry,
    allowOrdinarySnooze: (legacyId || (entry?.messageId === messageId && !entry.followUp)) &&
      !entry?.skipped && !state.unavailable && !state.pending.has(entryKey),
    followUp: (operation: import("@asterdesk/shared").AssistantFollowUpOperation,
      settings?: import("@asterdesk/shared").AssistantFollowUpSettings) => {
      if (entry) void checkIns.followUp(entryKey, operation, settings);
    },
    checkInDisabled: state.pending.has(entryKey) || (!entry && !state.unavailable),
    checkInFailed: state.failed.has(entryKey), retryRead: state.unavailable,
  };
}

export async function snoozeAssistantReminder(
  text: string,
  delayMs: number,
  now = Date.now(),
): Promise<{ dueAtIso: string; timeLabel: string }> {
  const targetMs = now + delayMs;
  const dueAtIso = new Date(targetMs).toISOString();
  await api.assistantReminder({
    action: "create",
    text: text.trim(),
    dueAt: dueAtIso,
    requestId: crypto.randomUUID(),
  });
  const timeLabel = formatSnoozeTimeLabel(targetMs);
  return { dueAtIso, timeLabel };
}
