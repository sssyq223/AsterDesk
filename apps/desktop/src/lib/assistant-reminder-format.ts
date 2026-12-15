import type { AssistantReminder, AssistantReminderRecurrence } from "@asterdesk/shared";

export const REMINDER_STATE_LABELS: Record<AssistantReminder["state"], string> = {
  scheduled: "待提醒",
  delivering: "正在送达",
  delivered: "已提醒",
  cancelled: "已取消",
  failed: "送达失败",
};

export const REMINDER_WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;

export type ReminderPopoverFilter = "all" | "pending";

export interface ReminderPopoverGroup {
  key: "today" | "tomorrow" | "upcoming" | "yesterday" | "earlier";
  label: string;
  items: AssistantReminder[];
}

export function isActiveReminder(row: AssistantReminder): boolean {
  return row.state === "scheduled" || row.state === "delivering";
}

export function formatReminderStateLabel(row: AssistantReminder): string {
  if (row.reportTarget && row.state === "delivered") return "已汇报";
  return REMINDER_STATE_LABELS[row.state];
}

export function formatRecurrenceLabel(recurrence: AssistantReminderRecurrence): string {
  const rule = typeof recurrence === "string" ? { frequency: recurrence, interval: 1 } : { interval: 1, ...recurrence };
  const interval = rule.interval ?? 1;
  if (rule.frequency === "daily") return interval === 1 ? "每天" : `每 ${interval} 天`;
  if (rule.frequency === "weekly") {
    const prefix = interval === 1 ? "每周" : `每 ${interval} 周`;
    if (rule.weekdays?.length) return `${prefix}${rule.weekdays.map(d => REMINDER_WEEKDAY_NAMES[d - 1]).join("、")}`;
    return prefix;
  }
  const prefix = interval === 1 ? "每月" : `每 ${interval} 月`;
  if (rule.monthDays?.length) return `${prefix} ${rule.monthDays.join("、")} 日`;
  return prefix;
}

export function toLocalDatetimeInput(time: number): string {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function localDayStartMs(time: number): number {
  const d = new Date(time);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function localDayDelta(targetMs: number, nowMs: number): number {
  return Math.round((localDayStartMs(targetMs) - localDayStartMs(nowMs)) / 86_400_000);
}

export function formatReminderDueTime(timeMs: number, now = Date.now(), locale = "zh-CN"): string {
  const at = new Date(timeMs);
  if (!Number.isFinite(at.getTime())) return "";
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  const delta = localDayDelta(timeMs, now);
  if (delta >= -1 && delta <= 1) {
    return `${new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(delta, "day")} ${time}`;
  }
  const today = new Date(now);
  const date = new Intl.DateTimeFormat(locale, {
    ...(at.getFullYear() !== today.getFullYear() ? { year: "numeric" as const } : {}),
    month: "long",
    day: "numeric",
  }).format(at);
  return `${date} ${time}`;
}

export function formatReminderSubtitle(row: AssistantReminder, now = Date.now(), locale = "zh-CN"): string {
  const status = formatReminderStateLabel(row);
  const displayTime = formatReminderDueTime(row.state === "delivered" && row.deliveredAt ? row.deliveredAt : row.dueAt, now, locale);
  const parts = [status, displayTime];
  if (row.recurrence) parts.push(formatRecurrenceLabel(row.recurrence));
  if (row.deliveredAt && row.deliveredAt - row.dueAt >= 60_000) parts.push("延迟送达");
  return parts.filter(Boolean).join(" · ");
}

export function groupRemindersForPopover(
  reminders: readonly AssistantReminder[],
  filter: ReminderPopoverFilter,
  now = Date.now(),
  locale = "zh-CN",
): ReminderPopoverGroup[] {
  const visible = filter === "pending" ? reminders.filter(isActiveReminder) : [...reminders];
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const buckets: Record<ReminderPopoverGroup["key"], AssistantReminder[]> = {
    today: [],
    tomorrow: [],
    upcoming: [],
    yesterday: [],
    earlier: [],
  };

  for (const row of visible) {
    const active = isActiveReminder(row);
    const refTime = active ? row.dueAt : (row.deliveredAt ?? row.dueAt);
    const delta = localDayDelta(refTime, now);
    if (active) {
      if (delta <= 0) buckets.today.push(row);
      else if (delta === 1) buckets.tomorrow.push(row);
      else buckets.upcoming.push(row);
    } else if (delta === 0) {
      buckets.today.push(row);
    } else if (delta === -1) {
      buckets.yesterday.push(row);
    } else if (delta > 0) {
      buckets.today.push(row);
    } else {
      buckets.earlier.push(row);
    }
  }

  const sortGroup = (items: AssistantReminder[]) =>
    items.sort((a, b) => {
      const aActive = isActiveReminder(a);
      const bActive = isActiveReminder(b);
      if (aActive !== bActive) return aActive ? -1 : 1;
      if (aActive) return a.dueAt - b.dueAt;
      return (b.deliveredAt ?? b.dueAt) - (a.deliveredAt ?? a.dueAt);
    });

  const defs: Array<{ key: ReminderPopoverGroup["key"]; label: string }> = [
    { key: "today", label: rtf.format(0, "day") },
    { key: "tomorrow", label: rtf.format(1, "day") },
    { key: "upcoming", label: "即将到来" },
    { key: "yesterday", label: rtf.format(-1, "day") },
    { key: "earlier", label: "更早" },
  ];

  return defs
    .filter(def => buckets[def.key].length > 0)
    .map(def => ({ key: def.key, label: def.label, items: sortGroup(buckets[def.key]) }));
}
