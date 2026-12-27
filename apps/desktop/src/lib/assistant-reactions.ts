import { useCallback, useSyncExternalStore } from "react";

export const ASSISTANT_REACTION_EMOJIS = ["👍", "👌", "❤️"] as const;
export type AssistantReactionEmoji = (typeof ASSISTANT_REACTION_EMOJIS)[number];

const REACTION_STORAGE_KEY = "asterdesk.assistant.reactions.v1";
const REACTION_CHANGE_EVENT = "asterdesk:assistant-reactions-changed";
const MAX_STORED_REACTIONS = 500;

let cachedReactions: Record<string, AssistantReactionEmoji> | null = null;
const listeners = new Set<() => void>();

function isValidEmoji(value: unknown): value is AssistantReactionEmoji {
  return typeof value === "string" && (ASSISTANT_REACTION_EMOJIS as readonly string[]).includes(value);
}

function readStorage(): Record<string, AssistantReactionEmoji> {
  if (cachedReactions) return cachedReactions;
  try {
    if (typeof localStorage === "undefined") {
      cachedReactions = {};
      return cachedReactions;
    }
    const raw = localStorage.getItem(REACTION_STORAGE_KEY);
    if (!raw) {
      cachedReactions = {};
      return cachedReactions;
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, AssistantReactionEmoji> = {};
    if (parsed && typeof parsed === "object") {
      for (const [key, val] of Object.entries(parsed)) {
        if (key && isValidEmoji(val)) clean[key] = val;
      }
    }
    cachedReactions = clean;
    return clean;
  } catch {
    cachedReactions = {};
    return cachedReactions;
  }
}

function persist(next: Record<string, AssistantReactionEmoji>) {
  const entries = Object.entries(next);
  const bounded = entries.length > MAX_STORED_REACTIONS
    ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_REACTIONS))
    : next;
  cachedReactions = bounded;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(REACTION_STORAGE_KEY, JSON.stringify(bounded));
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(REACTION_CHANGE_EVENT));
    }
  } catch {
    // Ignore storage quota/access errors.
  }
  for (const listener of listeners) listener();
}

export function getAssistantReaction(messageId?: string): AssistantReactionEmoji | undefined {
  if (!messageId) return undefined;
  return readStorage()[messageId];
}

export function toggleAssistantReaction(
  messageId: string,
  emoji: AssistantReactionEmoji,
): AssistantReactionEmoji | undefined {
  if (!messageId) return undefined;
  const current = readStorage();
  const next = { ...current };
  if (next[messageId] === emoji) {
    delete next[messageId];
    persist(next);
    return undefined;
  }
  next[messageId] = emoji;
  persist(next);
  return emoji;
}

export function resetAssistantReactionsCache(): void {
  cachedReactions = null;
  for (const listener of listeners) listener();
}

export function useAssistantReaction(messageId?: string): [
  AssistantReactionEmoji | undefined,
  (emoji: AssistantReactionEmoji) => void,
] {
  const subscribe = useCallback((notify: () => void) => {
    listeners.add(notify);
    const onExternal = () => {
      cachedReactions = null;
      notify();
    };
    if (typeof window !== "undefined") {
      window.addEventListener(REACTION_CHANGE_EVENT, notify);
      window.addEventListener("storage", onExternal);
    }
    return () => {
      listeners.delete(notify);
      if (typeof window !== "undefined") {
        window.removeEventListener(REACTION_CHANGE_EVENT, notify);
        window.removeEventListener("storage", onExternal);
      }
    };
  }, []);

  const selected = useSyncExternalStore(
    subscribe,
    () => getAssistantReaction(messageId),
    () => getAssistantReaction(messageId),
  );
  const toggle = useCallback(
    (emoji: AssistantReactionEmoji) => {
      if (messageId) toggleAssistantReaction(messageId, emoji);
    },
    [messageId],
  );
  return [selected, toggle];
}

export { extractAssistantQuickReplies } from "@asterdesk/chat-ui/assistant-reminder";
