import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@asterdesk/shared";
import { ToolDetailBlocks } from "../../../components/ToolDetails";
import { IconChevronRight, IconWrench } from "../../../components/icons";
import { useToolMessageDetail } from "../../../hooks/use-tool-message-detail";
import { assistantToolReceipt, assistantToolSummary } from "../../../lib/assistant-tool-receipt";
import { buildToolPresentation, type ToolBlock } from "../../../lib/tool-presentation";
import { toolIdentifier, toolOutcome } from "./assistant-execution";

/** Local overrides keep the dialog's section rules off reusable tool blocks. */
export function AssistantExecutionToolStyles() {
  return <style>{`
    .assistant-execution-tool-toggle {
      width: 100%; padding: 2px; border: 0; background: none; color: inherit;
      font: inherit; text-align: start; cursor: pointer; overflow-wrap: anywhere;
    }
    .assistant-execution-tool-toggle:focus-visible {
      outline: 2px solid var(--ds-accent); outline-offset: 3px; border-radius: var(--radius-sm);
    }
    .assistant-execution-tool-toggle > span { min-width: 0; }
    .assistant-execution-tool-body { min-width: 0; margin-top: 12px; }
    .assistant-execution-tool-body .tool-block {
      display: block; padding: 0; max-height: none; min-width: 0; margin-block: 12px;
    }
    .assistant-execution-tool-body .tool-row-content { max-width: 100%; overflow: auto; }
    .assistant-execution-tool-body .tool-field-value { overflow-wrap: anywhere; min-width: 0; }
  `}</style>;
}

export function AssistantExecutionTool({ sessionId, message, live, duration }: {
  sessionId: string; message: UiMessage; live: boolean; duration: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const detail = useToolMessageDetail(sessionId, message, open);
  const resolved = detail.message;
  const summary = assistantToolSummary(resolved);
  const outcome = toolOutcome(resolved, live);
  const ready = open && !resolved.displayTruncated;
  const statusKey = summary.receiptKey ?? outcome;
  const blocks: ToolBlock[] = [];
  if (ready) {
    // Show every supplied argument, including ones omitted by compact transcript heads.
    if (resolved.toolArgs !== undefined) blocks.push({ kind: "code", role: "input",
      text: JSON.stringify(resolved.toolArgs, null, 2), lang: "json", highlight: false });
    else blocks.push({ kind: "note", role: "input", text: t("assistantExecutionTools.noInput") });
    const receipt = assistantToolReceipt(resolved);
    // Keep every business-receipt field; generic error rendering may omit siblings.
    const result: ToolBlock[] = receipt
      ? [{ kind: "code", role: "output", text: JSON.stringify(receipt, null, 2), lang: "json", highlight: false }]
      : buildToolPresentation({ ...resolved, toolArgs: undefined });
    blocks.push(...result);
    if (resolved.error) blocks.push({ kind: "note", role: "error", text: resolved.error.message });
    if (!result.length && !resolved.error) blocks.push({ kind: "note", role: "output",
      text: t(resolved.toolStatus === "running" && live
        ? "assistantExecutionTools.waitingResult" : "assistantExecutionTools.noResult") });
  }
  return <li className="assistant-execution-tool" data-message-id={message.id}>
    <button type="button" className="assistant-execution-heading assistant-execution-tool-toggle"
      aria-expanded={open} aria-controls={open ? detailsId : undefined} onClick={() => setOpen(value => !value)}>
      <IconWrench size={15} />
      <span className="assistant-execution-kind">{t("chat.toolCall")}</span>
      <span>{summary.actionKey ? t(summary.actionKey) : toolIdentifier(resolved) ?? t("chat.toolCall")}</span>
      <span aria-hidden style={{ display: "inline-flex", transform: open ? "rotate(90deg)" : undefined }}><IconChevronRight size={12} /></span>
      {statusKey && <small role="status">{t(statusKey)}</small>}
      {duration && <small>{duration}</small>}
    </button>
    {open && <div id={detailsId} className="assistant-execution-tool-body" aria-busy={detail.busy}>
      {detail.busy ? <p role="status">{t("common.loading")}</p> : detail.error ? <div role="alert">
        <p>{t("assistantExecutionTools.loadFailed")}</p>
        <button type="button" onClick={detail.retry}>{t("common.retry")}</button>
      </div> : resolved.displayTruncated ? <p role="status">{t("assistantExecutionTools.unavailable")}</p>
        : <ToolDetailBlocks blocks={blocks} streaming={resolved.toolStatus === "running" && live} />}
    </div>}
  </li>;
}
