import type { UiMessage } from "@asterdesk/shared";

export type ReminderDelivery = { sessionId: string; message: UiMessage; recovered?: boolean };
/** UI copy only: never alter the durable message or parse persona text as identity. */
export function reminderNotificationText(firstLine: string, assistantName?: string): string {
  const name = (assistantName ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 40) || "个人助手";
  const report = /^进展汇报[：:]\s*(.*)$/.exec(firstLine);
  if (report) {
    const title = report[1].replace(/^(?:进展汇报[：:]\s*)+/, "").replace(/(?:\s*进展汇报)+$/, "").trim();
    const short = title.length > 80 ? title.slice(0, 79) + "…" : title;
    return short ? `${name}正在汇报「${short}」的进展` : `${name}发来一份进展汇报`;
  }
  const reminder = /^提醒[：:]\s*(.*)$/.exec(firstLine);
  return reminder ? `${name}提醒你：${reminder[1]}`.slice(0, 160) : firstLine.slice(0, 160);
}

type Transcript = {
  activeSessionId?: string;
  messages: UiMessage[];
  retainedTranscripts?: Record<string, UiMessage[]>;
};

/** A persisted reminder is not an agent turn event: never change run state or the current draft. */
export function mergeReminderDelivery<T extends Transcript>(state: T, delivery: ReminderDelivery): T {
  const { sessionId, message } = delivery;
  let next: T = state;
  if (state.activeSessionId === sessionId && !state.messages.some(row => row.id === message.id)) {
    next = { ...next, messages: [...next.messages, message] };
  }
  const retained = next.retainedTranscripts?.[sessionId];
  if (Array.isArray(retained) && !retained.some(row => row.id === message.id)) {
    next = {
      ...next,
      retainedTranscripts: {
        ...next.retainedTranscripts,
        [sessionId]: [...retained, message],
      },
    };
  }
  return next;
}

/** Bound renderer-only notification dedup; durable message dedup remains Host-owned. */
export function createReminderDeliveryHandler(ports: {
  update: (updater: (state: Transcript) => Transcript) => void;
  notify: (text: string, delivery: ReminderDelivery) => void;
}) {
  const seen = new Set<string>();
  return (delivery: ReminderDelivery) => {
    const { message } = delivery;
    const isReminder = message.role === "assistant" && message.status === "complete" &&
      (message.id.startsWith("assistant-reminder:") || /^assistant-followup:[12]:[a-zA-Z0-9-]+$/.test(message.id));
    const isTaskNotice = message.id.startsWith("task-notice:") &&
      ((message.role === "assistant" && message.status === "complete") || message.role === "tool");
    const isNaturalFollowUp = message.role === "assistant" && message.status === "complete" &&
      message.id.startsWith("assistant-natural-followup:");
    const isIdleChat = message.role === "assistant" && message.status === "complete" &&
      message.id.startsWith("assistant-wake:");
    if (!isReminder && !isTaskNotice && !isNaturalFollowUp && !isIdleChat) return;
    ports.update(state => mergeReminderDelivery(state, delivery));
    // Background chat only updates its transcript; never emit alerts or a chime.
    if (isNaturalFollowUp || isIdleChat || message.role !== "assistant") return;
    const key = JSON.stringify([delivery.sessionId, message.id]);
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    if (!delivery.recovered) ports.notify(message.content.split("\n")[0].slice(0, 160), delivery);
  };
}
