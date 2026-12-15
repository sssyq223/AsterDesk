import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { assistantWorkLink } from "../lib/assistant-work-links";
import { useAssistantTaskSnapshot } from "../lib/use-assistant-task-snapshot";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAppStore } from "../stores/app-store";
import { CentralDialog } from "./CentralDialog";
import { ProposalCard } from "./AssistantProposalCard";
import { AssistantPanelView } from "./AssistantPanel";
import { AssistantReminderPopover } from "./AssistantReminderPopover";
import { AssistantTaskCard } from "./AssistantTaskCard";
import { AssistantWorkOverview } from "./AssistantWorkOverview";
import { Button } from "./ui";
import "./assistant-chat-tasks.css";

/** Mounted only while open: native views must not cover the confirmation. */
function ProposalDialog({ children, busy, onClose }: {
  children: React.ReactNode; busy: boolean; onClose: () => void;
}) {
  const root = useRef<HTMLElement>(null);
  useBlockingOverlay();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    root.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
    };
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, [onClose]);
  return <CentralDialog onClose={onClose}>
    <section ref={root} tabIndex={-1} onKeyDown={event => {
        if (event.key !== "Tab") return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')).filter(node => node.getClientRects().length > 0);
        const first = items[0], last = items.at(-1);
        if (!first || !last) { event.preventDefault(); return; }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === event.currentTarget)) { event.preventDefault(); first.focus(); }
      }} className="dialog assistant-task-dialog" role="dialog" aria-modal="true" aria-label="确认助手任务" aria-busy={busy}>
      <header className="assistant-task-dialog-header"><h2>确认助手任务</h2><Button disabled={busy} onClick={onClose}>关闭</Button></header>
      <div className="assistant-task-dialog-body">{children}</div>
    </section>
  </CentralDialog>;
}

/** This controller never inserts task history or variable-height cards into the transcript. */
export function AssistantChatTasks({ sessionId }: { sessionId: string }) {
  const taskSource = useAssistantTaskSnapshot();
  const { snapshot, busy, error, mutate, refresh } = taskSource;
  const [open, setOpen] = useState(false);
  const [managing, setManaging] = useState<{ initialTaskId?: string; initialTab?: "tasks" | "reports" | "reminders" } | null>(null);
  const taskTrigger = useRef<HTMLButtonElement>(null);
  const restoreTaskFocus = useRef(false);
  const operation = useRef(false);
  const source = snapshot?.sessions.find(s => s.sessionId === sessionId);
  const proposals = source ? snapshot?.proposals?.filter(p => p.sourceSessionId === sessionId) ?? [] : [];
  const tasks = snapshot?.tasks?.filter(task => task.sourceSessionId === sessionId) ?? [];
  const sessionReminders = source
    ? (snapshot?.reminders ?? []).filter(r => r.sourceSessionId === sessionId)
    : [];
  const scheduledReminders = sessionReminders.filter(r => r.state === "scheduled" || r.state === "delivering");
  const hasDelegations = useAppStore(state => {
    const list = state.activeSessionId === sessionId ? state.messages : state.retainedTranscripts?.[sessionId];
    return Boolean(list?.some(message => Boolean(assistantWorkLink(message))));
  });
  const ids = JSON.stringify(proposals.map(p => p.requestId));
  useEffect(() => {
    const current: string[] = JSON.parse(ids);
    // Restored and newly arriving proposals never interrupt the conversation.
    if (!current.length) setOpen(false);
  }, [ids]);
  useEffect(() => {
    if (!managing && restoreTaskFocus.current) {
      restoreTaskFocus.current = false;
      taskTrigger.current?.focus({ preventScroll: true });
    }
  }, [managing]);
  const close = () => { if (!busy && !operation.current) setOpen(false); };
  const run = async (action: () => ReturnType<typeof api.assistantCreate>) => {
    if (busy || operation.current) return;
    operation.current = true;
    try { await mutate(action); } finally { operation.current = false; }
  };
  const unavailable = snapshot?.available === false;
  if (!managing && !proposals.length && !tasks.length && !scheduledReminders.length && !hasDelegations && !error && !unavailable) return null;
  return <>
    {managing && <AssistantPanelView taskSource={taskSource} initialTaskId={managing.initialTaskId} initialTab={managing.initialTab} onClose={() => setManaging(null)} />}
    {!open && !managing && createPortal(<div className="assistant-task-confirm-launcher">
      {hasDelegations && <AssistantWorkOverview sessionId={sessionId} onOpenPanel={() => setManaging({})} />}
      {!!proposals.length && <Button onClick={() => setOpen(true)} aria-haspopup="dialog">待确认 {proposals.length} · 展开</Button>}
      {!!tasks.length && <AssistantTaskCard tasks={tasks} triggerRef={taskTrigger} onOpen={initialTaskId => {
        restoreTaskFocus.current = true;
        setManaging({ initialTaskId });
      }} />}
      {!!scheduledReminders.length && <AssistantReminderPopover enabled={Boolean(snapshot?.primarySessionId)} reminders={sessionReminders} onChanged={async () => { await refresh(); }} />}
      {(error || unavailable) && <Button onClick={() => setOpen(true)}>任务状态暂不可用</Button>}
    </div>, document.body)}
    {open && <ProposalDialog busy={busy} onClose={close}>
      {error && <div role="alert"><p>{error}</p><Button disabled={busy} onClick={refresh}>重新读取状态</Button></div>}
      {unavailable && <p role="status">电脑后台暂不可用，任务记录仍保留。</p>}
      {proposals.map(p => <details key={p.requestId} className="assistant-proposal-fold">
        <summary><span>{p.title}</span><small>待确认 · 展开详情</small></summary>
        <ProposalCard proposal={p} projectPath={p.projectPath ?? source?.projectPath} busy={busy}
        onConfirm={(sessionId, independentReview) => { const { createdAt, candidates, ...input } = p; void run(() => api.assistantCreate({ ...input, sessionId, independentReview })); }}
        onDiscard={() => { void run(() => api.assistantControl({ id: p.requestId, action: "cancel" })); }} /></details>)}
    </ProposalDialog>}
  </>;
}
