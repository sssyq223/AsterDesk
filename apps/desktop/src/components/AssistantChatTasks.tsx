import { api } from "../lib/api";
import { useAssistantTaskSnapshot } from "../lib/use-assistant-task-snapshot";
import { ProposalCard } from "./AssistantProposalCard";
import { Button } from "./ui";
import "./assistant-chat-tasks.css";

const labels: Record<string, string> = {
  pending: "已登记，待安排", selecting: "正在查找合适会话", dispatching: "正在派工",
  running: "工作会话执行中", reviewing: "独立评审中", retry_wait: "等待重试",
  needs_confirmation: "需要你确认", paused: "已暂停调度", cancelling: "正在取消",
  completed: "已完成", cancelled: "已取消",
};

/** A durable system projection, not assistant-authored messages or an approval tool. */
export function AssistantChatTasks({ sessionId }: { sessionId: string }) {
  const { snapshot, busy, error, mutate, refresh } = useAssistantTaskSnapshot();
  const source = snapshot?.sessions.find(s => s.sessionId === sessionId);
  const proposals = source ? snapshot?.proposals?.filter(p => p.sourceSessionId === sessionId) ?? [] : [];
  const tasks = source ? snapshot?.tasks.filter(t => t.sourceSessionId === sessionId).slice(0, 5) ?? [] : [];
  const pending = source ? snapshot?.pending.filter(r => r.sourceSessionId === sessionId) ?? [] : [];
  const reports = source ? snapshot?.reports.filter(r => r.sourceSessionId === sessionId).slice(0, 3) ?? [] : [];
  if (!error && (!source || (!proposals.length && !tasks.length && !pending.length && !reports.length && snapshot?.available))) return null;
  return <section className="assistant-chat-tasks" aria-label="助理任务确认与汇报">
    <p className="assistant-task-system-label">任务系统状态 · 不依赖模型在线</p>
    {error && <div role="alert"><p>{error}</p><Button disabled={busy} onClick={refresh}>重新读取状态</Button></div>}
    {snapshot && !snapshot.available && <p role="status">电脑后台暂不可用，以下为保留记录，不代表工作正在执行。</p>}
    {proposals.map(p => <ProposalCard key={p.requestId} proposal={p} projectPath={p.projectPath ?? source?.projectPath} busy={busy}
      onConfirm={sessionId => { const { createdAt, candidates, ...input } = p; void mutate(() => api.assistantCreate({...input,sessionId})); }}
      onDiscard={() => { void mutate(() => api.assistantControl({ id: p.requestId, action: "cancel" })); }} />)}
    {pending.map(r => <article key={r.id} className="assistant-task-state"><strong>{r.title}</strong><p>{r.error}</p></article>)}
    {tasks.map(task => <article key={task.id} className="assistant-task-state">
      <strong>{task.title}</strong><p>{labels[task.state] || task.state}</p><p>{task.reason}</p>
      {task.state === "needs_confirmation" && <p>请在“任务与汇报”中选择会话或核验结果；需要工具审批时打开对应工作会话。</p>}
    </article>)}
    {reports.map(report => <details key={report.key} className="assistant-task-report">
      <summary>汇报：{report.title} · {new Date(report.observedAt).toLocaleString()}</summary>
      <p>记录时状态：{labels[report.state] || report.state}</p><p>{report.reason}</p>
      <pre>{report.summary || "当时尚未产生结果摘要"}</pre>
    </details>)}
    {(tasks.length > 0 || reports.length > 0) && <p className="assistant-task-system-label">显示最近任务与汇报；完整记录及暂停、会话选择、验收操作在“任务与汇报”中。</p>}
  </section>;
}
