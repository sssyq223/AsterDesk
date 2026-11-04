import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { assistantTimeBreaks, assistantTimeLabel, localDayKey } from "../../../lib/assistant-time-markers";
import { conversationTimeBreaks, conversationTimeLabel } from "../../../lib/conversation-time-breaks";

const empty = new Map<string, string | null>();
const TimeContext = createContext({ breaks: empty as ReadonlyMap<string, string | null>, now: 0, conversation: false });

export function AssistantTimeProvider({ messages, children, conversation = false }: { messages: readonly UiMessage[]; children: ReactNode; conversation?: boolean }) {
  const [now, setNow] = useState(Date.now);
  const stable = useRef<ReadonlyMap<string, string | null>>(empty);
  const breaks = useMemo(() => {
    const next = conversation ? conversationTimeBreaks(messages) : assistantTimeBreaks(messages);
    if (next.size !== stable.current.size || [...next].some(([id, value]) => stable.current.get(id) !== value)) stable.current = next;
    return stable.current;
  }, [messages, conversation]);
  useEffect(() => {
    const refresh = () => setNow(previous => localDayKey(previous) === localDayKey(Date.now()) ? previous : Date.now());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  const value = useMemo(() => ({ breaks, now, conversation }), [breaks, now, conversation]);
  return <TimeContext.Provider value={value}>{children}</TimeContext.Provider>;
}

export function useConversationMessageSpacing(messageId: string): boolean {
  const { breaks, conversation } = useContext(TimeContext);
  return conversation && breaks.has(messageId);
}

export function AssistantTimeMarker({ messageId }: { messageId: string }) {
  const { breaks, now, conversation } = useContext(TimeContext);
  const { i18n } = useTranslation();
  const at = breaks.get(messageId);
  if (!at) return null;
  const label = conversation ? conversationTimeLabel : assistantTimeLabel;
  return <div className={conversation ? "conversation-time-marker" : "assistant-time-marker"}><time dateTime={at}>{label(at, now, i18n.resolvedLanguage ?? i18n.language ?? "zh-CN")}</time></div>;
}
