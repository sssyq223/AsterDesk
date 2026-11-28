import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ManualContinuationRequest } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { createManualContinuationFlow, type HandbackState } from "../lib/manual-continuation-flow";
import { useAppStore } from "../stores/app-store";
import "./manual-continuation.css";

/** Report text is an untrusted label, never markup or a technical identity. */
export function continuationReportLabel(report: string, ordinal: number): string {
  const line = report.split(/\r?\n/).find(line => line.trim())?.trim() ?? "";
  const characters = Array.from(line.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " "));
  return `${ordinal}. ${characters.slice(0, 70).join("")}${characters.length > 70 ? "…" : ""}`;
}

export function ManualContinuationAction({ request, inline = false }: { request: ManualContinuationRequest; inline?: boolean }) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<HandbackState>({ open: false, pending: false, failed: false, sent: false, loaded: false, candidates: [] });
  const flow = useMemo(() => createManualContinuationFlow(request, {
    activeSession: () => useAppStore.getState().activeSessionId,
    read: api.getManualContinuationCandidates, send: api.confirmManualContinuation, changed: setState,
  }), [request.expectedSourceSessionId, request.originalMessageId, request.originalTurnId, request.workerSessionId]);
  useEffect(() => { flow.resume(); return () => flow.dispose(); }, [flow]);
  return <>
    <button ref={trigger} className={inline ? "assistant-work-inline-action" : "manual-continuation-trigger"} type="button" disabled={state.pending} onClick={() => void flow.open()}>{t("sessionCollaboration.handbackOpen")}</button>
    {state.open && <ContinuationDialog state={state} flow={flow} restoreFocus={() => trigger.current?.focus({ preventScroll: true })} />}
  </>;
}

function ContinuationDialog({ state, flow, restoreFocus }: {
  state: HandbackState; flow: ReturnType<typeof createManualContinuationFlow>; restoreFocus: () => void;
}) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const restore = useRef(restoreFocus);
  useEffect(() => {
    const element = dialog.current!;
    const overflow = document.body.style.overflow;
    element.showModal();
    element.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    document.body.style.overflow = "hidden";
    return () => {
      element.close();
      document.body.style.overflow = overflow;
      restore.current();
    };
  }, []);
  const selected = state.candidates.find(candidate => candidate.reportMessageId === state.selected);
  return <dialog ref={dialog} className="manual-continuation-dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); flow.close(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key !== "Tab") return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), [tabindex="0"]'));
      const first = controls[0], last = controls[controls.length - 1];
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement?.tagName === "H2")) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    }}>
    <header className="manual-continuation-header">
      <h2 id={`${id}-title`} tabIndex={-1}>{t("sessionCollaboration.handbackOpen")}</h2>
      <button type="button" disabled={state.pending} onClick={() => flow.close()}>{t("common.close")}</button>
    </header>
    <div className="manual-continuation-body" aria-busy={state.pending}>
      <p id={`${id}-description`}>{t("sessionCollaboration.handbackDisclosure")}</p>
      {state.pending && <p role="status">{t("sessionCollaboration.loading")}</p>}
      {state.sent ? <p role="status">{t("sessionCollaboration.handbackSent")}</p> : <>
        {state.loaded && !state.candidates.length && <p>{t("sessionCollaboration.handbackEmpty")}</p>}
        {state.candidates.length > 0 && <label className="manual-continuation-selection">{t("sessionCollaboration.handbackSelect")}
          <select className="field-select" value={state.selected ?? ""} disabled={state.pending} onChange={event => flow.select(event.target.value)}>
            <option value="" disabled>{t("sessionCollaboration.handbackSelect")}</option>
            {state.candidates.map((candidate, index) => <option key={candidate.reportMessageId} value={candidate.reportMessageId}>
              {continuationReportLabel(candidate.report, index + 1)}
            </option>)}
          </select>
        </label>}
        {selected && <pre className="manual-continuation-preview" tabIndex={0}>{selected.report}</pre>}
      </>}
      {state.failed && <p role="alert">{t("sessionCollaboration.handbackError")}</p>}
    </div>
    <footer className="manual-continuation-footer">
      {state.failed && !state.loaded && <button type="button" disabled={state.pending} onClick={() => void flow.open()}>{t("sessionCollaboration.handbackRetry")}</button>}
      {!state.sent && <button className="manual-continuation-confirm" type="button" disabled={!selected || state.pending} onClick={() => void flow.confirm()}>{t("sessionCollaboration.handbackConfirm")}</button>}
    </footer>
  </dialog>;
}