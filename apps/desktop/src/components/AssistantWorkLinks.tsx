import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";
import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, LoaderCircle, ChevronRight, CircleHelp, PauseCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import {
  assistantWorkCardTitle,
  assistantWorkState,
  scheduleBoundedCollaborationRead,
  type AssistantWorkLink,
} from "../lib/assistant-work-links";
import {
  formatWorkElapsed,
  resolveAssistantWorkLiveState,
  type AssistantWorkOverviewState,
} from "../lib/assistant-work-overview";
import "./assistant-work-links.css";
import { AssistantWorkDetails } from "./AssistantWorkDetails";

type Visibility = { onVisibility?: (id: string, hidden: boolean) => void };

export function AssistantWorkLinks({ links, onVisibility }: { links: AssistantWorkLink[] } & Visibility) {
  return links.map(link => <WorkLink key={link.messageId} link={link} onVisibility={onVisibility} />);
}

function WorkLink({ link }: { link: AssistantWorkLink } & Visibility) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [failedRead, setFailedRead] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [nowMs, setNowMs] = useState(0);
  const [detailsOwner, setDetailsOwner] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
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
  const title = assistantWorkCardTitle(link, summary?.title, session?.title, [session?.modelId, summary?.modelName, summary?.modelKey]) ?? t("sessionCollaboration.sessionTask");
  const canFollowUp = Boolean(owner) && Boolean(session);
  useEffect(() => { setDetailsOwner(null); }, [owner, link.messageId, link.sessionId]);
  return <div className="assistant-work-links">
    <div className="assistant-work-pill" data-state={state} data-assistant-work-title={title}
      data-assistant-work-followup={canFollowUp ? "1" : undefined}>
      <button ref={triggerRef} type="button" className="assistant-work-link" aria-haspopup="dialog"
        aria-label={t("sessionCollaboration.workDetailsAria", { name: title, status: label })}
        title={`${title} · ${label}`} onClick={() => setDetailsOwner(owner ?? null)}>
        <Icon size={16} className={active ? "assistant-work-spinner" : undefined} aria-hidden="true" />
        <span className="assistant-work-title">{title}</span>
        <span className="assistant-work-state">{label}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
    {owner && detailsOwner === owner && <AssistantWorkDetails key={`${owner}:${link.messageId}`}
      link={link} owner={owner} title={title} label={baseLabel} state={state} summary={summary}
      elapsed={elapsedMs >= 5_000 ? formatWorkElapsed(elapsedMs) : undefined}
      model={summary?.modelName || summary?.modelKey || session?.modelId}
      sessionExists={Boolean(session)} onClose={() => setDetailsOwner(null)}
      restoreFocus={() => triggerRef.current?.focus({ preventScroll: true })}
      onRetry={() => { setFailedRead(false); setRetryNonce(value => value + 1); }} />}
  </div>;
}
