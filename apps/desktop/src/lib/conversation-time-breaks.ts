import type { UiMessage } from "@asterdesk/shared";

export const CONVERSATION_GAP_MS = 6 * 60 * 60 * 1000;

/** A null value adds turn spacing without a date label. Never guess a page's predecessor. */
export function conversationTimeBreaks(messages: readonly UiMessage[]): ReadonlyMap<string, string | null> {
  const result = new Map<string, string | null>();
  let previous: UiMessage | undefined;
  for (const message of messages) {
    if (message.parentToolCallId) continue;
    if (message.role === "user" && !message.steering && previous) {
      const at = Date.parse(message.createdAt ?? "");
      const before = Date.parse(previous.createdAt ?? "");
      result.set(message.id, Number.isFinite(at) && Number.isFinite(before) && at - before > CONVERSATION_GAP_MS
        ? new Date(at).toISOString() : null);
    }
    previous = message;
  }
  return result;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Calendar labels use local time; yesterday takes precedence even across a Monday boundary. */
export function conversationTimeLabel(value: string, now = Date.now(), locale = "zh-CN"): string {
  const at = new Date(value);
  const today = new Date(now);
  if (!Number.isFinite(at.getTime()) || !Number.isFinite(today.getTime())) return "";
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (sameDay(at, today)) return `${relative.format(0, "day")} ${time}`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (sameDay(at, yesterday)) return `${relative.format(-1, "day")} ${time}`;
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  const nextMonday = new Date(monday);
  nextMonday.setDate(nextMonday.getDate() + 7);
  if (at >= monday && at < nextMonday) {
    return `${new Intl.DateTimeFormat(locale, { weekday: "long" }).format(at)} ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  return `${date} ${time}`;
}
