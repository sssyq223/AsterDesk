import { observeSessionCollaboration } from "../features/sessions/session-collaboration-reader";
import { useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, LoaderCircle, ChevronRight, CircleHelp } from "lucide-react";
import type { SessionCollaborationSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { useAppStore } from "../stores/app-store";
import { assistantWorkState, assistantWorkTitle, type AssistantWorkLink } from "../lib/assistant-work-links";
import "./assistant-work-links.css";

export function AssistantWorkLinks({ links }: { links: AssistantWorkLink[] }) {
  return links.length ? <div className="assistant-work-links">{links.map(link => <WorkLink key={link.messageId} link={link} />)}</div> : null;
}
function WorkLink({ link }: { link: AssistantWorkLink }) {
  const [summary, setSummary] = useState<SessionCollaborationSummary>();
  const [failedRead, setFailedRead] = useState(false);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  useEffect(() => {
    setSummary(undefined); setFailedRead(false);
    let terminal = false;
    return observeSessionCollaboration({
      sessionId: link.sessionId,
      read: id => api.getSessionCollaboration(id, link.messageId),
      isVisible: () => !terminal && document.visibilityState !== "hidden",
      onSummary: next => {
        setSummary(next); setFailedRead(false);
        terminal = ["completed", "failed", "cancelled", "interrupted"].includes(assistantWorkState(next, link.messageId));
      },
      onUnavailable: () => setFailedRead(true),
    });
  }, [link.messageId, link.sessionId]);
  const state = failedRead ? "unknown" : assistantWorkState(summary, link.messageId);
  const active = state === "queued" || state === "running";
  const done = state === "completed";
  const failed = ["failed", "cancelled", "interrupted"].includes(state);
  const label = done ? "已完成" : state === "queued" ? "排队中" : active ? "进行中" : state === "failed" ? "失败" : state === "cancelled" ? "已取消" : state === "interrupted" ? "已中断" : "状态待确认";
  const Icon = done ? CheckCircle2 : active ? LoaderCircle : failed ? CircleAlert : CircleHelp;
  const sessionTitle = useAppStore(state => state.sessions.find(session => session.id === link.sessionId)?.title);
  const title = assistantWorkTitle(link, summary?.title, sessionTitle);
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
  </div>;
}
