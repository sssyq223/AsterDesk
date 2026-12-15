import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { assistantTimeBreaks, assistantTimeLabel } from "../../../lib/assistant-time-markers";
import { useTranscriptDay } from "@asterdesk/chat-ui/assistant-time";
import { conversationTimeBreaks, conversationTimeLabel } from "../../../lib/conversation-time-breaks";

export const WorkVisibilityContext = createContext<((id: string, hidden: boolean) => void) | undefined>(undefined);
const empty = new Map<string, string | null>();
const TimeContext = createContext({ breaks: empty as ReadonlyMap<string, string | null>, now: 0, conversation: false });

export function AssistantTimeProvider({ messages, children, conversation = false }: { messages: readonly UiMessage[]; children: ReactNode; conversation?: boolean }) {
  const now = useTranscriptDay();
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const updateVisibility = useCallback((id: string, hide: boolean) => {
    setHidden(previous => {
      if (previous.has(id) === hide) return previous;
      const next = new Set(previous);
      if (hide) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const stable = useRef<ReadonlyMap<string, string | null>>(empty);
  const breaks = useMemo(() => {
    const next = conversation ? conversationTimeBreaks(messages) : assistantTimeBreaks(messages, hidden);
    if (next.size !== stable.current.size || [...next].some(([id, value]) => stable.current.get(id) !== value)) stable.current = next;
    return stable.current;
  }, [messages, conversation, hidden]);
  const value = useMemo(() => ({ breaks, now, conversation }), [breaks, now, conversation]);
  return <WorkVisibilityContext.Provider value={updateVisibility}>
    <TimeContext.Provider value={value}>{children}</TimeContext.Provider>
  </WorkVisibilityContext.Provider>;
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
