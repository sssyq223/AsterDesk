import { useCallback, useSyncExternalStore } from "react";
import { assistantTimeLabel } from "@asterdesk/chat-ui/assistant-time";

export interface AssistantReplyQuote {
  sessionId: string;
  messageId: string;
  role: "user" | "assistant";
  excerpt: string;
  createdAt?: string;
}

const quotesBySession = new Map<string, AssistantReplyQuote>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function buildAssistantReplyExcerpt(content: string, maxLength = 120): string {
  const cleaned = content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^>\s*/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

export function getAssistantReplyQuote(sessionId?: string | null): AssistantReplyQuote | undefined {
  if (!sessionId) return undefined;
  return quotesBySession.get(sessionId);
}

export function setAssistantReplyQuote(quote: AssistantReplyQuote): void {
  const excerpt = buildAssistantReplyExcerpt(quote.excerpt);
  if (!quote.sessionId || !excerpt) return;
  quotesBySession.set(quote.sessionId, { ...quote, excerpt });
  notify();
}

export function clearAssistantReplyQuote(sessionId?: string | null): void {
  if (!sessionId || !quotesBySession.has(sessionId)) return;
  quotesBySession.delete(sessionId);
  notify();
}

export function resetAssistantReplyQuoteForTest(): void {
  quotesBySession.clear();
  notify();
}

export function useAssistantReplyQuote(sessionId?: string | null): AssistantReplyQuote | undefined {
  const subscribe = useCallback((listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  return useSyncExternalStore(
    subscribe,
    () => getAssistantReplyQuote(sessionId),
    () => getAssistantReplyQuote(sessionId),
  );
}

export function formatAssistantReplyQuotePrompt(
  quote: AssistantReplyQuote,
  userMessage: string,
  now = Date.now(),
  locale = "zh-CN",
): string {
  const speaker = quote.role === "user" ? "我" : "个人助手";
  const timePart = quote.createdAt ? assistantTimeLabel(quote.createdAt, now, locale) : "";
  const header = timePart ? `${speaker} · ${timePart}` : speaker;
  const quotedBlock = `> 引用（${header}）：${quote.excerpt}`;
  const body = userMessage.trim();
  return body ? `${quotedBlock}\n\n${body}` : quotedBlock;
}
