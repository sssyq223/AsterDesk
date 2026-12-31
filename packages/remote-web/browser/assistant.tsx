import { mountHistorySlot } from "./assistant-cards";
import { PersonalProfileDocView } from "./assistant-profile-doc";
import { AssistantSettingsView, type AssistantModelOption } from "./assistant-settings";
import { RemoteMarkdown } from "./markdown";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AssistantReminderFrequency, AssistantReminderRecurrence, RemoteAssistantAccess, RemoteAssistantCommand, RemoteAssistantSettings, RemoteAssistantSnapshot, RemoteProfileDocumentState, RemoteProfileEntry } from "@asterdesk/shared";
import { SeriesFollowUp } from "./follow-up";
import { deliveryCheck } from "./reminder-check-ins";
import { formatRecurrenceLabel, REMINDER_WEEKDAY_NAMES } from "@asterdesk/chat-ui/assistant-reminder";
import "./assistant.css";

type Props = {
  api: RemoteAssistantAccess | null;
  models?: readonly AssistantModelOption[];
  navigate(id: string): Promise<void>;
  settings(): void;
  initial?: Page;
};
type Page = "home" | "tasks" | "reports" | "reminders" | "profile" | "settings";
type Reminder = RemoteAssistantSnapshot["reminders"][number];
type Execute = (input: RemoteAssistantCommand) => Promise<boolean>;
const titles = { home: "个人助手", tasks: "任务", reports: "汇报", reminders: "定时提醒", profile: "用户画像", settings: "助手设置" };
const taskStatus = {
  scheduled: "定时待派", pending: "等待中", selecting: "选择会话", dispatching: "派工中", running: "进行中",
  retry_wait: "等待重试", needs_confirmation: "待确认", paused: "已暂停", cancelling: "取消中", completed: "已完成", cancelled: "已取消",
};
const reminderStatus = {
  scheduled: "待提醒", delivering: "发送中", delivered: "已提醒", cancelled: "已取消", failed: "发送失败",
};
const permissionLabels = { ask: "每次询问", "accept-edits": "自动编辑", auto: "完全自动" };
const icons = {
  tasks: "M9 5H5v16h14V5h-4M9 3h6v4H9zM8 12l1 1 2-2m2 1h3M8 17l1 1 2-2m2 1h3",
  reports: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h6",
  reminders: "M18 9a6 6 0 0 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8M10 20q2 2 4 0",
  profile: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21a8 7 0 0 1 16 0",
  settings: "M4 6h16M4 12h16M4 18h16M9 6a2 2 0 1 0 0 .01M15 12a2 2 0 1 0 0 .01M10 18a2 2 0 1 0 0 .01",
  back: "m15 5-7 7 7 7", next: "m9 5 7 7-7 7", refresh: "M20 9a8.5 8.5 0 1 0 0 6M20 4v5h-5",
};
function Icon({ name }: { name: keyof typeof icons }) {
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]}/></svg>;
}
function date(ts: number) {
  return new Date(ts).toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}
