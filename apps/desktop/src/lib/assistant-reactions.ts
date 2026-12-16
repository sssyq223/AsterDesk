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
