import { useTranslation } from "react-i18next";

/** Occupies the same reply lane before visible assistant text arrives. */
export function AssistantWaitingBubble() {
  const { t } = useTranslation();
  return <div className="assistant-chat-bubble assistant-chat-pending" role="status" aria-label={t("chat.running")}>
    <span className="working-indicator-mark" aria-hidden="true"><span /><span /><span /></span>
  </div>;
}
