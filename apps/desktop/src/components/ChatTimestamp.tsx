import { useTranslation } from "react-i18next";
import { formatChatTimestamp } from "../lib/chat-timestamps";

type TimestampKind = "user" | "assistant" | "updated" | "created";

/** Read-only timestamp, independent of model throughput and current run state. */
export function ChatTimestamp({ value, kind, className = "message-timestamp" }: {
  value?: string | null;
  kind: TimestampKind;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const timestamp = formatChatTimestamp(value, i18n?.resolvedLanguage ?? i18n?.language ?? "zh-CN");
  if (!timestamp) return null;
  const label = kind === "updated" || kind === "created"
    ? t(kind === "updated" ? "nav.hoverCardUpdatedAt" : "nav.hoverCardCreatedAt", { when: timestamp.full })
    : `${t(kind === "user" ? "chat.userMessage" : "chat.assistantMessage")} · ${timestamp.full}`;
  return <time className={className} dateTime={timestamp.dateTime} title={label} aria-label={label}>{timestamp.short}</time>;
}
