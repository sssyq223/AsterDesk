import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AssistantRemindersPanel } from "./AssistantRemindersPanel";
import { CentralDialog } from "./CentralDialog";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { api } from "../lib/api";
import { buildAssistantWorkOverview } from "../lib/assistant-work-overview";
import { useAppStore } from "../stores/app-store";
import { Button } from "./ui";
import type { AssistantSnapshot, AssistantTaskView, ProjectRecord } from "@asterdesk/shared";
import "./assistant-panel.css";
import { ProposalCard } from "./AssistantProposalCard";
import { AssistantEnvironmentSettings } from "./AssistantChatIdentity";

const labels: Record<string,string> = {pending:"待安排",selecting:"查找会话",dispatching:"正在派工",running:"执行中",reviewing:"评审中",retry_wait:"等待重试",needs_confirmation:"需要你确认",paused:"已暂停调度",cancelling:"正在取消",completed:"已完成",cancelled:"已取消"};
const date = (value?: number) => value ? new Date(value).toLocaleString() : "未设置";
export function AssistantPanel({onClose}:{onClose:()=>void}) {
 const { t } = useTranslation();
 const [snapshot,setSnapshot]=useState<AssistantSnapshot>(),[projects,setProjects]=useState<ProjectRecord[]>([]),[project,setProject]=useState("");
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[title,setTitle]=useState(""),[objective,setObjective]=useState(""),[acceptance,setAcceptance]=useState(""),[report,setReport]=useState("");
 const [consent,setConsent]=useState(false);const request=useRef(crypto.randomUUID()),dialog=useRef<HTMLDialogElement>(null),busyRef=useRef(false);
 const selectSession=useAppStore(s=>s.selectSession),setPage=useAppStore(s=>s.setPage),abortSession=useAppStore(s=>s.abortSession);
 useBlockingOverlay();
 const activeSessionId=useAppStore(s=>s.activeSessionId);
 const sessions=useAppStore(s=>s.sessions);
 const runningSessions=useAppStore(s=>s.runningSessions);
 const pendingPermissions=useAppStore(s=>s.pendingPermissions);
 const settingsSessionId=snapshot?.sessions.find(s=>s.sessionId===activeSessionId)?.sessionId ?? snapshot?.sessions.at(-1)?.sessionId;
 const primarySessionId=snapshot?.primarySessionId ?? settingsSessionId;
 const primaryMessages=useAppStore(s=>primarySessionId?(s.activeSessionId===primarySessionId?s.messages:s.retainedTranscripts[primarySessionId]):undefined);
 const delegatedWork=useMemo(()=>buildAssistantWorkOverview({messages:primaryMessages,sessions,runningSessions,pendingPermissions,maxItems:8}),[primaryMessages,sessions,runningSessions,pendingPermissions]);
 useEffect(()=>{const previous=document.activeElement as HTMLElement|null;dialog.current?.show();dialog.current?.focus();let disposed=false,inflight=false;
  const refresh=async()=>{if(inflight||busyRef.current)return;inflight=true;try{const next=await api.assistantSnapshot();if(!disposed)setSnapshot(next)}catch(e){if(!disposed)setError(String(e))}finally{inflight=false}};
  void api.listProjects().then(r=>{if(!disposed){setProjects(r.projects);setProject(r.projects[0]?.path||"")}}).catch(e=>{if(!disposed)setError(String(e))});void refresh();const off=api.onAssistantTasksChanged(()=>void refresh());const timer=setInterval(()=>void refresh(),3000);
  const escape=(event:KeyboardEvent)=>{if(event.key==="Escape"&&!busyRef.current){event.preventDefault();onClose()}};document.addEventListener("keydown",escape);
  return()=>{disposed=true;off();clearInterval(timer);document.removeEventListener("keydown",escape);dialog.current?.close();previous?.focus()};},[]);
 async function run(fn:()=>Promise<void>){if(busyRef.current)return;busyRef.current=true;setBusy(true);setError("");try{await fn()}catch(e){setError(e instanceof Error?e.message:String(e))}finally{busyRef.current=false;setBusy(false)}}
 async function navigate(id:string){await selectSession(id);setPage("chat");onClose()}
 function control(task:AssistantTaskView,action:"pause"|"resume"|"complete"|"cancel",sessionId?:string){void run(async()=>setSnapshot(await api.assistantControl({id:task.id,action,sessionId})))}
 return <CentralDialog onClose={()=>{if(!busyRef.current)onClose();}}><dialog ref={dialog} id="assistant-task-panel" className="assistant-panel" aria-modal="true" tabIndex={-1} onKeyDown={event=>{
    if(event.key!=="Tab")return;
    const items=Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')).filter(node=>node.getClientRects().length>0);
    if(!items.length){event.preventDefault();return;}
    const first=items[0],last=items[items.length-1];
    if(event.shiftKey&&(document.activeElement===first||document.activeElement===event.currentTarget)){event.preventDefault();last.focus();}
    else if(!event.shiftKey&&(document.activeElement===last||document.activeElement===event.currentTarget)){event.preventDefault();first.focus();}
  }} aria-labelledby="assistant-title" onCancel={e=>{e.preventDefault();if(!busyRef.current)onClose()}}>
  <header><div><h2 id="assistant-title">任务与汇报</h2><p>个人助手 · 任务管理</p></div><Button disabled={busy} onClick={onClose}>关闭</Button></header>
  <div className="assistant-panel-body"><AssistantRemindersPanel enabled={!!snapshot?.primarySessionId} reminders={snapshot?.reminders ?? []} onChanged={async()=>setSnapshot(await api.assistantSnapshot())} />
   {error&&<p role="alert" className="assistant-error">{error}</p>}
   {snapshot&&!snapshot.available&&<p role="status">电脑后台暂不可用，任务记录仍保留，恢复后继续检查。</p>}
   <section className="assistant-panel-intro"><h3>交办工作</h3><p className="assistant-hint">在聊天中告诉助理你想做什么，由它安排和跟进。需要你确认时，任务提案会显示在这里。</p><Button variant="primary" disabled={busy} onClick={()=>void run(async()=>{const source=await api.assistantOpen();await navigate(source.sessionId)})}>打开助理会话</Button></section>
   <AssistantEnvironmentSettings key={settingsSessionId} sessionId={settingsSessionId} />
   <details className="assistant-panel-disclosure"><summary>新建任务</summary><form onSubmit={e=>{e.preventDefault();void run(async()=>{if(!consent)throw Error("请确认后台授权范围");const source=await api.assistantOpen();const next=await api.assistantCreate({requestId:request.current,sourceSessionId:source.sessionId,projectPath:project,title,objective,acceptance,...(report?{reportAt:new Date(report).getTime()}:{})});setSnapshot(next);request.current=crypto.randomUUID();setTitle("");setObjective("");setAcceptance("");setReport("");setConsent(false)})}}>
    <fieldset disabled={busy}><label className="assistant-form-field">本次任务的项目<select value={project} onChange={e=>setProject(e.target.value)} disabled={busy}><option value="">请选择已打开的项目</option>{projects.map(p=><option key={p.path} value={p.path}>{p.name||p.path}</option>)}</select></label><p className="assistant-hint">此表单新建独立工作会话和评审会话，不会改变助理的工作环境；复用已有上下文请通过聊天提案选择。</p><label className="assistant-form-field">任务名称<input required maxLength={200} value={title} onChange={e=>setTitle(e.target.value)}/></label><label className="assistant-form-field">目标<textarea required maxLength={16000} rows={3} value={objective} onChange={e=>setObjective(e.target.value)}/></label><label className="assistant-form-field">验收标准<textarea required maxLength={8000} rows={2} value={acceptance} onChange={e=>setAcceptance(e.target.value)}/></label><label className="assistant-form-field">汇报时间（本地时间，可选，未来 24 小时）<input type="datetime-local" value={report} onChange={e=>setReport(e.target.value)}/></label>
    <label className="assistant-consent"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>授权在所选项目内后台派工与独立评审，最长 24 小时、最多 8 次派工。沿用助理会话的权限上限及模型，未配置时使用应用默认模型；复用会话保留原模型，不自动切换。</label>
    <Button type="submit" variant="primary" disabled={!project||!consent}>保存并安排任务</Button></fieldset>
   </form></details>
   {!!snapshot?.proposals?.length&&<section><h3>待确认的任务提案</h3><p>助理只保存了提案，尚未授权或派工。</p>{snapshot.proposals.map(p=><ProposalCard key={p.requestId} proposal={p} projectPath={p.projectPath ?? snapshot.sessions.find(s=>s.sessionId===p.sourceSessionId)?.projectPath} busy={busy} onConfirm={sessionId=>void run(async()=>{const {createdAt,candidates,...input}=p;setSnapshot(await api.assistantCreate({...input,sessionId}))})} onDiscard={()=>void run(async()=>setSnapshot(await api.assistantControl({id:p.requestId,action:"cancel"})))}/>)}</section>}
   {!!delegatedWork.items.length&&<section aria-labelledby="assistant-delegated-title"><div className="assistant-section-heading"><h3 id="assistant-delegated-title">{t("sessionCollaboration.overviewSectionTitle")}</h3><span className="assistant-count">{delegatedWork.active || delegatedWork.total}</span></div>
    {delegatedWork.items.map(item=><article key={item.messageId} className="assistant-task" data-state={item.state==="waiting_permission"?"needs_confirmation":item.state}><div className="assistant-task-heading"><strong>{item.title}</strong><span>{t({waiting_permission:"sessionCollaboration.statusPermission",running:"sessionCollaboration.statusRunning",queued:"sessionCollaboration.statusQueued",retrying:"sessionCollaboration.statusRetrying",returned:"sessionCollaboration.statusReturned",paused:"sessionCollaboration.statusPaused",failed:"sessionCollaboration.statusFailed",cancelled:"sessionCollaboration.statusCancelled",interrupted:"sessionCollaboration.statusInterrupted",unknown:"sessionCollaboration.statusReceiptUnknown"}[item.state])}</span></div><small>{[item.projectLabel ?? t("sessionCollaboration.overviewNonProject"), item.modelLabel].filter(Boolean).join(" · ")}</small>
     <div className="assistant-task-actions">{item.sessionExists&&<Button variant={item.state==="waiting_permission"?"primary":"secondary"} disabled={busy} onClick={()=>void run(()=>navigate(item.sessionId))}>{t("sessionCollaboration.overviewOpenSession")}</Button>}{item.isActive&&item.sessionExists&&<Button disabled={busy} onClick={()=>void run(()=>abortSession(item.sessionId))}>{t("sessionCollaboration.stopWork")}</Button>}</div>
    </article>)}
   </section>}
   <section aria-labelledby="assistant-managed-title"><div className="assistant-section-heading"><h3 id="assistant-managed-title">管理中的任务</h3><span className="assistant-count">{snapshot?.tasks.filter(t=>!["completed","cancelled"].includes(t.state)).length||0}</span></div>
    {!snapshot?<p>读取任务记录…</p>:!snapshot.tasks.length&&!snapshot.pending.length?<div className="assistant-empty"><strong>还没有任务</strong><p className="assistant-hint">交办后会优先查找已有上下文会话，再安排执行与评审。</p></div>:null}
    {snapshot?.pending.map(r=><article className="assistant-task" key={r.id}><strong>{r.title}</strong><p>{r.error}</p>{!r.cancelled&&<Button disabled={busy} onClick={()=>void run(async()=>setSnapshot(await api.assistantControl({id:r.id,action:"cancel"})))}>取消登记</Button>}</article>)}
    {snapshot?.tasks.map(task=><article key={task.id} className="assistant-task" data-state={task.state}><div className="assistant-task-heading"><strong>{task.title}</strong><span>{labels[task.state]||task.state}</span></div><small>{task.projectPath}</small><p>{task.reason}</p>
     <div className="assistant-task-actions"><Button disabled={busy} onClick={()=>void run(()=>navigate(task.sourceSessionId))}>助理会话</Button>{task.workSessionId&&<Button disabled={busy} onClick={()=>void run(()=>navigate(task.workSessionId!))}>工作会话</Button>}{task.phase==="review"&&task.receipt&&<Button disabled={busy} onClick={()=>void run(()=>navigate(task.receipt!.sessionId))}>评审会话</Button>}
      {!["completed","cancelled","cancelling","paused"].includes(task.state)&&<Button disabled={busy} onClick={()=>control(task,"pause")}>暂停调度</Button>}
      {(task.state==="paused"||(task.state==="needs_confirmation"&&task.resumeState))&&<Button disabled={busy} onClick={()=>control(task,"resume")}>恢复检查</Button>}
      {!["completed","cancelled","cancelling"].includes(task.state)&&<Button disabled={busy} onClick={()=>control(task,"cancel")}>取消任务</Button>}
      {task.state==="needs_confirmation"&&task.reviewSummary!==undefined&&<Button disabled={busy} variant="primary" onClick={()=>control(task,"complete")}>我已核验，确认完成</Button>}
     </div>
     {task.state==="needs_confirmation"&&task.candidates&&<div className="assistant-candidates"><p>请选择要复用的上下文，或新建独立会话：</p>{task.candidates.map(c=><Button key={c.sessionId} disabled={busy} onClick={()=>control(task,"resume",c.sessionId)}>{c.summary}</Button>)}<Button disabled={busy} onClick={()=>control(task,"resume")}>新开会话</Button></div>}
     <details><summary>任务详情与记录</summary><p>{task.objective}</p><p>验收：{task.acceptance}</p><p>汇报：{date(task.reportAt)} {task.reported?"（已保存汇报）":""}</p>{task.retryAt&&<p>下次重试：{date(task.retryAt)}</p>}{task.lastError&&<p>{task.lastError}</p>}{task.reportError&&<p>汇报待重试：{task.reportError}</p>}{task.workSummary&&<><h4>工作摘要</h4><pre>{task.workSummary}</pre></>}{task.reviewSummary&&<><h4>评审摘要</h4><pre>{task.reviewSummary}</pre></>}{task.events.slice(-12).map((event,i)=><p key={i}><small>{date(event.at)} · {event.note}</small></p>)}</details>
    </article>)}
   </section>
   <section aria-labelledby="assistant-inbox-title"><div className="assistant-section-heading"><h3 id="assistant-inbox-title">汇报收件箱</h3><span className="assistant-count">{snapshot?.reports.length||0}</span></div>{snapshot&&!snapshot.reports.length&&<div className="assistant-empty"><strong>暂无汇报</strong><p className="assistant-hint">任务进展和定时汇报会保存在这里。</p></div>}<p className="assistant-hint">到点保存状态快照，无需模型在线；关机或休眠期间无法准时执行，恢复运行后补记。</p>{snapshot?.reports.map(r=><article key={r.key} className="assistant-task"><strong>{r.title} · {labels[r.state]}</strong><small>{date(r.observedAt)}</small><p>{r.reason}</p><pre>{r.summary||"暂未产生结果摘要"}</pre></article>)}</section>
   <p className="assistant-hint assistant-panel-footnote">暂停只停止后续调度，不中断已运行会话。需要审批或补充信息时，请打开对应工作会话处理。</p>
  </div>
 </dialog></CentralDialog>;
}
