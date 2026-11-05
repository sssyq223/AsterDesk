import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { DecisionReceipt } from "@asterdesk/chat-ui/transcript";
import { useToolMessageDetail } from "../hooks/use-tool-message-detail";
import { readDecisionRecord } from "../lib/decision-record";

type DecisionHistoryProps = { sessionId: string | undefined; source: UiMessage };

/** Session-scoped, display-only history; no pending requests or resolution API. */
export function DecisionHistory(props: DecisionHistoryProps) {
  return <DecisionHistorySource key={JSON.stringify([props.sessionId, props.source.id])} {...props} />;
}

function DecisionHistorySource({ sessionId, source }: DecisionHistoryProps) {
  const { t } = useTranslation();
  // Keep the open intent tied to the exact snapshot, not merely its durable ID.
  const [openedSource, setOpenedSource] = useState<UiMessage | null>(null);
  const open = Boolean(sessionId && openedSource === source);
  const detail = useToolMessageDetail(sessionId, source, open);
  const record = readDecisionRecord(detail.message);
  const close = () => setOpenedSource(null);

  if (record) return <DecisionReceipt {...record} t={t} initiallyOpen={Boolean(source.displayTruncated && open)} />;

  return <div className="asktool-decision-receipt chat-ui">
    <button type="button" className="asktool-decision-trigger" disabled={!sessionId} aria-expanded={open}
      onClick={() => setOpenedSource(open ? null : source)}>
      <svg className="asktool-decision-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3" /><path d="M8 9h8M8 15h5" /></svg>
      <span className="asktool-decision-title">{t("askTool.decisionHistory", { defaultValue: "View decision history" })}</span>
      <span className="asktool-decision-status">{t("askTool.historyDetails", { defaultValue: "View original" })}</span>
      <svg className="asktool-decision-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
    </button>
    {open && <div>
      <p role="status">{detail.busy
        ? t("askTool.historyLoading", { defaultValue: "Loading original decision…" })
        : t("askTool.historyUnavailable", { defaultValue: "Original decision details are unavailable. No answer can be confirmed." })}</p>
      {source.displayTruncated && !detail.busy && <button type="button" onClick={detail.retry}>
        {t("common.retry", { defaultValue: "Retry" })}
      </button>}
      <button type="button" onClick={close}>{t("common.close", { defaultValue: "Close" })}</button>
    </div>}
  </div>;
}
