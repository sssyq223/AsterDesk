import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";
import { useEffect, useState } from "react";
import { MessageSquare, CircleAlert, LoaderCircle, ChevronRight, CircleHelp, PauseCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { assistantWorkMeta, assistantWorkState, assistantWorkTitle, type AssistantWorkLink } from "../lib/assistant-work-links";
import "./assistant-work-links.css";
import { ManualContinuationAction } from "./ManualContinuationAction";

// Bound concurrent historical receipt reads so long assistant transcripts never
// saturate the Rust Host's general RPC semaphore.
const MAX_CONCURRENT_CARD_READS = 3;
let activeCardReads = 0;
const queuedCardReads: Array<() => void> = [];

function scheduleBoundedRead<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeCardReads++;
      Promise.resolve().then(run).then(resolve, reject).finally(() => {
        activeCardReads--;
        const next = queuedCardReads.shift();
        if (next) next();
      });
    };
    if (activeCardReads < MAX_CONCURRENT_CARD_READS) start();
    else queuedCardReads.push(start);
  });
}

export function AssistantWorkLinks({ links }: { links: AssistantWorkLink[] }) {
  return links.length ? <div className="assistant-work-links">{links.map(link => <WorkLink key={link.messageId} link={link} />)}</div> : null;
}
function WorkLink({ link }: { link: AssistantWorkLink }) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [failedRead, setFailedRead] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);
  useEffect(() => {
    setSummary(undefined); setFailedRead(false);
    let terminal = false;
    let unavailable = false;
    let returned = false;
    return observeSessionCollaboration({
      sessionId: link.sessionId,
      read: id => scheduleBoundedRead(() => api.getSessionCollaboration(id, link.messageId)),
      isVisible: () => !terminal && !unavailable && document.visibilityState !== "hidden",
      refreshMs: () => returned ? 30_000 : 4_000,
      onSummary: next => {
        setSummary(next); setFailedRead(false); unavailable = false;
        const state = assistantWorkState(next, link.messageId);
        returned = state === "returned";
        terminal = ["paused", "failed", "cancelled", "interrupted"].includes(state);
      },
      onUnavailable: () => {
        // Stop polling unavailable/deleted receipts instead of hammering the Host every 4s.
        unavailable = true;
        setFailedRead(true);
      },
    });
  }, [link.messageId, link.sessionId, retryNonce]);
  const state = failedRead ? "unavailable" : summary === undefined ? "loading" : assistantWorkState(summary, link.messageId);
  const active = state === "loading" || state === "queued" || state === "running" || state === "retrying";
  const failed = ["failed", "cancelled", "interrupted", "unavailable", "waiting_permission"].includes(state);
  const label = t({
    loading: "sessionCollaboration.loading",
    unavailable: "sessionCollaboration.unavailable",
    waiting_permission: "sessionCollaboration.statusPermission",
    paused: "sessionCollaboration.statusPaused",
    returned: "sessionCollaboration.statusReturned",
    queued: "sessionCollaboration.statusQueued",
    retrying: "sessionCollaboration.statusRetrying",
    running: "sessionCollaboration.statusRunning",
    failed: "sessionCollaboration.statusFailed",
    cancelled: "sessionCollaboration.statusCancelled",
    interrupted: "sessionCollaboration.statusInterrupted",
    unknown: "sessionCollaboration.statusReceiptUnknown",
  }[state]);
  const Icon = state === "paused" ? PauseCircle : state === "returned" ? MessageSquare : active ? LoaderCircle : failed ? CircleAlert : CircleHelp;
  const session = useAppStore(state => state.sessions.find(item => item.id === link.sessionId));
  const title = assistantWorkTitle(link, summary?.title, session?.title);
  const meta = assistantWorkMeta(title, session);
  const owner = useAppStore(state => state.activeSessionId);
  const originalTurnId = summary?.result?.messageId === link.messageId ? summary.result.turnId : undefined;
  const canRetry = state === "unavailable" && Boolean(session);
  const showHandback = state === "interrupted" && Boolean(owner);
  return <div>
    <div className="assistant-work-pill">
      <button type="button" className="assistant-work-link" disabled={opening} aria-label={`${title}${meta ? ` · ${meta}` : ""} · ${label}，打开工作会话`}
        title={`${title}${meta ? ` · ${meta}` : ""} · ${label}`} onClick={() => {
          setOpening(true); setOpenError("");
          void useAppStore.getState().selectSession(link.sessionId).catch(() => setOpenError("无法打开工作会话，请稍后重试"))
            .finally(() => setOpening(false));
        }}>
        <Icon size={17} className={active ? "assistant-work-spinner" : undefined} aria-hidden="true" />
        <span className="assistant-work-title">{title}</span>
        {meta && <span className="assistant-work-meta">{meta}</span>}
        <span className="assistant-work-state">{label}</span><ChevronRight size={15} aria-hidden="true" />
      </button>
      {canRetry && (
        <button type="button" className="assistant-work-inline-action" onClick={() => { setFailedRead(false); setRetryNonce(value => value + 1); }}>
          {t("sessionCollaboration.handbackRetry")}
        </button>
      )}
      {showHandback && owner && <ManualContinuationAction inline key={`${owner}:${link.messageId}`} request={{
        expectedSourceSessionId: owner, workerSessionId: link.sessionId, originalMessageId: link.messageId, originalTurnId: originalTurnId ?? null,
      }} />}
    </div>
    {openError && <span role="alert">{openError}</span>}
  </div>;
}
