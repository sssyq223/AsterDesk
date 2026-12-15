import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { AssistantRemindersPanel } from "./AssistantRemindersPanel";
import { CentralDialog } from "./CentralDialog";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { useAssistantTaskSnapshot } from "../lib/use-assistant-task-snapshot";
import { api } from "../lib/api";
import { buildAssistantWorkOverview } from "../lib/assistant-work-overview";
import { useAppStore } from "../stores/app-store";
import { Button } from "./ui";
import { canAcceptAssistantTask, type AssistantTaskView, type ProjectRecord } from "@asterdesk/shared";
import { assistantTaskStatusKey, isOpenAssistantTask } from "./AssistantTaskCard";
import "./assistant-panel.css";
import { ProposalCard, TaskConsent } from "./AssistantProposalCard";
import { AssistantEnvironmentSettings } from "./AssistantChatIdentity";

const date = (value?: number) => value ? new Date(value).toLocaleString() : "未设置";
type PanelTab = "tasks" | "reports" | "reminders" | "settings";
const panelTabs: PanelTab[] = ["tasks", "reports", "reminders", "settings"];

export function AssistantPanel({ onClose, initialTab }: { onClose: () => void; initialTab?: PanelTab }) {
  const taskSource = useAssistantTaskSnapshot();
  return <AssistantPanelView onClose={onClose} taskSource={taskSource} initialTab={initialTab} />;
}

