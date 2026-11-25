import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ActivityGroupView, SubagentTopologyView, ToolRowView, ToolActionIcon, collectDelegationStatuses, collectDelegationTimings,
  collectDelegationFailures, delegationTimingBounds, delegationIsCreating,
  delegationPayload, subagentOutcome, summarizeSubagentActivity, formatToolDuration,
} from "@asterdesk/chat-ui/transcript";

export type SubagentMessage = {
  id: string; role: string; text?: string; createdAt?: string; parentToolCallId?: string;
  toolCallId?: string; toolName?: string; toolArgs?: unknown; toolResult?: unknown;
  toolStatus?: string; status?: string; isError?: boolean;
};
type Clock = { subscribe(listener: () => void): () => void; now(): number };
type Props<T extends SubagentMessage> = {
  tasks: T[]; messages: T[]; active: boolean; clock: Clock;
  modelLabel(modelId?: string, providerId?: string): string;
  renderMessages(messages: T[], active: boolean): ReactNode;
};
const statusLabels = { running: "运行中", completed: "已完成", timed_out: "已超时", aborted: "已中断", failed: "执行失败", stopped: "已停止", denied: "未获批准" };
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function Chevron() { return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden><path d="m9 5 7 7-7 7" /></svg>; }

export function SubagentMessagePreview({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false), [overflow, setOverflow] = useState(false);
  const content = useRef<HTMLDivElement>(null), id = useId();
  useEffect(() => {
    const node = content.current;
    if (!node) return;
    const measure = () => setOverflow(node.scrollHeight > parseFloat(getComputedStyle(node).lineHeight) * 4 + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [children]);
  return <div className="mobile-subagent-message">
    <div ref={content} id={id} className={`mobile-subagent-message-body${expanded ? " expanded" : ""}`}>{children}</div>
    {overflow ? <button type="button" className="mobile-subagent-message-toggle" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "展开全部"}</button> : null}
  </div>;
}

function SubagentScreen({ title, subtitle, children, onBack }: { title: string; subtitle: string; children: ReactNode; onBack(): void }) {
  const dialog = useRef<HTMLDialogElement>(null), back = useRef<HTMLButtonElement>(null), close = useRef(onBack);
  close.current = onBack;
  const id = useId();
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    node.showModal();
    back.current?.focus({ preventScroll: true });
    // A browser Back gesture returns to the owning conversation as well.
    const key = "asterdesk-subagent-" + id;
    history.pushState({ ...history.state, mobileSubagent: key }, "");
    const pop = () => { if (history.state?.mobileSubagent !== key) close.current(); };
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
      node.close();
      document.body.style.overflow = previousOverflow;
      if (history.state?.mobileSubagent === key) history.back();
    };
  }, [id]);
  return <dialog ref={dialog} className="mobile-subagent-screen thread-content" aria-labelledby={id} onCancel={event => { event.preventDefault(); onBack(); }}>
    <header className="mobile-subagent-screen-header">
      <button ref={back} type="button" className="mobile-subagent-back" aria-label="返回主会话" onClick={onBack}><Chevron /></button>
      <div><h2 id={id}>{title}</h2><div className="mobile-subagent-screen-status" role="status">{subtitle}</div></div>
    </header>
    <div className="mobile-subagent-screen-content">{children}</div>
  </dialog>;
}

