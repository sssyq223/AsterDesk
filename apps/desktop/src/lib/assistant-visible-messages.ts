import type { UiMessage } from "@asterdesk/shared";

/** UI projection only; never mutate durable messages or the model's input. */
export function assistantVisibleMessages(messages: UiMessage[], assistant: boolean): UiMessage[] {
  return assistant ? messages.filter(message => !message.sessionMessage) : messages;
}