/** The chat launcher already owns a live source. Only the standalone menu needs its own. */
export function AssistantPanelView({ onClose, taskSource, initialTaskId, initialTab }: {
  onClose: () => void;
  taskSource: ReturnType<typeof useAssistantTaskSnapshot>;
  initialTaskId?: string;
  initialTab?: PanelTab;
}) {
  const { t } = useTranslation();
  const { snapshot, mutate, refresh } = taskSource;
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [project, setProject] = useState("");
  const [activeTab, setActiveTab] = useState<PanelTab>(initialTab ?? "tasks");
  const [running, setBusy] = useState(false);
  const [localError, setError] = useState("");
  const busy = running || taskSource.busy;
  const error = localError || taskSource.error;
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [acceptance, setAcceptance] = useState("");
  const [report, setReport] = useState("");
  const [independentReview, setIndependentReview] = useState(false);
  const [consent, setConsent] = useState(false);
  const request = useRef(crypto.randomUUID());
  const dialog = useRef<HTMLDialogElement>(null);
  const initialTask = useRef<HTMLElement>(null);
  const busyRef = useRef(false);
  const selectSession = useAppStore(s => s.selectSession);
  const setPage = useAppStore(s => s.setPage);
  const abortSession = useAppStore(s => s.abortSession);
  useBlockingOverlay();
  const activeSessionId = useAppStore(s => s.activeSessionId);
  const sessions = useAppStore(s => s.sessions);
  const runningSessions = useAppStore(s => s.runningSessions);
  const pendingPermissions = useAppStore(s => s.pendingPermissions);
  const settingsSessionId = snapshot?.sessions.find(s => s.sessionId === activeSessionId)?.sessionId ?? snapshot?.sessions.at(-1)?.sessionId;
  const primarySessionId = snapshot?.primarySessionId ?? settingsSessionId;
  const primaryMessages = useAppStore(s => primarySessionId ? (s.activeSessionId === primarySessionId ? s.messages : s.retainedTranscripts[primarySessionId]) : undefined);
  const delegatedWork = useMemo(() => buildAssistantWorkOverview({ messages: primaryMessages, sessions, runningSessions, pendingPermissions, maxItems: 8 }), [primaryMessages, sessions, runningSessions, pendingPermissions]);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.show();
    const target = initialTask.current;
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
    } else {
      dialog.current?.focus();
    }
    let disposed = false;
    void api.listProjects().then(result => {
      if (!disposed) {
        setProjects(result.projects);
        setProject(result.projects[0]?.path || "");
      }
    }).catch(cause => { if (!disposed) setError(String(cause)); });
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busyRef.current) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", escape);
    return () => {
      disposed = true;
      document.removeEventListener("keydown", escape);
      dialog.current?.close();
      previous?.focus();
    };
  }, []);

  async function run(fn: () => Promise<unknown>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await fn(); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function navigate(id: string) { await selectSession(id); setPage("chat"); onClose(); }
  function control(task: AssistantTaskView, action: "pause" | "resume" | "complete" | "cancel", sessionId?: string) {
    void run(() => mutate(() => api.assistantControl({ id: task.id, action, sessionId })));
  }
  function moveTab(event: ReactKeyboardEvent<HTMLButtonElement>, current: PanelTab) {
    const index = panelTabs.indexOf(current);
    const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % panelTabs.length
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index + panelTabs.length - 1) % panelTabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? panelTabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setActiveTab(panelTabs[next]);
    document.getElementById("assistant-panel-tab-" + panelTabs[next])?.focus();
  }

  const managedCount = snapshot?.tasks.filter(isOpenAssistantTask).length ?? 0;
  const taskCount = managedCount + (snapshot?.proposals?.length ?? 0) + delegatedWork.active;
  const reportCount = snapshot?.reports.length ?? 0;
  const reminderCount = snapshot?.reminders?.filter(reminder => reminder.state === "scheduled" || reminder.state === "delivering").length ?? 0;
  const tabs = [
    { id: "tasks" as const, label: t("assistantPanel.tabs.tasks", { defaultValue: "任务" }), count: taskCount },
    { id: "reports" as const, label: t("assistantPanel.tabs.reports", { defaultValue: "汇报" }), count: reportCount },
    { id: "reminders" as const, label: t("assistantPanel.tabs.reminders", { defaultValue: "提醒" }), count: reminderCount },
    { id: "settings" as const, label: t("assistantPanel.tabs.settings", { defaultValue: "设置" }), count: 0 },
  ];

  return <CentralDialog onClose={() => { if (!busyRef.current) onClose(); }}>
    <dialog ref={dialog} id="assistant-task-panel" className="assistant-panel" aria-modal="true" tabIndex={-1} aria-labelledby="assistant-title" onKeyDown={event => {
      if (event.key !== "Tab") return;
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')).filter(node => node.getClientRects().length > 0);
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === event.currentTarget)) { event.preventDefault(); first.focus(); }
    }} onCancel={event => { event.preventDefault(); if (!busyRef.current) onClose(); }}>
      <header>
        <div><h2 id="assistant-title">{t("assistantPanel.title", { defaultValue: "任务与汇报" })}</h2><p>{t("assistantPanel.subtitle", { defaultValue: "个人助手 · 任务管理" })}</p></div>
        <Button disabled={busy} onClick={onClose}>{t("assistantPanel.close", { defaultValue: "关闭" })}</Button>
      </header>
      <nav className="assistant-panel-tabs" role="tablist" aria-label={t("assistantPanel.tabs.ariaLabel", { defaultValue: "助手管理分区" })}>
        {tabs.map(tab => <button key={tab.id} id={"assistant-panel-tab-" + tab.id} className="assistant-panel-tab" type="button" role="tab" aria-selected={activeTab === tab.id} aria-controls={"assistant-panel-tabpanel-" + tab.id} tabIndex={activeTab === tab.id ? 0 : -1} onClick={() => setActiveTab(tab.id)} onKeyDown={event => moveTab(event, tab.id)}>
          <span>{tab.label}</span>{tab.count > 0 && <span className="assistant-panel-tab-count" aria-label={String(tab.count)}>{tab.count}</span>}
        </button>)}
      </nav>
      <div className="assistant-panel-body">
        {(error || (snapshot && !snapshot.available)) && <div className="assistant-panel-status">
          {error && <p role="alert" className="assistant-error">{error}</p>}
          {snapshot && !snapshot.available && <p role="status">电脑后台暂不可用，任务记录仍保留，恢复后继续检查。</p>}
        </div>}
        <div className="assistant-panel-views">
          <div className="assistant-panel-view" role="tabpanel" id="assistant-panel-tabpanel-tasks" aria-labelledby="assistant-panel-tab-tasks" hidden={activeTab !== "tasks"} tabIndex={0}>
            <section className="assistant-panel-intro"><h3>交办工作</h3><p className="assistant-hint">在聊天中告诉助手你想做什么，由它安排和跟进。需要你确认时，任务提案会显示在这里。</p><Button variant="primary" disabled={busy} onClick={() => void run(async () => { const source = await api.assistantOpen(); await navigate(source.sessionId); })}>打开助手会话</Button></section>
            {!!snapshot?.proposals?.length && <section><div className="assistant-section-heading"><h3>待确认的任务提案</h3><span className="assistant-count">{snapshot.proposals.length}</span></div><p>助手只保存了提案，尚未授权或派工。</p>{snapshot.proposals.map(proposal => <ProposalCard key={proposal.requestId} proposal={proposal} projectPath={proposal.projectPath ?? snapshot.sessions.find(session => session.sessionId === proposal.sourceSessionId)?.projectPath} busy={busy} onConfirm={(sessionId, independentReview) => void run(() => mutate(() => {
              const { createdAt, candidates, ...input } = proposal;
              return api.assistantCreate({ ...input, sessionId, independentReview });
            }))} onDiscard={() => void run(() => mutate(() => api.assistantControl({ id: proposal.requestId, action: "cancel" })))} />)}</section>}
            {!!delegatedWork.items.length && <section aria-labelledby="assistant-delegated-title"><div className="assistant-section-heading"><h3 id="assistant-delegated-title">{t("sessionCollaboration.overviewSectionTitle")}</h3><span className="assistant-count">{delegatedWork.active || delegatedWork.total}</span></div>
              {delegatedWork.items.map(item => <article key={item.messageId} className="assistant-task" data-state={item.state === "waiting_permission" ? "needs_confirmation" : item.state}><div className="assistant-task-heading"><strong>{item.title}</strong><span>{t({ waiting_permission: "sessionCollaboration.statusPermission", running: "sessionCollaboration.statusRunning", queued: "sessionCollaboration.statusQueued", retrying: "sessionCollaboration.statusRetrying", returned: "sessionCollaboration.statusReturned", paused: "sessionCollaboration.statusPaused", failed: "sessionCollaboration.statusFailed", cancelled: "sessionCollaboration.statusCancelled", interrupted: "sessionCollaboration.statusInterrupted", unknown: "sessionCollaboration.statusReceiptUnknown" }[item.state])}</span></div><small>{[item.projectLabel ?? t("sessionCollaboration.overviewNonProject"), item.modelLabel].filter(Boolean).join(" · ")}</small><div className="assistant-task-actions">{item.sessionExists && <Button variant={item.state === "waiting_permission" ? "primary" : "secondary"} disabled={busy} onClick={() => void run(() => navigate(item.sessionId))}>{t("sessionCollaboration.overviewOpenSession")}</Button>}{item.isActive && item.sessionExists && <Button disabled={busy} onClick={() => void run(() => abortSession(item.sessionId))}>{t("sessionCollaboration.stopWork")}</Button>}</div></article>)}
            </section>}
            <section aria-labelledby="assistant-managed-title"><div className="assistant-section-heading"><h3 id="assistant-managed-title">管理中的任务</h3><span className="assistant-count">{managedCount}</span></div>
              {!snapshot ? <p>读取任务记录…</p> : !snapshot.tasks.length && !snapshot.pending.length ? <div className="assistant-empty"><strong>还没有任务</strong><p className="assistant-hint">{t("assistantPanel.emptyTaskHint", { defaultValue: "确认提案时可选择工作会话，也可以按需开启独立评审。" })}</p></div> : null}
              {snapshot?.pending.map(record => <article className="assistant-task" key={record.id}><strong>{record.title}</strong><p>{record.error}</p>{!record.cancelled && <Button disabled={busy} onClick={() => void run(() => mutate(() => api.assistantControl({ id: record.id, action: "cancel" })))}>取消登记</Button>}</article>)}
              {snapshot?.tasks.map(task => <article key={task.id}
                ref={task.id === initialTaskId ? initialTask : undefined}
                tabIndex={task.id === initialTaskId ? -1 : undefined}
                aria-label={task.title}
                className="assistant-task" data-state={task.state}>
                <div className="assistant-task-heading"><strong>{task.title}</strong><span>{t(assistantTaskStatusKey(task))}</span></div>
                <small>{task.projectPath}</small><p>{task.reason}</p><div className="assistant-task-actions"><Button disabled={busy} onClick={() => void run(() => navigate(task.sourceSessionId))}>助手会话</Button>{task.workSessionId && <Button disabled={busy} onClick={() => void run(() => navigate(task.workSessionId!))}>工作会话</Button>}{task.phase === "review" && task.receipt && <Button disabled={busy} onClick={() => void run(() => navigate(task.receipt!.sessionId))}>评审会话</Button>}{!["completed", "cancelled", "cancelling", "paused"].includes(task.state) && <Button disabled={busy} onClick={() => control(task, "pause")}>暂停调度</Button>}{(task.state === "paused" || (task.state === "needs_confirmation" && task.resumeState)) && <Button disabled={busy} onClick={() => control(task, "resume")}>恢复检查</Button>}{!["completed", "cancelled", "cancelling"].includes(task.state) && <Button disabled={busy} onClick={() => control(task, "cancel")}>取消任务</Button>}{canAcceptAssistantTask(task) && <Button disabled={busy} variant="primary" onClick={() => control(task, "complete")}>{t("assistantPanel.acceptTask", { defaultValue: "我已核验，确认完成" })}</Button>}</div>{task.state === "needs_confirmation" && task.candidates && <div className="assistant-candidates"><p>请选择要复用的上下文，或新建独立会话：</p>{task.candidates.map(candidate => <Button key={candidate.sessionId} disabled={busy} onClick={() => control(task, "resume", candidate.sessionId)}>{candidate.summary}</Button>)}<Button disabled={busy} onClick={() => control(task, "resume")}>新开会话</Button></div>}<details><summary>任务详情与记录</summary><p>{task.objective}</p><p>验收：{task.acceptance}</p><p>汇报：{date(task.reportAt)} {task.reported ? "（已保存汇报）" : ""}</p>{task.retryAt && <p>下次重试：{date(task.retryAt)}</p>}{task.lastError && <p>{task.lastError}</p>}{task.reportError && <p>{task.reportError}</p>}{task.workSummary && <><h4>工作摘要</h4><pre>{task.workSummary}</pre></>}{task.reviewSummary && <><h4>评审摘要</h4><pre>{task.reviewSummary}</pre></>}{task.events.slice(-12).map((event, index) => <p key={index}><small>{date(event.at)} · {event.note}</small></p>)}</details></article>)}
            </section>
            <details className="assistant-panel-disclosure"><summary>新建任务</summary><form onSubmit={event => { event.preventDefault(); void run(async () => { if (!consent) throw Error("请确认后台授权范围"); const source = await api.assistantOpen(); const created = await mutate(() => api.assistantCreate({ requestId: request.current, sourceSessionId: source.sessionId, projectPath: project, title, objective, acceptance, independentReview, ...(report ? { reportAt: new Date(report).getTime() } : {}) })); if (!created) return; request.current = crypto.randomUUID(); setTitle(""); setObjective(""); setAcceptance(""); setReport(""); setIndependentReview(false); setConsent(false); }); }}>
              <fieldset disabled={busy}><label className="assistant-form-field">本次任务的项目<select value={project} onChange={event => { setProject(event.target.value); setConsent(false); }} disabled={busy}><option value="">请选择已打开的项目</option>{projects.map(item => <option key={item.path} value={item.path}>{item.name || item.path}</option>)}</select></label><p className="assistant-hint">{t("assistantPanel.newTaskHint", { defaultValue: "此表单会新建工作会话。如需复用已有会话，请在聊天提案中选择。" })}</p><label className="assistant-form-field">任务名称<input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} /></label><label className="assistant-form-field">目标<textarea required maxLength={16000} rows={3} value={objective} onChange={event => setObjective(event.target.value)} /></label><label className="assistant-form-field">验收标准<textarea required maxLength={8000} rows={2} value={acceptance} onChange={event => setAcceptance(event.target.value)} /></label><label className="assistant-form-field">汇报时间（本地时间，可选，未来 24 小时）<input type="datetime-local" value={report} onChange={event => setReport(event.target.value)} /></label>
                <TaskConsent disabled={busy} {...{ consent, setConsent, independentReview, setIndependentReview }} />
                <Button type="submit" variant="primary" disabled={!project || !consent}>保存并安排任务</Button></fieldset>
            </form></details>
            <p className="assistant-hint assistant-panel-footnote">暂停只停止后续调度，不中断已运行会话。需要审批或补充信息时，请打开对应工作会话处理。</p>
          </div>
          <div className="assistant-panel-view" role="tabpanel" id="assistant-panel-tabpanel-reports" aria-labelledby="assistant-panel-tab-reports" hidden={activeTab !== "reports"} tabIndex={0}>
            <section aria-labelledby="assistant-inbox-title"><div className="assistant-section-heading"><h3 id="assistant-inbox-title">汇报收件箱</h3><span className="assistant-count">{snapshot?.reports.length || 0}</span></div>{snapshot && !snapshot.reports.length && <div className="assistant-empty"><strong>暂无汇报</strong><p className="assistant-hint">任务进展和定时汇报会保存在这里。</p></div>}<p className="assistant-hint">到点保存状态快照，无需模型在线；关机或休眠期间无法准时执行，恢复运行后补记。</p>{snapshot?.reports.map(item => <article key={item.key} className="assistant-task"><strong>{item.title} · {t(`assistantPanel.taskState.${item.state}`)}</strong><small>{date(item.observedAt)}</small><p>{item.reason}</p><pre>{item.summary || "暂未产生结果摘要"}</pre></article>)}</section>
          </div>
          <div className="assistant-panel-view" role="tabpanel" id="assistant-panel-tabpanel-reminders" aria-labelledby="assistant-panel-tab-reminders" hidden={activeTab !== "reminders"} tabIndex={0}>
            <AssistantRemindersPanel enabled={!!snapshot?.primarySessionId} reminders={snapshot?.reminders ?? []} onChanged={async () => refresh()} />
          </div>
          <div className="assistant-panel-view" role="tabpanel" id="assistant-panel-tabpanel-settings" aria-labelledby="assistant-panel-tab-settings" hidden={activeTab !== "settings"} tabIndex={0}>
            <AssistantEnvironmentSettings key={settingsSessionId} sessionId={settingsSessionId} />
          </div>
        </div>
      </div>
    </dialog>
  </CentralDialog>;
}
