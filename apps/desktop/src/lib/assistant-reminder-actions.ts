import { useCallback, useSyncExternalStore } from "react";
import { api } from "./api";

const CHECKIN_STORAGE_KEY = "asterdesk.assistant.reminderCheckins.v1";
const CHECKIN_CHANGE_EVENT = "asterdesk:assistant-reminder-checkins";
const MAX_STORED_CHECKINS = 400;

export const SNOOZE_PRESETS = [
  { label: "延后 10 分钟", delayMs: 10 * 60_000 },
  { label: "延后 1 小时", delayMs: 60 * 60_000 },
] as const;

export interface ParsedDeliveredReminder {
  text: string;
  isRecurring: boolean;
}

type CheckInLedger = {
  doneKeys: Record<string, { text: string; checkedAt: number }>;
  countsByText: Record<string, number>;
};

let cachedLedger: CheckInLedger | null = null;
const listeners = new Set<() => void>();

function normalizeReminderKeyText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function parseDeliveredReminderMessage(content: string): ParsedDeliveredReminder | null {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  const match = normalized.match(/^提醒：([^\n]+?)(?:\n\n原定时间：|$)/);
  if (!match) return null;
  const text = match[1].trim();
  if (!text) return null;
  return {
    text,
    isRecurring: /周期提醒已自动安排下一次/.test(normalized),
  };
}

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

function persistLedger(next: CheckInLedger) {
  const entries = Object.entries(next.doneKeys);
  const doneKeys = entries.length > MAX_STORED_CHECKINS
    ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_CHECKINS))
    : next.doneKeys;
  cachedLedger = { doneKeys, countsByText: next.countsByText };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CHECKIN_STORAGE_KEY, JSON.stringify(cachedLedger));
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(CHECKIN_CHANGE_EVENT));
    }
  } catch {
    // Ignore storage write failures.
  }
  for (const listener of listeners) listener();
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

export function toggleReminderCheckIn(
  entryKey: string,
  text: string,
): { checked: boolean; count: number } {
  if (!entryKey) return { checked: false, count: 0 };
  const ledger = readLedger();
  const normalized = normalizeReminderKeyText(text);
  const doneKeys = { ...ledger.doneKeys };
  const countsByText = { ...ledger.countsByText };
  const wasChecked = Boolean(doneKeys[entryKey]);
  if (wasChecked) {
    delete doneKeys[entryKey];
    if (normalized) {
      const nextCount = Math.max(0, (countsByText[normalized] ?? 1) - 1);
      if (nextCount > 0) countsByText[normalized] = nextCount;
      else delete countsByText[normalized];
    }
  } else {
    doneKeys[entryKey] = { text: normalized, checkedAt: Date.now() };
    if (normalized) {
      countsByText[normalized] = (countsByText[normalized] ?? 0) + 1;
    }
  }
  persistLedger({ doneKeys, countsByText });
  return {
    checked: !wasChecked,
    count: normalized ? countsByText[normalized] ?? 0 : 0,
  };
}

export function resetReminderCheckInsForTest(): void {
  cachedLedger = null;
  for (const listener of listeners) listener();
}

export function useReminderCheckIn(
  entryKey: string,
  text: string,
): { checked: boolean; count: number; toggle: () => void } {
  const subscribe = useCallback((notify: () => void) => {
    listeners.add(notify);
    const onExternal = () => {
      cachedLedger = null;
      notify();
    };
    if (typeof window !== "undefined") {
      window.addEventListener(CHECKIN_CHANGE_EVENT, notify);
      window.addEventListener("storage", onExternal);
    }
    return () => {
      listeners.delete(notify);
      if (typeof window !== "undefined") {
        window.removeEventListener(CHECKIN_CHANGE_EVENT, notify);
        window.removeEventListener("storage", onExternal);
      }
    };
  }, []);

  const snapshot = useSyncExternalStore(
    subscribe,
    () => {
      const state = getReminderCheckInState(entryKey, text);
      return `${state.checked ? "1" : "0"}:${state.count}`;
    },
    () => {
      const state = getReminderCheckInState(entryKey, text);
      return `${state.checked ? "1" : "0"}:${state.count}`;
    },
  );
  const [checkedFlag, countRaw] = snapshot.split(":");
  const toggle = useCallback(() => {
    toggleReminderCheckIn(entryKey, text);
  }, [entryKey, text]);
  return {
    checked: checkedFlag === "1",
    count: Number(countRaw) || 0,
    toggle,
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
  const timeLabel = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(targetMs));
  return { dueAtIso, timeLabel };
}
