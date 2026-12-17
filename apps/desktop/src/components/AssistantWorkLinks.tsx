import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, LoaderCircle, ChevronRight, CircleHelp, PauseCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import {
  isHistoricalWork,
  assistantWorkMeta,
  assistantWorkState,
  assistantWorkTitle,
  scheduleBoundedCollaborationRead,
  type AssistantWorkLink,
} from "../lib/assistant-work-links";
import {
  formatWorkElapsed,
  resolveAssistantWorkLiveState,
  type AssistantWorkOverviewState,
} from "../lib/assistant-work-overview";
import "./assistant-work-links.css";
import { ManualContinuationAction } from "./ManualContinuationAction";

type Visibility = { onVisibility?: (id: string, hidden: boolean) => void };

export function AssistantWorkLinks({ links, onVisibility }: { links: AssistantWorkLink[] } & Visibility) {
  return links.map(link => <WorkLink key={link.messageId} link={link} onVisibility={onVisibility} />);
}

function WorkLink({ link, onVisibility }: { link: AssistantWorkLink } & Visibility) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [failedRead, setFailedRead] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [nowMs, setNowMs] = useState(0);
  const activeSinceRef = useRef<number | null>(null);
  useEffect(() => {
    setSummary(undefined); setFailedRead(false);
    let terminal = false;
    let unavailable = false;
    let returned = false;
    return observeSessionCollaboration({
      sessionId: link.sessionId,
      read: id => scheduleBoundedCollaborationRead(() => api.getSessionCollaboration(id, link.messageId)),
      isVisible: () => !terminal && !unavailable && document.visibilityState !== "hidden",
      refreshMs: () => returned ? 30_000 : 4_000,
      onSummary: next => {
        setSummary(next); setFailedRead(false); unavailable = false;
        const state = assistantWorkState(next, link.messageId);
        returned = state === "returned";
        terminal = ["paused", "failed", "cancelled", "interrupted"].includes(state);
      },
      onUnavailable: () => {
        // Stop polling permanently only for deleted/missing sessions; keep live
        // sessions polling so transient slow reads (>5s) recover automatically.
        const stillExists = Boolean(
          useAppStore.getState?.().sessions?.some(item => item.id === link.sessionId),
        );
        if (!stillExists) unavailable = true;
        setFailedRead(true);
      },
    });
  }, [link.messageId, link.sessionId, retryNonce]);
  const session = useAppStore(state => state.sessions.find(item => item.id === link.sessionId));
  const owner = useAppStore(state => state.activeSessionId);
  const isRunning = useAppStore(state => Boolean(state.runningSessions?.[link.sessionId]));
  const hasPendingPermission = useAppStore(state => Boolean(state.pendingPermissions?.[link.sessionId]?.length));
  const state = failedRead
    ? (hasPendingPermission ? "waiting_permission" : isRunning ? "running" : "unavailable")
    : summary === undefined
      ? (hasPendingPermission ? "waiting_permission" : isRunning ? "running" : "loading")
      : resolveAssistantWorkLiveState(
          assistantWorkState(summary, link.messageId) as AssistantWorkOverviewState,
          { hasReceipt: true, isRunning, hasPendingPermission },
        );
  const active = state === "loading" || state === "queued" || state === "running" || state === "retrying";
  const liveInFlight = ["queued", "running", "retrying", "waiting_permission"].includes(state);
  const taskCreatedMs = summary?.currentTask?.messageId === link.messageId
    ? Date.parse(summary.currentTask.createdAt)
    : Number.NaN;
  useEffect(() => {
    if (!liveInFlight) {
      activeSinceRef.current = null;
      return;
    }
    if (Number.isFinite(taskCreatedMs)) {
      activeSinceRef.current = taskCreatedMs;
    } else if (activeSinceRef.current === null) {
      activeSinceRef.current = Date.now();
    }
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [liveInFlight, taskCreatedMs]);
  const elapsedMs = liveInFlight && activeSinceRef.current !== null && nowMs > activeSinceRef.current
    ? nowMs - activeSinceRef.current
    : 0;
  const elapsedSuffix = elapsedMs >= 5_000 ? ` · ${formatWorkElapsed(elapsedMs)}` : "";
  const hidden = isHistoricalWork(state) && !(link.keepCompleted && (state === "returned" || state === "cancelled"));
  useLayoutEffect(() => {
    if (!hidden || !onVisibility) return;
    onVisibility(link.messageId, true);
    return () => onVisibility(link.messageId, false);
  }, [hidden, link.messageId, onVisibility]);
  if (hidden) return null;
  const failed = ["failed", "cancelled", "interrupted", "unavailable", "waiting_permission"].includes(state);
  const baseLabel = t({
    loading: "sessionCollaboration.loading",
    unavailable: "sessionCollaboration.unavailable",
    waiting_permission: "sessionCollaboration.statusPermission",
    paused: "sessionCollaboration.statusPaused",
    queued: "sessionCollaboration.statusQueued",
    retrying: "sessionCollaboration.statusRetrying",
    running: "sessionCollaboration.statusRunning",
    returned: "sessionCollaboration.statusCompleted",
    cancelled: "sessionCollaboration.statusCancelled",
    failed: "sessionCollaboration.statusFailed",
    interrupted: "sessionCollaboration.statusInterrupted",
    unknown: "sessionCollaboration.statusReceiptUnknown",
  }[state]);
  const label = state === "returned" || state === "cancelled" ? baseLabel : `${baseLabel}${elapsedSuffix}`;
  const Icon = state === "returned" ? CircleCheck : state === "paused" ? PauseCircle : active ? LoaderCircle : failed ? CircleAlert : CircleHelp;
  const title = assistantWorkTitle(link, summary?.title, session?.title);
  const meta = assistantWorkMeta(title, session);
  const originalTurnId = summary?.result?.messageId === link.messageId ? summary.result.turnId : undefined;
  const canRetry = state === "unavailable" && Boolean(session);
  const canStop = ["queued", "running", "retrying", "waiting_permission"].includes(state) && Boolean(session);
  const canFollowUp = Boolean(owner) && Boolean(session);
  const showHandback = state === "interrupted" && Boolean(owner);
  return <div className="assistant-work-links">
    <div
      className="assistant-work-pill"
      data-state={state}
      data-assistant-work-title={title}
      data-assistant-work-followup={canFollowUp ? "1" : undefined}
    >
      <button type="button" className="assistant-work-link" disabled={opening} aria-label={`${title}${meta ? ` · ${meta}` : ""} · ${label}，打开工作会话`}
        title={`${title}${meta ? ` · ${meta}` : ""} · ${label}`} onClick={() => {
          setOpening(true); setOpenError("");
          void useAppStore.getState().selectSession(link.sessionId).catch(() => setOpenError(t("sessionCollaboration.overviewOpenFailed")))
            .finally(() => setOpening(false));
        }}>
        <Icon size={16} className={active ? "assistant-work-spinner" : undefined} aria-hidden="true" />
        <span className="assistant-work-title">{title}</span>
        {meta && <span className="assistant-work-meta">{meta}</span>}
        <span className="assistant-work-state">{label}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
      {canStop && (
        <button type="button" className="assistant-work-inline-action" disabled={stopping}
          aria-label={t("sessionCollaboration.stopWorkAria", { name: title })}
          onClick={() => {
            if (stopping) return;
            setStopping(true); setOpenError("");
            void useAppStore.getState().abortSession(link.sessionId)
              .catch(() => setOpenError(t("sessionCollaboration.overviewStopFailed")))
              .finally(() => { setStopping(false); setRetryNonce(value => value + 1); });
          }}>
          {stopping ? t("sessionCollaboration.stoppingWork") : t("sessionCollaboration.stopWork")}
        </button>
      )}
      {canRetry && (
        <button type="button" className="assistant-work-inline-action" onClick={() => { setFailedRead(false); setRetryNonce(value => value + 1); }}>
          {t("sessionCollaboration.handbackRetry")}
        </button>
      )}
      {showHandback && owner && <ManualContinuationAction inline key={`${owner}:${link.messageId}`} request={{
        expectedSourceSessionId: owner, workerSessionId: link.sessionId, originalMessageId: link.messageId, originalTurnId: originalTurnId ?? null,
      }} />}
    </div>
    {openError && <span role="alert" className="assistant-work-error">{openError}</span>}
  </div>;
}