function localTime(ts: number) {
  return new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function plainMarkdownPreview(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]*\)/gi, "$1")
    .replace(/[`*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
function ReminderEditor({ row, execute, close }: { row?: Reminder; execute: Execute; close(): void }) {
  const initialRule = row?.recurrence ? (typeof row.recurrence === "string" ? { frequency: row.recurrence } : row.recurrence) : undefined;
  const [due, setDue] = useState(() => localTime(row?.dueAt ?? Date.now() + 3600000));
  const [text, setText] = useState(row?.text ?? "");
  const [frequency, setFrequency] = useState<"" | AssistantReminderFrequency>(initialRule?.frequency ?? "");
  const [weekdays, setWeekdays] = useState<number[]>(initialRule?.weekdays ?? []);
  const [error, setError] = useState("");
  const request = useRef({ fingerprint: "", id: "" });
  const payloadLocked = Boolean(row?.payloadLocked);
  const isReport = Boolean(row?.reportTarget);
  const toggleWeekday = (day: number) => setWeekdays(prev => prev.includes(day) ? prev.filter(d => d !== day) : [...prev, day].sort((a, b) => a - b));
  const buildRecurrence = (): AssistantReminderRecurrence | undefined => {
    if (!frequency) return undefined;
    const prevRule = row?.recurrence && typeof row.recurrence === "object" ? row.recurrence : undefined;
    const sameFreq = prevRule?.frequency === frequency;
    const interval = sameFreq && prevRule?.interval && prevRule.interval > 1 ? prevRule.interval : undefined;
    const monthDays = frequency === "monthly" && sameFreq && prevRule?.monthDays?.length ? prevRule.monthDays : undefined;
    if (frequency === "weekly" && (weekdays.length > 0 || interval)) {
      return { frequency: "weekly", ...(interval ? { interval } : {}), ...(weekdays.length > 0 ? { weekdays } : {}) };
    }
    if (interval || monthDays) {
      return { frequency, ...(interval ? { interval } : {}), ...(monthDays ? { monthDays } : {}) };
    }
    return frequency;
  };
  async function save() {
    const ts = row && due === localTime(row.dueAt) ? row.dueAt : Date.parse(due);
    if (!Number.isFinite(ts) || localTime(ts) !== due || ts <= Date.now() || ts > Date.now() + 366 * 86400000) {
      setError("请选择未来 366 天内的有效时间");
      return;
    }
    setError("");
    const dueAt = new Date(ts).toISOString();
    const nextRecurrence = buildRecurrence();
    if (row) {
      const recurrencePatch = isReport || payloadLocked ? {}
        : nextRecurrence ? { recurrence: nextRecurrence }
        : row.recurrence ? { recurrence: null } : {};
      const command: Extract<RemoteAssistantCommand, { action: "updateReminder" }> = payloadLocked
        ? { action: "updateReminder", id: row.id, revision: row.revision, dueAt }
        : { action: "updateReminder", id: row.id, revision: row.revision, text: text.trim(), dueAt, ...recurrencePatch };
      if (await execute(command)) close();
      return;
    }
    const data = { text: text.trim(), dueAt, ...(nextRecurrence ? { recurrence: nextRecurrence } : {}) };
    const fingerprint = JSON.stringify(data);
    if (request.current.fingerprint !== fingerprint) {
      request.current = { fingerprint, id: "mobile-" + crypto.getRandomValues(new Uint32Array(4)).join("-") };
    }
    if (await execute({ action: "createReminder", requestId: request.current.id, ...data })) close();
  }
  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    {payloadLocked && <p>提醒已进入投递流程，仅支持调整提醒时间。</p>}
    <label>提醒内容<textarea required maxLength={2000} readOnly={payloadLocked} value={text} onChange={event => setText(event.target.value)}/></label>
    <label>手机本地时间<input required type="datetime-local" value={due} onChange={event => setDue(event.target.value)}/></label>
    {!isReport && <label>重复周期<select aria-label="重复周期" disabled={payloadLocked} value={frequency} onChange={event => {
      const next = event.target.value as "" | AssistantReminderFrequency;
      setFrequency(next);
      if (next !== "weekly") setWeekdays([]);
    }}>
      <option value="">不重复（一次性）</option>
      <option value="daily">每天</option>
      <option value="weekly">每周（可选星期）</option>
      <option value="monthly">每月</option>
    </select></label>}
    {!isReport && frequency === "weekly" && <div className="ah-weekdays" role="group" aria-label="重复星期">
      {REMINDER_WEEKDAY_NAMES.map((name, index) => {
        const day = index + 1;
        const checked = weekdays.includes(day);
        return <button key={day} type="button" className={checked ? "ah-chip is-selected" : "ah-chip"} aria-pressed={checked} disabled={payloadLocked} onClick={() => toggleWeekday(day)}>周{name}</button>;
      })}
    </div>}
    {error && <p role="alert">{error}</p>}
    <div><button type="button" onClick={close}>返回</button><button className="ah-primary" disabled={!payloadLocked && !text.trim()}>保存提醒</button></div>
  </form>;
}
// Join only retained deliveries and their authoritative feedback. Neither the
// displayed text nor a local check-in ledger identifies a recurring plan.
function reminderGroups(data: RemoteAssistantSnapshot) {
  const groups = new Map<string, Reminder[]>();
  const checks = new Map(data.reminderCheckIns?.map(check => [check.messageId, check]));
  for (const row of data.reminders) {
    const key = !row.reportTarget && row.seriesId ? `series:${row.seriesId}` : `row:${row.id}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map(group => {
    group.sort((a, b) => (b.deliveredAt ?? b.dueAt) - (a.deliveredAt ?? a.dueAt));
    const active = group.filter(r => r.state !== "delivered" && r.state !== "cancelled");
    const row = active.sort((a, b) => a.dueAt - b.dueAt)[0] ?? group[0];
    if (row.reportTarget || !row.seriesId) return { row };
    const seen = new Set<string>();
    const history = group.filter(r => r.state === "delivered").flatMap(delivery => {
      const check = deliveryCheck(delivery, checks);
      if (check && seen.has(check.messageId)) return [];
      if (check) seen.add(check.messageId);
      const status = !check ? "无记录" : check.checked ? "已完成" : check.skipped ? "已跳过" : "未确认";
      return [{ delivery, status, check }];
    });
    return { row, history };
  }).sort(({ row: a }, { row: b }) => Number(b.state === "scheduled") - Number(a.state === "scheduled") || a.dueAt - b.dueAt);
}

function Reminders({ data, execute }: { data: RemoteAssistantSnapshot; execute: Execute }) {
  const [editing, edit] = useState<Reminder | "new" | null>(null);
  if (editing) return <ReminderEditor row={editing === "new" ? undefined : editing} execute={execute} close={() => edit(null)}/>;
  const policies = new Map(data.reminderSeriesPolicies?.map(policy => [policy.id, policy]));
  return <>
    <div className="ah-reminder-toolbar">
      <button className="ah-primary ah-reminder-new" onClick={() => edit("new")}>＋ 新建提醒</button>
      <p className="ah-reminder-hint">提醒会发到个人助手对话（支持一次性或周期重复），届时请保持桌面端运行。</p>
    </div>
    {reminderGroups(data).map(({ row, history }) => {
      const policy = policies.get(row.id);
      const scheduled = row.state === "scheduled";
      const completed = history?.filter(item => item.check?.checked).length;
      const skipped = history?.filter(item => item.check?.skipped).length;
      const pending = history?.filter(item => item.check && !item.check.checked && !item.check.skipped).length;
      const cancel = () => {
        const prompt = history ? `停止整个计划“${row.text}”？将取消后续提醒及周期自动跟进，保留历史记录。只想停催请返回。` : "取消这条提醒？";
        if (confirm(prompt)) void execute({ action: "cancelReminder", id: row.id, revision: row.revision });
      };
      return <article key={row.id} className="ah-reminder-item" data-state={row.state}>
        <div className="ah-reminder-main">
          <div className="ah-reminder-time-row">
            <time dateTime={new Date(row.dueAt).toISOString()}>{history && scheduled && "下期 "}{date(row.dueAt)}</time>
            {row.recurrence && <span className="ah-reminder-recurrence">{formatRecurrenceLabel(row.recurrence)}</span>}
          </div>
          <p className="ah-reminder-text">{row.reportTarget ? "进展汇报：" : ""}{row.text}</p>
          {row.deliveredAt && row.deliveredAt - row.dueAt >= 60_000 && <small className="ah-reminder-note">延迟送达</small>}
        </div>
        <div className="ah-reminder-side">
          <span className="ah-reminder-state" data-state={row.state}>{row.reportTarget && row.state === "delivered" ? "已汇报" : reminderStatus[row.state]}</span>
          {(scheduled || row.state === "failed") && <div className="ah-reminder-actions">
            {scheduled ? <button onClick={() => edit(row)}>{history ? "编辑排期" : "修改"}</button>
              : !row.reportTarget && <button className="ah-primary" onClick={() => void execute({ action: "updateReminder", id: row.id, revision: row.revision, dueAt: new Date(Date.now() + 1000).toISOString() })}>重试</button>}
            <button className="ah-danger" onClick={cancel}>{history ? "停止整个计划" : "取消提醒"}</button>
          </div>}
        </div>
        {history && <div className="ah-goal">
          <strong>长期目标 · 本期{history[0]?.status ?? "尚未送达"}</strong>{!scheduled && " · 暂无下期"}
          {data.reminderCheckIns && history.length > 0 ? <details>
            <summary>保留记录：完成 {completed} · 跳过 {skipped} · 未确认 {pending}</summary>
            {history.map(({ delivery, status }) => <div key={delivery.id}>{date(delivery.deliveredAt ?? delivery.dueAt)} · {delivery.text} · {status}</div>)}
          </details> : <div>暂无打卡记录</div>}
        </div>}
        {scheduled && row.recurrence && !row.reportTarget && policy && policy.revision === row.revision &&
          <SeriesFollowUp dueAt={row.dueAt} policy={policy} execute={execute}/>}
      </article>;
    })}
  </>;
}
function ProfileRow({ row, execute }: { row: RemoteProfileEntry; execute: Execute }) {
  const [editing, edit] = useState(false);
  const [title, setTitle] = useState(row.title);
  const [content, setContent] = useState(row.content);
  const { id, revision } = row;
  if (!editing) return <article><strong>{row.title}</strong><div className="ah-markdown"><RemoteMarkdown text={row.content} breaks/></div>
    <button onClick={() => edit(true)}>编辑</button>
    <button onClick={() => confirm("归档后，助手将不再使用这条画像。继续吗？") && void execute({ action: "archive", id, revision })}>归档</button>
  </article>;
  return <form onSubmit={event => {
    event.preventDefault();
    void execute({ action: "edit", id, revision, title: title.trim(), content: content.trim() }).then(ok => { if (ok) edit(false); });
  }}>
    <label>标题<input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)}/></label>
    <label>内容<textarea required maxLength={16000} value={content} onChange={event => setContent(event.target.value)}/></label>
    <div><button type="button" onClick={() => { edit(false); setTitle(row.title); setContent(row.content); }}>取消</button>
      <button className="ah-primary" disabled={!title.trim() || !content.trim()}>保存画像</button></div>
  </form>;
}
export function ProposalCard({ proposal: p, execute }: { proposal: RemoteAssistantSnapshot["proposals"][number]; execute: Execute }) {
  const initialSession = p.sessionId ?? "";
  const initialScheduled = typeof p.startAt === "number";
  const [sessionId, setSessionId] = useState(initialSession);
  const [scheduled, setScheduled] = useState(initialScheduled);
  const [startAtInput, setStartAtInput] = useState(() => localTime(initialScheduled ? p.startAt! : Date.now() + 3600000));
  const [consented, setConsented] = useState(false);
  const [error, setError] = useState("");
  const candidates = p.candidates ?? [];
  const selectedCandidate = candidates.find(candidate => candidate.sessionId === sessionId);
  const sessionEligible = !sessionId || !candidates.length || Boolean(selectedCandidate?.reusable);
  return <article>
      <small>{scheduled ? "待确认 · 定时派工" : "待确认派工"}</small><h3>{p.title}</h3>{p.projectPath && <p className="ah-task-meta">{p.projectPath}</p>}
      <div className="ah-markdown"><RemoteMarkdown text={p.objective} breaks/></div>
      {p.acceptance && <div className="ah-markdown"><RemoteMarkdown text={p.acceptance.includes("\n") ? `**验收要求**\n\n${p.acceptance}` : `**验收要求：** ${p.acceptance}`} breaks/></div>}
      {!candidates.length && p.sessionId && <p>复用会话　{p.sessionId}</p>}{p.reportAt && <p>汇报时间　{date(p.reportAt)}</p>}
      <form onSubmit={event => {
        event.preventDefault();
        if (!consented) { setError("请先勾选授权确认"); return; }
        if (!sessionEligible) { setError("所选会话暂不可复用，请改选或新建独立会话"); return; }
        const payload: Extract<RemoteAssistantCommand, { action: "confirm" }> = { action: "confirm", id: p.requestId };
        if (sessionId !== initialSession) payload.sessionId = sessionId || null;
        if (scheduled) {
          const ts = initialScheduled && startAtInput === localTime(p.startAt!) ? p.startAt! : Date.parse(startAtInput);
          if (!Number.isFinite(ts) || ts <= Date.now() || ts > Date.now() + 7 * 86400000) {
            setError("请选择未来 7 天内的有效派工时间");
            return;
          }
          if (!initialScheduled || ts !== p.startAt) payload.startAt = Math.trunc(ts);
        } else if (initialScheduled) {
          payload.startAt = null;
        }
        setError("");
        void execute(payload);
      }}>
        {candidates.length > 0 && <label>工作会话<select aria-label="工作会话" value={sessionId} onChange={event => { setSessionId(event.target.value); setError(""); }}>
          <option value="">新建独立工作会话</option>
          {sessionId && !selectedCandidate && <option value={sessionId} disabled>原选会话已不可用，请改选</option>}
          {candidates.map(candidate => <option key={candidate.sessionId} value={candidate.sessionId} disabled={!candidate.reusable}>
            {candidate.summary}{candidate.reusable ? "" : "（暂不可复用）"}
          </option>)}
        </select></label>}
        <div className="ah-mode-toggle" role="group" aria-label="触发方式">
          <button type="button" className={!scheduled ? "ah-chip is-selected" : "ah-chip"} aria-pressed={!scheduled} onClick={() => { setScheduled(false); setError(""); }}>立即派工</button>
          <button type="button" className={scheduled ? "ah-chip is-selected" : "ah-chip"} aria-pressed={scheduled} onClick={() => { setScheduled(true); setError(""); }}>定时派工</button>
        </div>
        {scheduled && <label>预定派工时间<input type="datetime-local" aria-label="预定派工时间" value={startAtInput} onChange={event => { setStartAtInput(event.target.value); setError(""); }}/></label>}
        <label className="ah-consent"><input type="checkbox" checked={consented} onChange={event => { setConsented(event.target.checked); setError(""); }}/><span>我已核对目标与目录，授权按以上配置派工执行</span></label>
        {error && <p role="alert">{error}</p>}
        <button type="button" onClick={() => confirm("确定取消这项任务？") && void execute({ action: "cancel", id: p.requestId })}>取消提案</button><button className="ah-primary" disabled={!sessionEligible || !consented}>{scheduled ? "确认定时派工" : "确认派工"}</button>
      </form>
    </article>;
}

