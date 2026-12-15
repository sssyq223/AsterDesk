import { createContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatElapsedDuration } from "../../../lib/elapsed-duration";

export type AssistantReadReceiptState = { messageId: string; startedAt?: number };
export const AssistantReadReceiptContext = createContext<AssistantReadReceiptState | undefined>(undefined);

/** A local request receipt, shown only until the first model event. */
export function AssistantReadReceipt({ startedAt }: { startedAt?: number }) {
  const { t } = useTranslation();
  const fallbackStart = useRef(Date.now());
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <div className="message-meta-actions assistant-read-receipt">
    <span role="status">{t("assistantPanel.readReceipt")}</span>
    <span aria-hidden="true">·</span>
    <span aria-live="off">{formatElapsedDuration((now - (startedAt ?? fallbackStart.current)) / 1000, t)}</span>
  </div>;
}
