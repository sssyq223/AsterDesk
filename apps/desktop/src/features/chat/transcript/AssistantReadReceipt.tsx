import { createContext } from "react";
import { useTranslation } from "react-i18next";

export type AssistantReadReceiptState = { messageId: string; readAt: number };
export const AssistantReadReceiptContext = createContext<AssistantReadReceiptState | undefined>(undefined);

function formatReadTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Fixed local read clock (e.g. 已读 · 20:11), shown once the model connects and cleared when the reply completes. */
export function AssistantReadReceipt({ readAt }: { readAt: number }) {
  const { t } = useTranslation();
  return <div className="message-meta-actions assistant-read-receipt">
    <span role="status">{t("assistantPanel.readReceipt")}</span>
    <span aria-hidden="true">·</span>
    <span aria-live="off">{formatReadTime(readAt)}</span>
  </div>;
}