function Tasks({ data, execute, open }: { data: RemoteAssistantSnapshot; execute: Execute; open(id?: string): void }) {
  const [rescheduleId, setRescheduleId] = useState<string | null>(null);
  const [rescheduleInput, setRescheduleInput] = useState("");
  const [rescheduleError, setRescheduleError] = useState("");
  const cancel = (id: string) => confirm("确定取消这项任务？") && void execute({ action: "cancel", id });
  const openTasks = data.tasks.filter(t => t.state !== "completed" && t.state !== "cancelled");
  return <>
    {!openTasks.length && !data.pending.length && !data.proposals.length && <p>还没有进行中的任务，可以在对话中让助手派工。</p>}
    {data.proposals.map(p => <ProposalCard key={p.requestId} proposal={p} execute={execute}/>)}
    {data.pending.map(p => <article key={p.id} className="ah-task-card">
      <div className="ah-task-head"><h3>{p.title}</h3><span className="ah-task-badge" data-state="pending">登记中</span></div>
      {p.error && <p className="ah-task-reason">{p.error}</p>}
      <div className="ah-task-actions"><button className="ah-danger" onClick={() => cancel(p.id)}>取消任务</button></div>
    </article>)}
    {openTasks.map(t => {
      const ongoing = !["completed", "cancelled", "cancelling"].includes(t.state);
      const id = t.id;
      const canScheduleManage = Boolean(t.canScheduleManage);
      const editingSchedule = rescheduleId === id;
      const modelDisplay = t.modelKey ? t.modelKey.split("/").slice(1).join("/") || t.modelKey : undefined;
      const meta = [
        t.startAt ? `定时：${date(t.startAt)}` : `更新：${date(t.updatedAt)}`,
        t.recurrence ? `周期：${formatRecurrenceLabel(t.recurrence)}` : undefined,
        t.initialSessionId ? "复用指定会话" : (modelDisplay ? `模型：${modelDisplay}` : undefined),
        t.permissionCeiling ? `权限：${permissionLabels[t.permissionCeiling]}` : undefined,
      ].filter(Boolean).join(" · ");
      const showReason = Boolean(t.reason) && (t.state === "needs_confirmation" || t.state === "paused" || t.state === "retry_wait");
      const hasActions = Boolean(t.workSessionId || canScheduleManage || ongoing);
      return <article key={id} className="ah-task-card" data-state={t.state}>
        <div className="ah-task-head">
          <h3>{t.title}</h3>
          <span className="ah-task-badge" data-state={t.state}>{taskStatus[t.state]}</span>
        </div>
        {meta && <p className="ah-task-meta">{meta}</p>}
        {showReason && <p className="ah-task-reason">{t.reason}</p>}
        {hasActions && <div className="ah-task-actions">
          {canScheduleManage && <button className="ah-primary" onClick={() => void execute({ action: "run_now", id })}>立即派工</button>}
          {t.workSessionId && <button onClick={() => open(t.workSessionId)}>工作会话</button>}
          {canScheduleManage && <button onClick={() => {
            if (editingSchedule) { setRescheduleId(null); setRescheduleError(""); return; }
            setRescheduleId(id);
            setRescheduleError("");
            setRescheduleInput(localTime(t.startAt && t.startAt > Date.now() ? t.startAt : Date.now() + 3600000));
          }}>改期</button>}
          {ongoing && <>
            {t.resumable ? <button onClick={() => void execute({ action: "resume", id })}>恢复调度</button>
              : <button onClick={() => void execute({ action: "pause", id })}>暂停调度</button>}
            <button className="ah-danger" onClick={() => cancel(id)}>取消任务</button>
          </>}
        </div>}
        {editingSchedule && canScheduleManage && <div className="ah-reschedule">
          <label>修改预定派工时间<input type="datetime-local" aria-label="修改预定派工时间" value={rescheduleInput} onChange={event => { setRescheduleInput(event.target.value); setRescheduleError(""); }}/></label>
          {rescheduleError && <p role="alert">{rescheduleError}</p>}
          <div className="ah-task-actions">
            <button className="ah-primary" onClick={() => {
              const nextStart = Date.parse(rescheduleInput);
              const maxDays = t.recurrence ? 31 : 7;
              if (!Number.isFinite(nextStart) || nextStart <= Date.now() || nextStart > Date.now() + maxDays * 86400000) {
                setRescheduleError(`请选择未来 ${maxDays} 天内的有效时间`);
                return;
              }
              setRescheduleError("");
              void execute({ action: "reschedule", id, startAt: Math.trunc(nextStart) }).then(ok => {
                if (ok) setRescheduleId(null);
              });
            }}>保存时间</button>
            <button onClick={() => { setRescheduleId(null); setRescheduleError(""); }}>放弃</button>
          </div>
        </div>}
        {t.state === "needs_confirmation" && t.candidates && t.candidates.length > 0 && <div className="ah-candidates">
          <p>请选择要复用的上下文，或新建独立会话：</p>
          <div className="ah-task-actions">
            {t.candidates.map(candidate => <button key={candidate.sessionId} onClick={() => void execute({ action: "resume", id, sessionId: candidate.sessionId })}>{candidate.summary}</button>)}
            <button onClick={() => void execute({ action: "resume", id })}>新开会话</button>
          </div>
        </div>}
      </article>;
    })}
  </>;
}
function Home({ data, go, open }: { data: RemoteAssistantSnapshot; go(page: Page): void; open(): void }) {
  const scheduled = data.reminders.filter(row => row.state === "scheduled");
  const pending = data.proposals.length + data.tasks.filter(t => t.state === "needs_confirmation").length;
  const active = data.pending.length + data.tasks.filter(t => !["completed", "cancelled"].includes(t.state)).length;
  const latest = data.reports[0];
  const hints = {
    tasks: pending ? pending + " 项待处理" : active ? active + " 项未完成" : "暂无进行中的任务",
    reports: latest ? date(latest.observedAt) : "暂无汇报",
    reminders: scheduled.length ? scheduled.length + " 条待提醒" : "暂无提醒",
    profile: "查看与编辑",
    settings: "角色、模型与权限",
  };
  return <>
    <button className="ah-chat" onClick={() => open()}>
      <span className="ah-face" aria-hidden="true"><i/><i/></span>
      <span><strong>{data.primarySessionId ? "继续对话" : "开始对话"}</strong><small>和桌面端共用同一位助手</small></span><Icon name="next"/>
    </button>
    <div className="ah-menu">{(["tasks", "reports", "reminders", "profile", "settings"] as const).map(key =>
      <button key={key} onClick={() => go(key)}><Icon name={key}/>{titles[key]}<small>{hints[key]}</small><Icon name="next"/></button>)}</div>
    {latest && <><h3>最近汇报</h3><button className="ah-latest" onClick={() => go("reports")}>
      <strong>{latest.title}</strong><span>{plainMarkdownPreview(latest.summary || latest.reason || taskStatus[latest.state])}</span>
    </button></>}
  </>;
}
function TaskHistory({ open }: { open(id: string): void }) {
  const container = useRef<HTMLDivElement>(null);
  const navigate = useRef(open);
  navigate.current = open;
  useEffect(() => mountHistorySlot(container.current!, id => navigate.current(id)), []);
  return <div ref={container} className="task-history"/>;
}