export function MobileSubagents<T extends SubagentMessage>(props: Props<T>) {
  const [open, setOpen] = useState(false), [selected, setSelected] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false), detailsId = useId();
  const now = useSyncExternalStore(props.clock.subscribe, props.clock.now, props.clock.now);
  const lastLiveAt = useRef<number | undefined>(undefined);
  if (!props.tasks.length) return null;
  const items = props.messages.filter(message => !message.parentToolCallId && message.role === "tool").map(message => ({ kind: "tool" as const, message }));
  const statuses = collectDelegationStatuses(items, { turnLive: props.active });
  const timings = collectDelegationTimings(items), failures = collectDelegationFailures(items);
  const tasks = props.tasks.map(message => ({ kind: "tool" as const, message }));
  const summary = summarizeSubagentActivity(tasks, statuses), bounds = delegationTimingBounds(tasks, timings);
  const live = summary.running > 0;
  const start = bounds.startedAt ?? Math.min(...props.tasks.map(task => Date.parse(task.createdAt || "") || now));
  if (live) lastLiveAt.current = now;
  const fallbackEnd = Math.max(start, ...props.messages.map(message => Date.parse(message.createdAt || "") || 0), lastLiveAt.current ?? 0);
  const end = bounds.completedAt ?? fallbackEnd;
  const label = live ? "子智能体正在工作" : summary.issues ? "子智能体执行遇到问题" : summary.warnings ? "子智能体已结束，部分任务未完成" : "子智能体已完成";
  const elapsed = live || end > start ? formatToolDuration(Math.max(0, Math.floor(((live ? now : end) - start) / 1000))) : "";
  const message = props.tasks.find(task => task.id === selected) || props.tasks[0];
  const payload = delegationPayload(message), args = record(message.toolArgs), id = string(payload?.delegationId) || message.toolCallId || message.id;
  const outcome = subagentOutcome(message, statuses), creating = outcome === "running" && delegationIsCreating(message);
  const timing = timings.get(id), startedAt = timing?.startedAt ?? Date.parse(message.createdAt || "");
  const completedAt = timing?.completedAt ?? (outcome !== "running" ? fallbackEnd : now);
  const duration = Number.isFinite(startedAt) && completedAt > startedAt ? formatToolDuration(Math.max(0, Math.floor((completedAt - startedAt) / 1000))) : "";
  const name = string(payload?.agent) || string(args.agent) || "子智能体", description = string(args.description), task = string(args.task);
  const model = props.modelLabel(string(args.model) || undefined) || string(args.model);
  const children = props.messages.filter(child => child.parentToolCallId === (message.toolCallId || message.id));
  const result = typeof message.toolResult === "string" ? message.toolResult : Array.isArray(record(message.toolResult).content)
    ? (record(message.toolResult).content as unknown[]).map(block => string(record(block).text)).filter(Boolean).join("\n") : message.text || "";
  const failure = failures.get(id);
  return <div className="mobile-subagent-entry">
    <ActivityGroupView className={`tool-activity-group has-subagents${expanded ? " open" : ""}${live ? " active" : ""}`} open={expanded} detailsId={detailsId} onToggle={() => setExpanded(!expanded)} header={<>
      <span className="tool-activity-icon" aria-hidden><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="3" width="7" height="7" rx="2" /><rect x="14" y="14" width="7" height="7" rx="2" /><path d="M6.5 10v5a2.5 2.5 0 0 0 2.5 2.5h5" /></svg></span>
      <span className="tool-activity-label" title={props.tasks.map(item => [string(record(item.toolArgs).description), delegationIsCreating(item) ? "正在创建" : statusLabels[subagentOutcome(item, statuses)]].filter(Boolean).join(" · ")).join("、")}>{label}</span><span className="subagent-activity-metrics"><span className="subagent-activity-separator"> · </span><span>{summary.finished}/{summary.total}</span>{elapsed ? <><span className="subagent-activity-separator"> · </span><span>{elapsed}</span></> : null}</span><span className="tool-activity-caret"><Chevron /></span>
    </>}>
      <SubagentTopologyView coordinator="主 Agent" summary={`正在协调 ${props.tasks.length} 个委派任务`} label="子智能体任务">
        {props.tasks.map(item => {
          const itemArgs = record(item.toolArgs), itemPayload = delegationPayload(item);
          const itemId = string(itemPayload?.delegationId) || item.toolCallId || item.id;
          const itemOutcome = subagentOutcome(item, statuses), itemCreating = itemOutcome === "running" && delegationIsCreating(item);
          const itemTiming = timings.get(itemId), itemStart = itemTiming?.startedAt ?? Date.parse(item.createdAt || "");
          const itemEnd = itemTiming?.completedAt ?? (itemOutcome === "running" ? now : fallbackEnd);
          const itemDuration = Number.isFinite(itemStart) && itemEnd > itemStart ? formatToolDuration(Math.max(0, Math.floor((itemEnd - itemStart) / 1000))) : "";
          const itemName = string(itemPayload?.agent) || string(itemArgs.agent) || "子智能体";
          const itemModel = props.modelLabel(string(itemArgs.model) || undefined) || string(itemArgs.model);
          const itemStatus = itemCreating ? "正在创建" : statusLabels[itemOutcome];
          const steps = props.messages.filter(child => child.parentToolCallId === (item.toolCallId || item.id) && child.role === "tool").length;
          return <ToolRowView key={item.id} className={`tool-row subagent-topology-node outcome-${itemOutcome.replaceAll("_", "-")}${itemOutcome === "running" ? " is-tool-running" : ""}`} detailsId={`${detailsId}-${item.id}`} header={
            <button type="button" className="subagent-topology-node-header" aria-haspopup="dialog" onClick={() => { setSelected(item.id); setOpen(true); }}>
              <span className="subagent-topology-avatar"><ToolActionIcon tool={{toolName:"Task"}} /><span className="subagent-topology-status-icon" aria-label={itemStatus}>{itemOutcome === "completed" ? "✓" : itemOutcome === "running" ? <span /> : "!"}</span></span>
              <span className="subagent-topology-node-copy">
                <span className="subagent-topology-node-title-row"><span className="subagent-topology-node-title">{itemName}</span>{itemModel ? <span className="subagent-topology-node-model" title={itemModel}>{itemModel}</span> : null}<span className="subagent-topology-node-status" title={itemStatus}>{itemDuration || itemStatus}</span></span>
                <span className="subagent-topology-node-summary">{string(itemArgs.description) || "委派任务"}</span>{steps ? <span className="subagent-topology-node-steps">{steps} 个步骤</span> : null}
              </span>
              {itemOutcome === "running" ? <span className="tool-spinner" aria-label={itemStatus} /> : null}
            </button>
          } />;
        })}
      </SubagentTopologyView>
    </ActivityGroupView>
    {open ? <SubagentScreen title={description || name} subtitle={[name, model, creating ? "正在创建" : statusLabels[outcome], duration].filter(Boolean).join(" · ")} onBack={() => setOpen(false)}>
      {props.tasks.length > 1 ? <nav className="mobile-subagent-switcher" aria-label="切换子智能体">{props.tasks.map(item => <button type="button" key={item.id} aria-current={item.id === message.id ? "page" : undefined} onClick={() => setSelected(item.id)}>{string(record(item.toolArgs).description) || string(record(item.toolArgs).agent) || "子智能体"}</button>)}</nav> : null}
      <div key={message.id} className="mobile-subagent-messages">
        {task ? props.renderMessages([{ ...message, id: message.id + "-request", role: "user", text: task, parentToolCallId: undefined }], false) : null}
        {props.renderMessages(children.map(child => ({ ...child, parentToolCallId: undefined })), outcome === "running")}
        {result && !children.some(child => child.role === "assistant" && child.text?.trim()) ? props.renderMessages([{ ...message, id: message.id + "-result", role: "assistant", text: result, parentToolCallId: undefined }], false) : null}
        {!children.length && !result ? <p className="mobile-subagent-empty" role="status">{outcome === "running" ? "等待子智能体输出…" : "暂无可显示的执行消息"}</p> : null}
        {failure ? <div className="message-error" role="alert"><strong>{failure.code}</strong><p>{failure.message}</p></div> : null}
      </div>
    </SubagentScreen> : null}
  </div>;
}
