import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { assistantTimeBreaks, assistantTimeLabel, localDayKey } from "../../../lib/assistant-time-markers";

const empty = new Map<string, string>();
const TimeContext = createContext({ breaks: empty as ReadonlyMap<string, string>, now: 0 });

export function AssistantTimeProvider({ messages, children }: { messages: readonly UiMessage[]; children: ReactNode }) {
  const [now, setNow] = useState(Date.now);
  const stable = useRef<ReadonlyMap<string, string>>(empty);
  const breaks = useMemo(() => {
    const next = assistantTimeBreaks(messages);
    if (next.size !== stable.current.size || [...next].some(([id, value]) => stable.current.get(id) !== value)) stable.current = next;
    return stable.current;
  }, [messages]);
  useEffect(() => {
    const refresh = () => setNow(previous => localDayKey(previous) === localDayKey(Date.now()) ? previous : Date.now());
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  const value = useMemo(() => ({ breaks, now }), [breaks, now]);
  return <TimeContext.Provider value={value}>{children}</TimeContext.Provider>;
}

export function AssistantTimeMarker({ messageId }: { messageId: string }) {
  const { breaks, now } = useContext(TimeContext);
  const { i18n } = useTranslation();
  const at = breaks.get(messageId);
  if (!at) return null;
  return <div className="assistant-time-marker"><time dateTime={at}>{assistantTimeLabel(at, now, i18n.resolvedLanguage ?? i18n.language ?? "zh-CN")}</time></div>;
}
