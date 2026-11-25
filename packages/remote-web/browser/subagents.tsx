import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  ActivityGroupView, SubagentTopologyView, ToolActionIcon, collectDelegationStatuses,
  collectDelegationTimings, collectDelegationFailures, delegationTimingBounds,
  delegationIsCreating, delegationPayload, subagentOutcome, summarizeSubagentActivity,
  formatToolDuration,
} from "@asterdesk/chat-ui/transcript";

export type SubagentMessage = {
  id: string; role: string; text?: string; createdAt?: string; parentToolCallId?: string;
  toolCallId?: string; toolName?: string; toolArgs?: unknown; toolResult?: unknown;
  toolStatus?: string; status?: string; isError?: boolean;
};
type Clock = { subscribe(listener: () => void): () => void; now(): number };
type Props<T extends SubagentMessage> = {
  tasks: T[]; messages: T[]; active: boolean; expand: boolean; clock: Clock;
  modelLabel(modelId?: string, providerId?: string): string;
  renderMessages(messages: T[], active: boolean): ReactNode;
};
const statusLabels = { running: "运行中", completed: "已完成", timed_out: "已超时", aborted: "已中断", failed: "执行失败", stopped: "已停止", denied: "未获批准" };
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function Chevron() { return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden><path d="m9 5 7 7-7 7" /></svg>; }

export function MobileSubagents<T extends SubagentMessage>(props: Props<T>) {
  const [open, setOpen] = useState(props.expand);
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
  return <ActivityGroupView className={`tool-activity-group has-subagents${open ? " open" : ""}${live ? " active" : ""}`}
    open={open} detailsId={`subagents-${props.tasks[0].id}`} onToggle={() => setOpen(!open)}
    header={<><span className="tool-activity-icon" aria-hidden><ToolActionIcon tool={{ toolName: "Task" }} /></span><span className="tool-activity-copy"><span className={`tool-activity-label${live ? " running" : ""}`}>{label}</span>{elapsed ? <span className="subagent-activity-metrics"> · {elapsed}</span> : null}</span><span className="tool-activity-caret"><Chevron /></span></>}>
    <SubagentTopologyView coordinator="主智能体" summary={`协调 ${summary.total} 个子智能体`} label="子智能体任务">
      {props.tasks.map(message => {
        const payload = delegationPayload(message), id = string(payload?.delegationId) || message.toolCallId || message.id;
        const timing = timings.get(id), outcome = subagentOutcome(message, statuses);
        const children = props.messages.filter(child => child.parentToolCallId === (message.toolCallId || message.id));
        return <SubagentNode key={message.id} message={message} childrenMessages={children} outcome={outcome}
          startedAt={timing?.startedAt ?? Date.parse(message.createdAt || "")} completedAt={timing?.completedAt ?? (outcome !== "running" && fallbackEnd > start ? fallbackEnd : undefined)}
          failure={failures.get(id)} now={now} props={props} />;
      })}
    </SubagentTopologyView>
  </ActivityGroupView>;
}
function SubagentNode<T extends SubagentMessage>({ message, childrenMessages, outcome, startedAt, completedAt, failure, now, props }: {
  message: T; childrenMessages: T[]; outcome: keyof typeof statusLabels; startedAt?: number; completedAt?: number;
  failure?: { code: string; message: string }; now: number; props: Props<T>;
}) {
  const [open, setOpen] = useState(false);
  const args = record(message.toolArgs), payload = delegationPayload(message);
  const creating = outcome === "running" && delegationIsCreating(message);
  const name = string(payload?.agent) || string(args.agent) || "子智能体";
  const description = string(args.description), task = string(args.task);
  const model = props.modelLabel(string(args.model) || undefined) || string(args.model);
  const durationEnd = completedAt ?? (outcome === "running" ? now : undefined);
  const duration = Number.isFinite(startedAt) && durationEnd !== undefined && durationEnd > startedAt! ? formatToolDuration(Math.max(0, Math.floor((durationEnd - startedAt!) / 1000))) : "";
  const detailsId = `subagent-${message.id}`;
  const result = typeof message.toolResult === "string" ? message.toolResult : Array.isArray(record(message.toolResult).content)
    ? (record(message.toolResult).content as unknown[]).map(block => string(record(block).text)).filter(Boolean).join("\n") : message.text || "";
  return <div className={`subagent-topology-node outcome-${creating ? "creating" : outcome.replaceAll("_", "-")}${open ? " open" : ""}`} role="listitem">
    <button type="button" className="subagent-topology-node-header" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
      <span className="subagent-topology-avatar" aria-hidden><ToolActionIcon tool={{ toolName: "Task" }} /><span className="subagent-topology-status-icon"><span /></span></span>
      <span className="subagent-topology-node-copy"><span className="subagent-topology-node-title-row"><span className="subagent-topology-node-title">{name}</span>{model ? <span className="subagent-topology-node-model" title={model}>{model}</span> : null}<span className="subagent-topology-node-status">{creating ? "正在创建" : statusLabels[outcome]}</span></span>
        {description ? <span className="subagent-topology-node-summary">{description}</span> : null}<span className="subagent-topology-node-steps">{duration}</span></span><Chevron />
    </button>
    {open ? <div id={detailsId} className="subagent-run">
      {task ? <div className="prose-chat"><p>{task}</p></div> : null}
      {props.renderMessages(childrenMessages.map(child => ({ ...child, parentToolCallId: undefined })), outcome === "running")}
      {result && !childrenMessages.some(child => child.role === "assistant" && child.text?.trim()) ? <div className="prose-chat"><p>{result}</p></div> : null}
      {failure ? <div className="message-error" role="alert"><strong>{failure.code}</strong><p>{failure.message}</p></div> : null}
    </div> : null}
  </div>;
}
