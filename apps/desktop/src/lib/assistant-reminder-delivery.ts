import type { UiMessage } from "@asterdesk/shared";

export type ReminderDelivery = { sessionId: string; message: UiMessage };
type Transcript = { activeSessionId?: string; messages: UiMessage[] };

/** A persisted reminder is not an agent turn event: never change run state or the current draft. */
export function mergeReminderDelivery<T extends Transcript>(state: T, delivery: ReminderDelivery): T {
  const { sessionId, message } = delivery;
  if (state.activeSessionId !== sessionId || state.messages.some(row => row.id === message.id)) return state;
  return { ...state, messages: [...state.messages, message] };
}

/** Bound renderer-only notification dedup; durable message dedup remains Host-owned. */
export function createReminderDeliveryHandler(ports: {
  update: (updater: (state: Transcript) => Transcript) => void;
  notify: (text: string) => void;
}) {
  const seen = new Set<string>();
  return (delivery: ReminderDelivery) => {
    const { message } = delivery;
    if (!message.id.startsWith("assistant-reminder:") || message.role !== "assistant" || message.status !== "complete") return;
    ports.update(state => mergeReminderDelivery(state, delivery));
    const key = JSON.stringify([delivery.sessionId, message.id]);
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    ports.notify(message.content.split("\n")[0].slice(0, 160));
  };
}
