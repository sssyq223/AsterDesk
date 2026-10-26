import type { UiMessage } from "@asterdesk/shared";

export function localDayKey(value: number): string {
  const d = new Date(value);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Use visible dialogue only; tools/thinking cannot reset the conversation gap. */
export function assistantTimeBreaks(messages: readonly UiMessage[]): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  let previous: number | undefined;
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (!message.content?.trim() && !(message.role === "user" && message.attachments?.length)) continue;
    const at = Date.parse(message.createdAt ?? "");
    if (!Number.isFinite(at)) continue;
    if (previous === undefined || at - previous > 30 * 60_000 || localDayKey(at) !== localDayKey(previous)) {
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
  if (localDayKey(at.getTime()) === localDayKey(now)) return time;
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
