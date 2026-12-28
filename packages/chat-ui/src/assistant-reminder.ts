import type { AssistantReminderRecurrence } from "@asterdesk/shared";

export const REMINDER_WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;

export const SNOOZE_PRESETS = [
  { label: "延后 10 分钟", delayMs: 10 * 60_000 },
  { label: "延后 1 小时", delayMs: 60 * 60_000 },
] as const;

export interface ParsedDeliveredReminder {
  text: string;
  isRecurring: boolean;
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

export function formatSnoozeTimeLabel(targetMs: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(targetMs));
}

/**
 * Extract 1-2 lightweight confirmation chips ONLY when the assistant's latest
 * settled reply ends with an explicit confirmation/action question.
 * Returns empty for normal statements or open-ended questions.
 */
export function extractAssistantQuickReplies(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (!normalized || normalized.length > 1200) return [];
  const paragraphs = normalized.split(/\n+/).map(p => p.trim()).filter(Boolean);
  const tail = paragraphs.at(-1) ?? "";
  if (!tail || tail.length > 140) return [];

  // Open-ended questions should never get yes/no chips.
  if (/(?:哪(?:个|里|些|种|天|一)|什么|怎么|多少|几年|为什么|具体(?:是|想|要)|发给我|发来就行)/.test(tail)) {
    return [];
  }

  const isQuestionOrPrompt = /[?？]\s*$/.test(tail) || /(?:跟我说一声|告诉我|请确认|确认一下)[。！!]?$/.test(tail);
  if (!isQuestionOrPrompt) return [];

  if (/(?:建|设|登记|加|安排).{0,8}提醒/.test(tail) && /(?:要不要|是否|需要|要我|帮你|吗|呢)/.test(tail)) {
    return ["好，现在建", "先不用"];
  }
  if (/(?:确认|删除|取消).{0,6}(?:或|还是|吗|呢)/.test(tail) && /(?:删除|取消)/.test(tail)) {
    return ["先保留着", "帮我取消"];
  }
  if (/(?:派工|执行|开个任务|启动|帮你查|现在查|去查|开始)/.test(tail) && /(?:要不要|是否|需要|要我|帮你|可以吗|行吗|好吗|吗)/.test(tail)) {
    return ["好，开始吧", "先不用"];
  }
  if (/(?:记住|记下来|写入记忆|保存.{0,4}记忆)/.test(tail) && /(?:要不要|是否|需要|要我|帮你|吗)/.test(tail)) {
    return ["好，记下来", "不用记"];
  }
  if (/(?:要不要|是否需要|需要我帮你|要我帮你|可以吗|行吗|好吗|要现在)/.test(tail)) {
    return ["好，按这个办", "先不用"];
  }
  return [];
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