function Assistant({ api, models = [], settings, navigate, initial }: Props) {
  const [page, change] = useState<Page>(initial ?? "home");
  const [data, setData] = useState<RemoteAssistantSnapshot>();
  const [profile, setProfile] = useState<{ memories: RemoteProfileEntry[]; total: number; profile?: RemoteProfileDocumentState }>();
  const [profileTab, setProfileTab] = useState<"doc" | "global">("doc");
  const [assistantSettings, setAssistantSettings] = useState<RemoteAssistantSettings>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const deferredRefresh = useRef(false);
  const refreshGen = useRef(0);
  const alive = useRef(true);
  async function run(operation: () => Promise<void>) {
    if (running.current || !alive.current) return false;
    running.current = true;
    setBusy(true); setError("");
    try { await operation(); return true; }
    catch (reason) {
      const code = reason instanceof Error && "code" in reason ? reason.code : undefined;
      const msg = reason instanceof Error ? reason.message.trim() : "";
      setError(
        code === "FORBIDDEN" ? (msg || "请使用已配对的所有者设备。")
        : code === "METHOD_NOT_FOUND" ? "请更新桌面端后重试。"
        : (code === "CONFLICT" || code === "INVALID_ARGUMENT") && msg ? msg
        : "操作未能确认，请刷新后检查最新状态。",
      );
      return false;
    } finally {
      running.current = false;
      if (alive.current) {
        setBusy(false);
        if (deferredRefresh.current) {
          deferredRefresh.current = false;
          void refreshBackground(page);
        }
      }
    }
  }
  async function refresh(next: Page, more = false, versionId?: string) {
    if (!api || !alive.current) return;
    const gen = ++refreshGen.current;
    if (!data && (next === "profile" || next === "settings")) {
      const snap = await api.snapshot().catch(() => undefined);
      if (alive.current && gen === refreshGen.current && snap) setData(snap);
    }
    if (next === "profile") {
      const previous = more && profile ? profile.memories : [];
      const result = await api.profile(previous.length, versionId);
      if (alive.current && gen === refreshGen.current) setProfile({
        total: result.total,
        memories: [...previous, ...result.memories],
        profile: result.profile ?? (more ? profile?.profile : undefined),
      });
    } else if (next === "settings") {
      if (!api.settings) throw Object.assign(Error("Assistant settings unavailable"), { code: "METHOD_NOT_FOUND" });
      const nextSettings = await api.settings();
      if (alive.current && gen === refreshGen.current) setAssistantSettings(nextSettings);
    } else {
      try {
        const snap = await api.snapshot();
        if (alive.current && gen === refreshGen.current) setData(snap);
      } catch (reason) {
        if (alive.current && gen === refreshGen.current) {
          setData(previous => previous?.reminderSeriesPolicies ? { ...previous, reminderSeriesPolicies: undefined } : previous);
        }
        throw reason;
      }
    }
  }
  async function refreshBackground(targetPage: Page) {
    if (!api || !alive.current || running.current) return;
    try { await refresh(targetPage); } catch { /* background refresh stays silent */ }
  }
  function go(next: Page) {
    change(next); setProfile(undefined); setProfileTab("doc"); setAssistantSettings(undefined); setError("");
    if (next === "home" || next === "settings" || (next === "profile" && data?.primarySessionId)) void run(() => refresh(next));
  }
  useEffect(() => {
    if (initial !== undefined) change(initial);
  }, [initial]);
  useEffect(() => {
    alive.current = true;
    const target = initial ?? page;
    if (api) void run(() => refresh(target));
    return () => { alive.current = false; };
  }, [api, initial]);
  useEffect(() => {
    const onAssistantChange = () => {
      if (!api || !alive.current) return;
      if (running.current) { deferredRefresh.current = true; return; }
      void refreshBackground(page);
    };
    document.addEventListener("asterdesk:assistantchange", onAssistantChange);
    return () => document.removeEventListener("asterdesk:assistantchange", onAssistantChange);
  }, [api, page]);
  const execute: Execute = async input => {
    if (!api) return false;
    return run(async () => {
      try {
        await api.command(input);
      } catch (reason) {
        // Conflicts and lost replies require a read, never a replay of consent.
        if (input.action === "setReminderSeriesPolicy" || input.action === "cancelReminder" || input.action === "updateReminder") await refresh(page);
        throw reason;
      }
      await refresh(page);
    });
  };
  function open(id?: string) {
    if (!api) return;
    void run(async () => {
      const target = id ?? (await api.command({ action: "open" })).sessionId;
      if (!target) throw Error("Missing assistant session");
      if (alive.current) await navigate(target);
    });
  }
  return <>
    <div className="ah-head">
      {page !== "home" && <button aria-label="返回助手" disabled={busy} onClick={() => go("home")}><Icon name="back"/></button>}
      <h2>{page === "tasks" ? "任务管理" : page === "reports" ? "汇报收件箱" : titles[page]}</h2>
      {api && <button aria-label="刷新" disabled={busy} onClick={() => void run(() => refresh(page))}><Icon name="refresh"/></button>}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="ah-scroll" key={page}>
      {!api ? <><p>连接桌面端后即可使用个人助手。</p><button onClick={settings}>前往设置</button></> :
      <fieldset data-page={page} disabled={busy} aria-busy={busy}>
        {data && (page === "tasks" || page === "reports" || page === "reminders") && <div className="ah-sections">
          {(["tasks", "reports", "reminders"] as const).map(key => <button key={key} aria-pressed={page === key}
            onClick={() => { if (page !== key) go(key); }}>{key === "reminders" ? "提醒" : titles[key]}</button>)}
        </div>}
        {busy && (!data || (page === "profile" && !profile) || (page === "settings" && !assistantSettings)) && <p role="status">正在加载…</p>}
        {data && page === "home" && <Home data={data} go={go} open={open}/>}
        {data && page === "tasks" && <><TaskHistory open={open}/><Tasks data={data} execute={execute} open={open}/></>}
        {data && page === "reports" && (!data.reports.length ? <p>暂无汇报</p> : [...data.reports].sort((a, b) => b.observedAt - a.observedAt).map((r, index) => {
          const body = r.summary || r.reason;
          return <article key={r.taskId + ":" + index} className="ah-report-card">
            <div className="ah-report-head">
              <small>{date(r.observedAt)} · {taskStatus[r.state]}</small>
              <h3>{r.title}</h3>
            </div>
            {body && <div className="ah-markdown"><RemoteMarkdown text={body} breaks/></div>}
          </article>;
        }))}
        {data && (page === "profile" || page === "reminders") && !data.primarySessionId && <p>请先返回助手首页，点击“开始对话”。</p>}
        {data?.primarySessionId && page === "reminders" && <Reminders data={data} execute={execute}/>}
        {page === "profile" && profile && <>
          {profile.profile && <div className="ah-sections">
            <button type="button" aria-pressed={profileTab === "doc"} onClick={() => setProfileTab("doc")}>个人画像</button>
            <button type="button" aria-pressed={profileTab === "global"} onClick={() => setProfileTab("global")}>全局记忆</button>
          </div>}
          {profile.profile && profileTab === "doc" ? (
            <PersonalProfileDocView
              state={profile.profile}
              onSelectVersion={(versionId) => void run(() => refresh("profile", false, versionId))}
              execute={execute}
            />
          ) : <>
            {!profile.total && <p>暂无已确认的全局记忆</p>}
            {profile.memories.map(m => <ProfileRow key={m.id + ":" + m.revision} row={m} execute={execute}/>)}
            {profile.total > profile.memories.length && <button onClick={() => void run(() => refresh(page, true))}>加载更多</button>}
          </>}
        </>}
        {page === "settings" && assistantSettings && <AssistantSettingsView data={assistantSettings} models={models} execute={execute}/>}
      </fieldset>}
    </div>
  </>;
}
const assistantRoots = new Map<HTMLElement, ReturnType<typeof createRoot>>();
export function mountAssistant(element: HTMLElement, props: Props) {
  let root = assistantRoots.get(element);
  if (!root) {
    root = createRoot(element);
    assistantRoots.set(element, root);
  }
  root.render(<Assistant {...props}/>);
  return () => {
    const current = assistantRoots.get(element);
    if (current === root) {
      assistantRoots.delete(element);
      root.unmount();
    }
  };
}
