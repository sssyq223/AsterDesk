import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import type { AssistantWorkLink } from "../lib/assistant-work-links";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAppStore } from "../stores/app-store";
import { ManualContinuationAction } from "./ManualContinuationAction";

type Props = {
  link: AssistantWorkLink;
  owner: string;
  title: string;
  label: string;
  state: string;
  model?: string;
  summary?: SessionCollaborationSummary;
  sessionExists: boolean;
  onClose: () => void;
  onRetry: () => void;
  restoreFocus: () => void;
};

/** Details observe the same exact receipt as the card; opening never dispatches work. */
export function AssistantWorkDetails({ link, owner, title, label, state, model, summary, sessionExists, onClose, onRetry, restoreFocus }: Props) {
  useBlockingOverlay();
  const { t } = useTranslation();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const restore = useRef(restoreFocus);
  const mounted = useRef(false);
  const busy = useRef(false);
  const [pending, setPending] = useState<"open" | "stop" | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState("");
  const canStop = sessionExists && ["queued", "running", "retrying", "waiting_permission"].includes(state);
  const canRetry = sessionExists && state === "unavailable";
  const result = summary?.result?.messageId === link.messageId ? summary.result : undefined;
  const taskText = link.taskText || (summary?.currentTask?.messageId === link.messageId ? summary.currentTask.text : undefined);

  useEffect(() => {
    const element = dialog.current!;
    const overflow = document.body.style.overflow;
    mounted.current = true;
    element.showModal();
    element.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    document.body.style.overflow = "hidden";
    return () => {
      mounted.current = false;
      element.close();
      document.body.style.overflow = overflow;
      restore.current();
    };
  }, []);
  useEffect(() => { if (!canStop) setConfirmStop(false); }, [canStop]);
  const isCurrent = () => mounted.current && useAppStore.getState().activeSessionId === owner;
  const act = async (action: "open" | "stop") => {
    if (busy.current || !isCurrent() || !sessionExists || (action === "stop" && (!canStop || !confirmStop))) return;
    busy.current = true;
    setPending(action); setError("");
    try {
      if (action === "stop") await useAppStore.getState().abortSession(link.sessionId);
      else await useAppStore.getState().selectSession(link.sessionId, { requireExisting: true });
      if (isCurrent()) {
        if (action === "open") onClose();
        else setConfirmStop(false);
      }
    } catch {
      if (isCurrent()) setError(t(action === "stop" ? "sessionCollaboration.overviewStopFailed" : "sessionCollaboration.overviewOpenFailed"));
    } finally {
      busy.current = false;
      if (isCurrent()) {
        setPending(null);
        if (action === "stop") onRetry();
      }
    }
  };

  return <dialog ref={dialog} className="assistant-work-details" aria-modal="true" aria-labelledby={`${id}-heading`}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (confirmStop && !pending) setConfirmStop(false); else onClose(); }}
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
    <header className="assistant-work-details-header">
      <h2 id={`${id}-heading`} tabIndex={-1}>{t("sessionCollaboration.workDetails")}</h2>
      <button type="button" onClick={onClose}>{t("common.close")}</button>
    </header>
    <div className="assistant-work-details-body">
      <h3>{title}</h3>
      <p className="assistant-work-details-status" role="status">{label}</p>
      {model && <p className="assistant-work-details-model">{t("sessionCollaboration.workModel", { model })}</p>}
      {taskText && <section aria-label={t("sessionCollaboration.taskMessage")}><pre>{taskText}</pre></section>}
      {result?.text && <section aria-label={t("sessionCollaboration.result")}><pre>{result.text}</pre></section>}
      {result?.error && <p className="assistant-work-error">{result.error}</p>}
      <p className="assistant-work-details-hint">{t("sessionCollaboration.workProcessHint")}</p>
      {!sessionExists && <p>{t("sessionCollaboration.sessionMissing")}</p>}
      {error && <p role="alert" className="assistant-work-error">{error}</p>}
      {confirmStop && canStop && <section className="assistant-work-stop-confirm" aria-label={t("sessionCollaboration.workStopConfirm")}>
        <p>{t("sessionCollaboration.workStopWarning")}</p>
        <div className="assistant-work-details-actions">
          <button type="button" disabled={Boolean(pending)} onClick={() => setConfirmStop(false)}>{t("common.cancel")}</button>
          <button type="button" disabled={Boolean(pending)} onClick={() => void act("stop")}>{pending === "stop" ? t("sessionCollaboration.stoppingWork") : t("sessionCollaboration.workStopConfirm")}</button>
        </div>
      </section>}
    </div>
    <footer className="assistant-work-details-actions">
      {sessionExists && <button type="button" disabled={Boolean(pending)} onClick={() => void act("open")}>{t("sessionCollaboration.workOpenSession")}</button>}
      {canRetry && <button type="button" disabled={Boolean(pending)} onClick={onRetry}>{t("sessionCollaboration.handbackRetry")}</button>}
      {canStop && !confirmStop && <button type="button" disabled={Boolean(pending)} onClick={() => { setError(""); setConfirmStop(true); }}>{t("sessionCollaboration.stopWork")}</button>}
      {state === "interrupted" && <ManualContinuationAction key={`${owner}:${link.messageId}`} request={{
        expectedSourceSessionId: owner, workerSessionId: link.sessionId, originalMessageId: link.messageId, originalTurnId: result?.turnId ?? null,
      }} />}
    </footer>
  </dialog>;
}
