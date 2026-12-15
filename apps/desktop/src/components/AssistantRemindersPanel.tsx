import { useRef, useState } from "react";
import type { AssistantReminder, AssistantReminderCommand } from "@asterdesk/shared";
import { api } from "../lib/api";
import { Button } from "./ui";

const labels = { scheduled: "待提醒", delivering: "正在送达", delivered: "已提醒", cancelled: "已取消", failed: "送达失败" };
function localInput(time: number) {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

type Props = { enabled: boolean; reminders: AssistantReminder[]; onChanged: () => Promise<void> };
export function AssistantRemindersPanel({ enabled, reminders, onChanged }: Props) {
  const [text, setText] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [editing, setEditing] = useState<AssistantReminder>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef(crypto.randomUUID());
  const inflight = useRef(false);
  const reset = () => {
    setEditing(undefined); setText(""); setDueAt(""); setError("");
    requestId.current = crypto.randomUUID();
  };
  async function run(input: AssistantReminderCommand) {
    if (inflight.current) return;
    inflight.current = true; setBusy(true); setError("");
    try {
      await api.assistantReminder({ ...input, requestId: requestId.current });
      reset();
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      // A stale edit must not overwrite a newer row; refresh without discarding the draft.
      await onChanged().catch(() => undefined);
    } finally { inflight.current = false; setBusy(false); }
  }
  function submit() {
    const time = new Date(dueAt).getTime();
    if (!Number.isFinite(time)) { setError("请选择有效时间"); return; }
    void run({ action: editing ? "update" : "create", ...(editing ? { id: editing.id, revision: editing.revision } : {}), text, dueAt: new Date(time).toISOString() });
  }
  const sorted = [...reminders].sort((a, b) => Number(b.state === "scheduled") - Number(a.state === "scheduled") || b.createdAt - a.createdAt);
  return <section aria-labelledby="assistant-reminders-title">
    <div className="assistant-section-heading"><h3 id="assistant-reminders-title">提醒与进展汇报</h3><span className="assistant-count">{reminders.filter(r => r.state === "scheduled" || r.state === "delivering").length}</span></div>
    <p className="assistant-hint">一次性文字提醒 / 任务进展汇报 · 本机时区 {Intl.DateTimeFormat().resolvedOptions().timeZone}。应用须运行、电脑须唤醒；错过时间会在恢复后补发，不会执行任务。进展汇报可让助手为已派发任务登记。</p>
    {!enabled ? <p>请先打开个人助手，再创建提醒。</p> : <fieldset disabled={busy} className="assistant-reminder-form">
      <label className="assistant-form-field">提醒内容<input aria-label="提醒内容" maxLength={2000} value={text} onChange={e => { setText(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
      <label className="assistant-form-field">提醒时间<input aria-label="提醒时间" type="datetime-local" step="1" value={dueAt} onChange={e => { setDueAt(e.target.value); requestId.current = crypto.randomUUID(); }} /></label>
      <div className="assistant-task-actions"><Button variant="primary" disabled={!text.trim() || !dueAt || busy} onClick={submit}>{editing ? "保存提醒" : "添加提醒"}</Button>{editing && <Button onClick={reset}>放弃编辑</Button>}</div>
    </fieldset>}
    {error && <p role="alert" className="assistant-error">{error}</p>}
    {!reminders.length && <p className="assistant-hint">暂无提醒，也可以直接告诉助手“十分钟后提醒我喝水”。</p>}
    {sorted.map(row => <article key={row.id} className="assistant-task">
      <strong className="assistant-reminder-text">{row.reportTarget ? "进展汇报：" : ""}{row.text}</strong>
      {row.reportTarget && <p className="assistant-hint">绑定一次派工回执；仅查询状态与摘要，不包含后续新派工。修改标题或时间不会更换目标。</p>}
      <p className="assistant-hint">{new Date(row.dueAt).toLocaleString()} · {row.reportTarget && row.state === "delivered" ? "已汇报" : labels[row.state]}{row.deliveredAt && row.deliveredAt - row.dueAt >= 60_000 ? " · 延迟送达" : ""}</p>
      {row.state === "failed" && <p className="assistant-hint">自动投递已停止，请先核对聊天记录；需要时重新创建提醒。</p>}
      {row.state === "delivering" && <p className="assistant-hint">已开始投递，暂不可编辑或撤回。重试不会创建新的提醒消息。</p>}
      {row.state === "scheduled" && <div className="assistant-task-actions">
        <Button disabled={busy} onClick={() => { setEditing(row); setText(row.text); setDueAt(localInput(row.dueAt)); requestId.current = crypto.randomUUID(); setError(""); }}>编辑</Button>
        <Button disabled={busy} onClick={() => void run({ action: "cancel", id: row.id, revision: row.revision })}>取消提醒</Button>
      </div>}
    </article>)}
    <p className="assistant-hint">“已提醒”表示已写入助手聊天记录，不代表已阅读。系统通知不属于本轮送达保证。</p>
  </section>;
}
