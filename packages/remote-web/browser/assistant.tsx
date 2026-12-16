import { mountHistorySlot } from "./assistant-cards";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { RemoteAssistantAccess, RemoteAssistantCommand, RemoteAssistantSnapshot, RemoteProfileEntry } from "@asterdesk/shared";
import { formatRecurrenceLabel } from "@asterdesk/chat-ui/assistant-reminder";
import "./assistant.css";

type Props = {
  api: RemoteAssistantAccess | null;
  navigate(id: string): Promise<void>;
  settings(): void;
  initial: Page;
};
type Page = "home" | "tasks" | "reports" | "reminders" | "profile";
type Reminder = RemoteAssistantSnapshot["reminders"][number];
type Execute = (input: RemoteAssistantCommand) => Promise<boolean>;
const titles = { home: "个人助手", tasks: "任务", reports: "汇报", reminders: "定时提醒", profile: "用户画像" };
const status = {
  pending: "等待中", selecting: "选择会话", dispatching: "派工中", running: "进行中", reviewing: "评审中",
  retry_wait: "等待重试", needs_confirmation: "待确认", paused: "已暂停", cancelling: "取消中", completed: "已完成", cancelled: "已取消",
  scheduled: "待提醒", delivering: "发送中", delivered: "已提醒", failed: "发送失败",
};
const icons = {
  tasks: "M9 5H5v16h14V5h-4M9 3h6v4H9zM8 12l1 1 2-2m2 1h3M8 17l1 1 2-2m2 1h3",
  reports: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h6",
  reminders: "M18 9a6 6 0 0 0-12 0c0 5-2 6-2 8h16c0-2-2-3-2-8M10 20q2 2 4 0",
  profile: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21a8 7 0 0 1 16 0",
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
function ReminderEditor({ row, execute, close }: { row?: Reminder; execute: Execute; close(): void }) {
  const [due, setDue] = useState(() => localTime(row?.dueAt ?? Date.now() + 3600000));
  const [text, setText] = useState(row?.text ?? "");
  const [error, setError] = useState("");
  const request = useRef({ fingerprint: "", id: "" });
  async function save() {
    const ts = row && due === localTime(row.dueAt) ? row.dueAt : Date.parse(due);
    if (!Number.isFinite(ts) || localTime(ts) !== due || ts <= Date.now() || ts > Date.now() + 366 * 86400000) {
      setError("请选择未来 366 天内的有效时间");
      return;
    }
    setError("");
    const data = { text: text.trim(), dueAt: new Date(ts).toISOString() };
    const fingerprint = JSON.stringify(data);
    if (request.current.fingerprint !== fingerprint) {
      request.current = { fingerprint, id: "mobile-" + crypto.getRandomValues(new Uint32Array(4)).join("-") };
    }
    if (await execute(row ? { action: "updateReminder", id: row.id, revision: row.revision, ...data }
      : { action: "createReminder", requestId: request.current.id, ...data })) close();
  }
  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    <label>提醒内容<textarea required maxLength={2000} value={text} onChange={event => setText(event.target.value)}/></label>
    <label>手机本地时间<input required type="datetime-local" value={due} onChange={event => setDue(event.target.value)}/></label>
    {error && <p role="alert">{error}</p>}
    <div><button type="button" onClick={close}>返回</button><button className="ah-primary" disabled={!text.trim()}>保存提醒</button></div>
  </form>;
}
function Reminders({ rows, execute }: { rows: Reminder[]; execute: Execute }) {
  const [editing, edit] = useState<Reminder | "new" | null>(null);
  if (editing) return <ReminderEditor row={editing === "new" ? undefined : editing} execute={execute} close={() => edit(null)}/>;
  return <>
    <button className="ah-primary" onClick={() => edit("new")}>＋ 新建提醒</button>
    <p>一次性提醒会发到个人助手对话，届时请保持桌面端运行。</p>
    {[...rows].sort((a, b) => Number(b.state === "scheduled") - Number(a.state === "scheduled") || a.dueAt - b.dueAt).map(row => <article key={row.id}>
      <small><time dateTime={new Date(row.dueAt).toISOString()}>{date(row.dueAt)}</time>{row.recurrence && ` · ${formatRecurrenceLabel(row.recurrence)}`} · {status[row.state]}</small><p>{row.text}</p>
      {row.state === "scheduled" && <><button onClick={() => edit(row)}>修改</button>
        <button onClick={() => confirm("取消这条提醒？") && void execute({ action: "cancelReminder", id: row.id, revision: row.revision })}>取消提醒</button></>}
    </article>)}
  </>;
}
function ProfileRow({ row, execute }: { row: RemoteProfileEntry; execute: Execute }) {
  const [editing, edit] = useState(false);
  const [title, setTitle] = useState(row.title);
  const [content, setContent] = useState(row.content);
  const { id, revision } = row;
  if (!editing) return <article><strong>{row.title}</strong><p>{row.content}</p>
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
  return <article>
      <small>待确认派工</small><h3>{p.title}</h3><p>{p.projectPath}</p><p>{p.objective}</p><p>验收要求　{p.acceptance}</p>
      {p.sessionId && <p>复用会话　{p.sessionId}</p>}{p.reportAt && <p>汇报时间　{date(p.reportAt)}</p>}
      <form onSubmit={event => {
        event.preventDefault();
        void execute({ action: "confirm", id: p.requestId, independentReview: new FormData(event.currentTarget).has("review") });
      }}>
        <label className="ah-check"><input type="checkbox" name="review"/>独立评审</label>
        <button type="button" onClick={() => confirm("确定取消这项任务？") && void execute({ action: "cancel", id: p.requestId })}>取消提案</button><button className="ah-primary">确认派工</button>
      </form>
    </article>;
}

function Tasks({ data, execute, open }: { data: RemoteAssistantSnapshot; execute: Execute; open(id?: string): void }) {
  const cancel = (id: string) => confirm("确定取消这项任务？") && void execute({ action: "cancel", id });
  return <>
    {!data.tasks.length && !data.pending.length && !data.proposals.length && <p>还没有任务，可以在对话中让助手派工。</p>}
    {data.proposals.map(p => <ProposalCard key={p.requestId} proposal={p} execute={execute}/>)}
    {data.pending.map(p => <article key={p.id}><small>登记中</small><h3>{p.title}</h3><button onClick={() => cancel(p.id)}>取消任务</button></article>)}
    {data.tasks.map(t => {
      const ongoing = !["completed", "cancelled", "cancelling"].includes(t.state);
      const id = t.id;
      return <article key={id}>
        <small>{t.acceptable ? "待验收" : status[t.state]} · {date(t.updatedAt)}</small><h3>{t.title}</h3>
        {t.summary && <p>{t.summary}</p>}{t.reason && <p>{t.reason}</p>}
        {t.workSessionId && <button onClick={() => open(t.workSessionId)}>工作会话</button>}
        {ongoing && <>
          {t.resumable ? <button onClick={() => void execute({ action: "resume", id })}>恢复调度</button>
            : <button onClick={() => void execute({ action: "pause", id })}>暂停调度</button>}
          <button onClick={() => cancel(id)}>取消任务</button>
          {t.acceptable && <button className="ah-primary" onClick={() => confirm("已核验工作结果，确认完成？") && void execute({ action: "complete", id })}>确认完成</button>}
        </>}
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
  };
  return <>
    <button className="ah-chat" onClick={() => open()}>
      <span className="ah-face" aria-hidden="true"><i/><i/></span>
      <span><strong>{data.primarySessionId ? "继续对话" : "开始对话"}</strong><small>和桌面端共用同一位助手</small></span><Icon name="next"/>
    </button>
    <div className="ah-menu">{(["tasks", "reports", "reminders", "profile"] as const).map(key =>
      <button key={key} onClick={() => go(key)}><Icon name={key}/>{titles[key]}<small>{hints[key]}</small><Icon name="next"/></button>)}</div>
    {latest && <><h3>最近汇报</h3><button className="ah-latest" onClick={() => go("reports")}>
      <strong>{latest.title}</strong><span>{latest.summary || latest.reason || status[latest.state]}</span>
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

function Assistant({ api, settings, navigate, initial }: Props) {
  const [page, change] = useState<Page>(initial);
  const [data, setData] = useState<RemoteAssistantSnapshot>();
  const [profile, setProfile] = useState<{ memories: RemoteProfileEntry[]; total: number }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const alive = useRef(true);
  async function run(operation: () => Promise<void>) {
    if (running.current || !alive.current) return false;
    running.current = true;
    setBusy(true); setError("");
    try { await operation(); return true; }
    catch (reason) {
      const code = reason instanceof Error && "code" in reason ? reason.code : undefined;
      setError(code === "FORBIDDEN" ? "请使用已配对的所有者设备。" : code === "METHOD_NOT_FOUND" ? "请更新桌面端后重试。" : "操作未能确认，请刷新后检查最新状态。");
      return false;
    } finally { running.current = false; setBusy(false); }
  }
  async function refresh(next: Page, more = false) {
    if (!api || !alive.current) return;
    if (next === "profile") {
      const previous = more && profile ? profile.memories : [];
      const result = await api.profile(previous.length);
      setProfile({ total: result.total, memories: [...previous, ...result.memories] });
    } else setData(await api.snapshot());
  }
  function go(next: Page) {
    change(next); setProfile(undefined); setError("");
    if (next === "home" || (next === "profile" && data?.primarySessionId)) void run(() => refresh(next));
  }
  useEffect(() => {
    alive.current = true;
    void run(() => refresh(initial));
    return () => { alive.current = false; };
  }, [api, initial]);
  const execute: Execute = async input => {
    if (!api) return false;
    let done = false;
    await run(async () => {
      await api.command(input);
      done = true;
      await refresh(page);
    });
    return done;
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
        {busy && (!data || (page === "profile" && !profile)) && <p role="status">正在加载…</p>}
        {data && page === "home" && <Home data={data} go={go} open={open}/>}
        {data && page === "tasks" && <><TaskHistory open={open}/><Tasks data={data} execute={execute} open={open}/></>}
        {data && page === "reports" && (!data.reports.length ? <p>暂无汇报</p> : [...data.reports].sort((a, b) => b.observedAt - a.observedAt).map((r, index) =>
          <article key={r.taskId + ":" + index}><small>{date(r.observedAt)} · {status[r.state]}</small><h3>{r.title}</h3><p>{r.summary || r.reason}</p></article>))}
        {data && (page === "profile" || page === "reminders") && !data.primarySessionId && <p>请先返回助手首页，点击“开始对话”。</p>}
        {data?.primarySessionId && page === "reminders" && <Reminders rows={data.reminders} execute={execute}/>}
        {page === "profile" && profile && <>
          {!profile.total && <p>暂无已确认的画像</p>}
          {profile.memories.map(m => <ProfileRow key={m.id + ":" + m.revision} row={m} execute={execute}/>)}
          {profile.total > profile.memories.length && <button onClick={() => void run(() => refresh(page, true))}>加载更多</button>}
        </>}
      </fieldset>}
    </div>
  </>;
}
export function mountAssistant(element: HTMLElement, props: Props) {
  const root = createRoot(element);
  root.render(<Assistant {...props}/>);
  return () => root.unmount();
}
