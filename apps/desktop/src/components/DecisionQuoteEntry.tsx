import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { DecisionQuote } from "@asterdesk/chat-ui/transcript";
import { readDecisionRecord } from "../lib/decision-record";
import { DecisionHistory } from "./DecisionHistory";

type DecisionQuoteEntryProps = { sessionId: string | undefined; source: UiMessage };

/**
 * Terminal question rows render one user-side quote bubble per question when the
 * persisted record is complete. Truncated or legacy rows keep the existing
 * receipt, which hydrates exact details on click, so one row never renders twice.
 */
export function DecisionQuoteEntry({ sessionId, source }: DecisionQuoteEntryProps) {
  const { t } = useTranslation();
  const record = readDecisionRecord(source);
  if (!record) return <DecisionHistory sessionId={sessionId} source={source} />;
  return <DecisionQuote {...record} t={t} />;
}
