import type { AssistantReminderRecurrence } from "@asterdesk/shared";

export const REMINDER_WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;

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
