import { useEffect, useState } from "react";

function localDayKey(value: number): string {
  const d = new Date(value);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Hosts supply visible rows in transcript order, including any visible cards. */
export function assistantTimeBreaks(rows: Iterable<{ id: string; createdAt?: string }>): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  let previous: number | undefined;
  for (const message of rows) {
    const at = Date.parse(message.createdAt ?? "");
    if (!Number.isFinite(at)) continue;
    if (previous === undefined || at - previous >= 5 * 60_000 || localDayKey(at) !== localDayKey(previous)) {
      result.set(message.id, new Date(at).toISOString());
    }
    previous = at;
  }
  return result;
}

/** Labels are relative to viewing time, including loaded historical messages. */
export function assistantTimeLabel(value: string, now = Date.now(), locale = "zh-CN"): string {
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return "";
  const today = new Date(now);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  if (localDayKey(at.getTime()) === localDayKey(now)) {
    return `${new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day")} ${time}`;
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (localDayKey(at.getTime()) === localDayKey(yesterday.getTime())) {
    return `${new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day")} ${time}`;
  }
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  const nextMonday = new Date(monday);
  nextMonday.setDate(nextMonday.getDate() + 7);
  if (at >= monday && at < nextMonday) {
    return `${new Intl.DateTimeFormat(locale, { weekday: "long" }).format(at)} ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale, {
    ...(at.getFullYear() !== today.getFullYear() ? { year: "numeric" as const } : {}),
    month: "long", day: "numeric",
  }).format(at);
  return `${date} ${time}`;
}

export function useTranscriptDay(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const refresh = () => setNow(previous => localDayKey(previous) === localDayKey(Date.now()) ? previous : Date.now());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  return now;
}
