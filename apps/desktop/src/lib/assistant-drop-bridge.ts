import type { ComposerDropItem } from "./composer-drop";

export interface AssistantDropPayload {
  sessionId: string;
  files: ComposerDropItem[];
  directories: ComposerDropItem[];
}

type Listener = (payload: AssistantDropPayload) => void;
const listeners = new Set<Listener>();

export function dispatchAssistantDropItems(payload: AssistantDropPayload): void {
  if (!payload.files.length && !payload.directories.length) return;
  for (const listener of listeners) {
    listener(payload);
  }
}

export function subscribeAssistantDropItems(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
