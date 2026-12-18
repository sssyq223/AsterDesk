import { useEffect, useId, useRef, useState } from "react";
import { ArrowRight, Check, CircleAlert, CircleHelp, LoaderCircle, X } from "lucide-react";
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
  elapsed?: string;
  summary?: SessionCollaborationSummary;
  sessionExists: boolean;
  onClose: () => void;
  onRetry: () => void;
  restoreFocus: () => void;
};

/** Details observe the same exact receipt as the card; opening never dispatches work. */
export function AssistantWorkDetails({ link, owner, title, label, state, model, elapsed, summary, sessionExists, onClose, onRetry, restoreFocus }: Props) {
  useBlockingOverlay();
  const { t, i18n } = useTranslation();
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
  const task = summary?.currentTask?.messageId === link.messageId ? summary.currentTask : undefined;
  const taskText = link.taskText || task?.text;
  const requestedAt = task?.createdAt && Number.isFinite(Date.parse(task.createdAt)) ? new Date(task.createdAt) : undefined;
  const ProgressIcon = state === "returned" ? Check : ["running", "retrying", "queued"].includes(state) ? LoaderCircle : ["failed", "cancelled", "interrupted", "waiting_permission"].includes(state) ? CircleAlert : CircleHelp;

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

  return <dialog ref={dialog} className="assistant-work-details" data-state={state} aria-modal="true" aria-labelledby={`${id}-heading`}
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
      <button type="button" className="assistant-work-details-close" aria-label={t("common.close")} onClick={onClose}><X size={16} aria-hidden="true" /></button>
    </header>
    <div className="assistant-work-details-body">
      <p className="assistant-work-details-status" role="status"><span aria-hidden="true" />{label}</p>
      <h3>{title}</h3>
      {taskText && <p className="assistant-work-details-objective" aria-label={t("sessionCollaboration.taskMessage")}>{taskText}</p>}
      <section aria-labelledby={`${id}-info`}>
        <h4 id={`${id}-info`}>{t("sessionCollaboration.workInfo")}</h4>
        <dl className="assistant-work-details-metadata">
          {model && <div><dt>{t("sessionCollaboration.workModelLabel")}</dt><dd>{model}</dd></div>}
          {requestedAt && <div><dt>{t("sessionCollaboration.workRequestedAt")}</dt><dd><time dateTime={requestedAt.toISOString()}>{new Intl.DateTimeFormat(i18n.language, { dateStyle: "short", timeStyle: "short" }).format(requestedAt)}</time></dd></div>}
          {elapsed && <div><dt>{t("sessionCollaboration.workElapsed")}</dt><dd>{elapsed}</dd></div>}
          {(link.taskTitle?.trim() || taskText?.trim()) && <div><dt>{t("sessionCollaboration.workTaskName")}</dt><dd>{t(link.taskTitle?.trim() ? "sessionCollaboration.workNameExplicit" : "sessionCollaboration.workNameDerived")}</dd></div>}
        </dl>
      </section>
      <section aria-labelledby={`${id}-progress`}>
        <h4 id={`${id}-progress`}>{t("sessionCollaboration.workProgress")}</h4>
        <ol className="assistant-work-details-progress">
          {task && <li><Check size={14} aria-hidden="true" /><span>{t("sessionCollaboration.workReceived")}</span></li>}
          <li><ProgressIcon size={14} aria-hidden="true" className={["running", "retrying"].includes(state) ? "assistant-work-spinner" : undefined} /><span>{label}</span></li>
        </ol>
        {result?.text && <section aria-label={t("sessionCollaboration.result")}><pre>{result.text}</pre></section>}
        {result?.error && <p className="assistant-work-error">{result.error}</p>}
        <p className="assistant-work-details-hint">{t("sessionCollaboration.workProcessHint")}</p>
      </section>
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
      {sessionExists && <button type="button" className="assistant-work-details-primary" disabled={Boolean(pending)} onClick={() => void act("open")}>{t("sessionCollaboration.workOpenSession")}<ArrowRight size={14} aria-hidden="true" /></button>}
      {canRetry && <button type="button" disabled={Boolean(pending)} onClick={onRetry}>{t("sessionCollaboration.handbackRetry")}</button>}
      {canStop && !confirmStop && <button type="button" className="assistant-work-details-danger" disabled={Boolean(pending)} onClick={() => { setError(""); setConfirmStop(true); }}>{t("sessionCollaboration.stopWork")}</button>}
      {state === "interrupted" && <ManualContinuationAction key={`${owner}:${link.messageId}`} request={{
        expectedSourceSessionId: owner, workerSessionId: link.sessionId, originalMessageId: link.messageId, originalTurnId: result?.turnId ?? null,
      }} />}
    </footer>
  </dialog>;
}
