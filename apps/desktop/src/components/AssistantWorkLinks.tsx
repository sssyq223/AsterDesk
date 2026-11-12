import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";
import { useEffect, useState } from "react";
import { MessageSquare, CircleAlert, LoaderCircle, ChevronRight, CircleHelp, PauseCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { assistantWorkState, assistantWorkTitle, type AssistantWorkLink } from "../lib/assistant-work-links";
import "./assistant-work-links.css";
import { ManualContinuationAction } from "./ManualContinuationAction";

export function AssistantWorkLinks({ links }: { links: AssistantWorkLink[] }) {
  return links.length ? <div className="assistant-work-links">{links.map(link => <WorkLink key={link.messageId} link={link} />)}</div> : null;
}
function WorkLink({ link }: { link: AssistantWorkLink }) {
  const { t } = useTranslation();
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [failedRead, setFailedRead] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  useEffect(() => {
    setSummary(undefined); setFailedRead(false);
    let terminal = false;
    let returned = false;
    return observeSessionCollaboration({
      sessionId: link.sessionId,
      read: id => api.getSessionCollaboration(id, link.messageId),
      isVisible: () => !terminal && document.visibilityState !== "hidden",
      refreshMs: () => returned ? 30_000 : 4_000,
      onSummary: next => {
        setSummary(next); setFailedRead(false);
        const state = assistantWorkState(next, link.messageId);
        returned = state === "returned";
        terminal = ["paused", "failed", "cancelled", "interrupted"].includes(state);
      },
      onUnavailable: () => setFailedRead(true),
    });
  }, [link.messageId, link.sessionId]);
  const state = failedRead ? "unknown" : assistantWorkState(summary, link.messageId);
  const active = state === "queued" || state === "running" || state === "retrying";
  const failed = ["failed", "cancelled", "interrupted"].includes(state);
  const label = t({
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
  const sessionTitle = useAppStore(state => state.sessions.find(session => session.id === link.sessionId)?.title);
  const title = assistantWorkTitle(link, summary?.title, sessionTitle);
  const owner = useAppStore(state => state.activeSessionId);
  const originalTurnId = summary?.result?.messageId === link.messageId ? summary.result.turnId : undefined;
  return <div>
    <button type="button" className="assistant-work-link" disabled={opening} aria-label={`${title} · ${label}，打开工作会话`}
      title={`${title} · ${label}`} onClick={() => {
        setOpening(true); setOpenError("");
        void useAppStore.getState().selectSession(link.sessionId).catch(() => setOpenError("无法打开工作会话，请稍后重试"))
          .finally(() => setOpening(false));
      }}>
      <Icon size={17} className={active ? "assistant-work-spinner" : undefined} aria-hidden="true" />
      <span className="assistant-work-title">{title}</span><span className="assistant-work-state">{label}</span><ChevronRight size={15} aria-hidden="true" />
    </button>
    {openError && <span role="alert">{openError}</span>}
    {state === "interrupted" && owner && <ManualContinuationAction key={`${owner}:${link.messageId}`} request={{
      expectedSourceSessionId: owner, workerSessionId: link.sessionId, originalMessageId: link.messageId, originalTurnId: originalTurnId ?? null,
    }} />}
  </div>;
}
