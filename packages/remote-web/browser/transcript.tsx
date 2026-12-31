import { createPortal } from "react-dom";
import { getHistorySlot, subscribeHistorySlot } from "./assistant-cards";
import { useReminderCheckIns } from "./reminder-check-ins";
import { Fragment, memo, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { mobileToolActivityPresentation, mobileToolPresentation } from "./tool-presentation";
import { projectMobileActivityParts, type MobileActivityItem } from "./activity-parts";
import { MobileSubagents, SubagentMessagePreview } from "./subagents";
import { assistantTimeBreaks, assistantTimeLabel, useTranscriptDay } from "@asterdesk/chat-ui/assistant-time";
import { assistantWorkLink, type AssistantWorkLink } from "@asterdesk/chat-ui/assistant-work";
import { AssistantMemorySavedTags, AssistantQuickReplyBar, AssistantReminderBubbleActions, WorkCard, WorkHistory, historicalReceipt, useAssistantCards, type ChatAccess } from "./assistant-cards";
import { extractAssistantMemoryTags, type AssistantMemoryTag } from "@asterdesk/chat-ui/assistant-memory";
import type { RemoteAssistantChat } from "@asterdesk/shared";
import { isDelegationStartTool } from "@asterdesk/chat-ui/transcript";
import { createRoot, type Root } from "react-dom/client";
import { RemoteAttachment } from "./attachment-image";
import { RemoteMarkdown } from "./markdown";
import { MessageDetail } from "./message-detail";
import { createTranscriptGroupSnapshots, sameTranscriptTurnProps, snapshotTranscriptValue, transcriptGroupKey, type TranscriptGroup as Group, type TranscriptMessage as Message } from "./transcript-reuse";
import { flushSync } from "react-dom";
import { MessageFrame, MessageImageRow, ActivityGroupView, TurnProcessView, ToolRowView, PermissionCardView, QuestionCard, SharedChatView, Button, ToolActionIcon, ProviderReconnectView, ThinkingRowView, ThinkingPreview, latestThinkingPreviewLine } from "@asterdesk/chat-ui/transcript";
import type { AskToolQuestion, ProviderReconnectState } from "@asterdesk/shared";
import { PROVIDER_RETRY_MAX_RETRIES, sessionLinkSpans } from "@asterdesk/shared";
import { formatToolDuration, getToolAction } from "@asterdesk/chat-ui/transcript";
import "@asterdesk/chat-ui/messages.css";
import "@asterdesk/chat-ui/prose.css";
import "@asterdesk/chat-ui/readability.css";
import "./transcript.css";

// Protocol projection belongs to the remote client; no Electron/store dependencies.
type TurnState = { active: boolean; startedAt: number; endedAt: number; visibleEndedAt?: number; standaloneCompaction?: boolean; status?: string; activity?: string; providerReconnect?: ProviderReconnectState; providerWaiting?: { since: number } };
type Props = {
 // Session identity scopes reuse/disclosure state; revise when stable formatters change their output.
 sessionKey?: string; renderRevision?: number | string;
 assistantAccess?: ChatAccess; personalAssistant?: boolean; groups: Group[]; turnState: TurnState; expandTools: boolean; showThinking?: boolean; hasMoreHistory: boolean; loadingHistory: boolean; historyLoadError?: boolean; compactMessages?: boolean;
 displayText(message: Message): string;
 modelLabel(modelId?: string, providerId?: string): string;
 timestamp(value?: string): {dateTime: string; short: string; full: string} | null;
 loadAttachmentImage?(messageId: string, index: number): Promise<string>;
 readMessageChunk?(messageId: string, offset: number): Promise<{ text: string; nextOffset?: number }>;
 onSource(id: string): void; onSideAsk(id: string): void; onHistory(): void; onTurnHistory?(turnId: string): void;
 retryPending?: boolean; onRetryNow?: () => void;
 toolAction(name?: string): string; toolLabel(action: string, running: boolean): string;
};
const roots = new Map<HTMLElement, Root>();
const transcriptInputs = new Map<HTMLElement, { sessionKey?: string; prepare: ReturnType<typeof createTranscriptInputs> }>();

// The chat element survives clearTranscript on navigation, and sessionStorage
// bridges full page reloads in the same tab. Retain only IDs and the
// provisional thinking count, not message snapshots or a turn-wide maximum.
type ThinkingStepEntry = { turn: string; reply: string; steps: number };
const thinkingSteps = new WeakMap<HTMLElement, Map<string, ThinkingStepEntry>>();
const maxThinkingSessions = 10;
const thinkingStepsStorageKey = "asterdesk.mobile.thinkingSteps.v1";
function readThinkingStepsStorage(): Map<string, ThinkingStepEntry> | undefined {
 try {
  const raw = globalThis.sessionStorage?.getItem(thinkingStepsStorageKey);
  if (!raw) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return undefined;
  const map = new Map<string, ThinkingStepEntry>();
  for (const item of parsed) {
   if (!Array.isArray(item) || item.length !== 2) continue;
   const [key, value] = item;
   if (typeof key !== "string" || !key || !value || typeof value !== "object") continue;
   const { turn, reply, steps } = value as Record<string, unknown>;
   if (typeof turn !== "string" || !turn || typeof reply !== "string" || !reply ||
       typeof steps !== "number" || !Number.isSafeInteger(steps) || steps <= 0) continue;
   map.set(key, { turn, reply, steps });
   if (map.size > maxThinkingSessions) map.delete(map.keys().next().value!);
  }
  return map.size ? map : undefined;
 } catch {
  return undefined;
 }
}
function writeThinkingStepsStorage(sessions: Map<string, ThinkingStepEntry> | undefined) {
 try {
  const storage = globalThis.sessionStorage;
  if (!storage) return;
  if (!sessions?.size) storage.removeItem(thinkingStepsStorageKey);
  else storage.setItem(thinkingStepsStorageKey, JSON.stringify([...sessions.entries()]));
 } catch {
  // Restricted storage contexts still retain in-memory SPA navigation state.
 }
}
function keepThinkingStep(element: HTMLElement, props: Props): Props {
 const { sessionKey, turnState, groups } = props;
 if (!sessionKey || props.personalAssistant || turnState.standaloneCompaction) return props;
 let sessions = thinkingSteps.get(element);
 if (!sessions) {
  sessions = readThinkingStepsStorage();
  if (sessions) thinkingSteps.set(element, sessions);
 }
 // A selection preview has no status yet. A completed attach has a status
 // but no end timestamp. Only the former may borrow a step without consuming it.
 const preview = !turnState.active && !turnState.status && !turnState.endedAt;
 const previous = sessions?.get(sessionKey);
 let dirty = false;
 if (!preview && sessions?.delete(sessionKey)) dirty = true;
 if (!turnState.active && !(preview && previous)) {
  if (dirty) writeThinkingStepsStorage(sessions);
  return props;
 }
 const group = groups.at(-1);
 const turn = group?.history?.liveTurnId || group?.turnId;
 if (!group || !turn) {
  if (dirty) writeThinkingStepsStorage(sessions);
  return props;
 }
 let index = group.responses.length - 1;
 while (group.responses[index]?.parentToolCallId) index--;
 const reply = group.responses[index];
 if (reply?.role !== 'assistant' || !reply.id || reply.status !== 'streaming') {
  if (dirty) writeThinkingStepsStorage(sessions);
  return props;
 }
 const steps = Math.max(group.history?.steps ?? 0, group.metrics.steps);
 const thinking = !reply.text?.trim() && !!reply.thinking?.trim();
 const carry = previous?.turn === turn && previous.reply === reply.id && previous.steps === steps + 1 &&
  (!!reply.text?.trim() || (preview && thinking));
 if (turnState.active && (thinking || carry)) {
  if (!sessions) thinkingSteps.set(element, sessions = new Map());
  sessions.set(sessionKey, carry ? previous : { turn, reply: reply.id, steps });
  if (sessions.size > maxThinkingSessions) sessions.delete(sessions.keys().next().value!);
  dirty = true;
 }
 if (dirty) writeThinkingStepsStorage(sessions);
 if (!carry) return props;
 const latest = { ...group, metrics: { ...group.metrics, steps: previous.steps } };
 return { ...props, groups: [...groups.slice(0, -1), latest] };
}
function createTranscriptInputs() {
 let current: Props;
 let turnState: TurnState | undefined;
 const groups = createTranscriptGroupSnapshots();
 // Handlers retain identity for memoized turns, but always call the latest source.
 const callbacks = {
  onSource: (id: string) => current.onSource(id),
  onSideAsk: (id: string) => current.onSideAsk(id),
  onHistory: () => current.onHistory(),
  onTurnHistory: (turnId: string) => current.onTurnHistory?.(turnId),
  onRetryNow: () => current.onRetryNow?.(),
  loadAttachmentImage: (id: string, index: number) => current.loadAttachmentImage?.(id, index) ?? Promise.reject(new Error("Attachment reader unavailable")),
  readMessageChunk: (id: string, offset: number) => current.readMessageChunk?.(id, offset) ?? Promise.reject(new Error("Message reader unavailable")),
 };
 return (props: Props): Props => {
  current = props;
  turnState = snapshotTranscriptValue(props.turnState, turnState);
  return { ...props, ...callbacks, historyLoadError: !!props.historyLoadError, groups: groups(props.groups, props.sessionKey), turnState,
   onTurnHistory: props.onTurnHistory ? callbacks.onTurnHistory : undefined,
   onRetryNow: props.onRetryNow ? callbacks.onRetryNow : undefined,
   loadAttachmentImage: props.loadAttachmentImage ? callbacks.loadAttachmentImage : undefined,
   readMessageChunk: props.readMessageChunk ? callbacks.readMessageChunk : undefined };
 };
}
function mount(element: HTMLElement, node: ReactNode) {
 let root = roots.get(element); if (!root) { root = createRoot(element); roots.set(element, root); }
 flushSync(() => root!.render(node));
}
export function clearTranscript(element: HTMLElement) {
 const root = roots.get(element); if (root) { flushSync(() => root.unmount()); roots.delete(element); }
 transcriptInputs.delete(element);
}
// The page header and the live turn label consume one clock snapshot.
let transcriptNow = Date.now();
const clockListeners = new Set<() => void>();
export function getTranscriptClock() { return transcriptNow; }
export function elapsedSeconds(ms: number) { return Math.max(0, Math.ceil(ms / 1000)); }
export function updateTranscriptClock(now: number) {
 if (now === transcriptNow) return;
 transcriptNow = now;
 flushSync(() => clockListeners.forEach(listener => listener()));
}
function subscribeTranscriptClock(listener: () => void) {
 clockListeners.add(listener);
 return () => { clockListeners.delete(listener); };
}
function Chevron() { return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>; }
function Clock({ state }: { state: TurnState }) {
 const now = useSyncExternalStore(subscribeTranscriptClock, getTranscriptClock, getTranscriptClock);
 return <>用时{elapsed(Math.max(0, (state.active ? now : state.endedAt) - state.startedAt))}</>;
}
function elapsed(ms: number) {
 const seconds = elapsedSeconds(ms);
 const minutes = Math.floor(seconds / 60) % 60, hours = Math.floor(seconds / 3600) % 24, days = Math.floor(seconds / 86400);
 if (seconds < 60) return `${seconds}秒`;
 if (seconds < 3600) return `${minutes}分${seconds % 60}秒`;
 if (seconds < 86400) return `${hours}小时${minutes}分${seconds % 60}秒`;
 return `${days}天${hours}小时${minutes}分${seconds % 60}秒`;
}
function ProviderWaiting({ since }: { since: number }) {
 const [now, setNow] = useState(Date.now);
 useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [since]);
 return <ProviderReconnectView phase="waiting-model" retryElapsed={false} label={<span className="working-indicator-label">等待模型响应</span>} elapsedLabel={formatToolDuration(Math.max(0, Math.floor((now - since) / 1000)))} />;
}
function ProviderReconnect({ state, props }: { state: ProviderReconnectState; props: Props }) {
 const [now, setNow] = useState(Date.now);
 useEffect(() => { setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [state.since]);
 return <ProviderReconnectView phase="retrying" label={<span className="working-indicator-label">正在重连 · 第 {state.attempt}/{PROVIDER_RETRY_MAX_RETRIES} 次</span>}
  elapsedLabel={'已等待 ' + formatToolDuration(Math.max(0, Math.floor((now - state.since) / 1000)))}
  actions={props.onRetryNow ? <Button variant="secondary" size="sm" disabled={props.retryPending} onClick={props.onRetryNow}>{props.retryPending ? '正在重试…' : '立即重试'}</Button> : null} />;
}
function Thinking({ text, streaming }: { text: string; streaming: boolean }) {
 const [open, setOpen] = useState(false);
 const detailsId = useId();
 if (!text.trim()) return null;
 return <ThinkingRowView open={open} streaming={streaming} detailsId={detailsId}
  label={streaming ? '正在思考' : '已思考'} toggleLabel={open ? '收起思考内容' : '展开思考内容'}
  onToggle={() => setOpen(!open)} preview={streaming ? <ThinkingPreview source={latestThinkingPreviewLine(text)} /> : undefined}>
  <button type="button" className="disclosure-collapse-rail" aria-label="收起思考内容" onClick={() => setOpen(false)} />
  <div className="prose-chat thinking-prose" tabIndex={0} role="region" aria-label="思考内容"><RemoteMarkdown text={text} streaming={streaming} /></div>
 </ThinkingRowView>;
}
function userText(text: string, open: Props['onSource']) {
 if (!text.includes('asterdesk://session/')) return text;
 const links = sessionLinkSpans(text);
 if (!links.length) return text;
 const parts: ReactNode[] = [];
 let offset = 0;
 for (const link of links) {
  parts.push(text.slice(offset, link.start),
   <button type="button" className="mobile-session-reference" key={link.start} onClick={() => open(link.sessionId)}>
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
     <path d="M21 11.5a9 9 0 0 1-9 9 9.2 9.2 0 0 1-4-.9L3 21l1.4-5a9 9 0 1 1 16.6-4.5Z" />
    </svg><span>{link.title}</span>
   </button>);
  offset = link.end;
 }
 parts.push(text.slice(offset));
 return parts;
}
function MessageView({ message, metadata, props, showMetadata = true }: { message: Message; metadata?: Message; props: Props; showMetadata?: boolean }) {
 if (message.role === 'compaction') return <div className="transcript-compaction-row" data-compaction-id={message.id} role="status"><span className="transcript-compaction-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M8 4H3v16h5M16 4h5v16h-5M9 9h6M9 14h5" /></svg></span><span className="transcript-compaction-copy transcript-compaction-label">{message.text}</span></div>;
 const user = message.role === 'user', origin = message.sessionMessage;
 const time = props.timestamp(message.createdAt), model = !user ? props.modelLabel(message.modelId || metadata?.modelId, message.providerId || metadata?.providerId) : '';
 const sideAsk = !user && message.status !== 'streaming' && !!message.text?.trim();
 const attachments = (message.attachments || []).map((attachment, index) => ({ attachment, index }));
 const isImage = ({ attachment }: typeof attachments[number]) => attachment.kind === 'image' || !!attachment.mimeType?.startsWith('image/');
 const images = user ? attachments.filter(isImage) : [];
 const inlineAttachments = user ? attachments.filter(item => !isImage(item)) : attachments;
 const renderAttachment = ({ attachment, index }: typeof attachments[number]) => <RemoteAttachment attachment={attachment} messageId={message.id} index={index} load={props.loadAttachmentImage} key={`${attachment.id || index}:${attachment.ref || ""}`} />;
 if (!message.text?.trim() && !attachments.length && !message.displayTruncated) return null;
 const text = props.displayText(message);
 const body = user ? <div className="message-text message-user-text selectable">{userText(text, props.onSource)}</div>
  : <RemoteMarkdown text={text} streaming={message.status === 'streaming'} />;
 return <MessageFrame rowProps={{ className: `message-row ${origin ? 'session-message' : message.role}${message.status === 'streaming' ? ' streaming' : ''}${message.status === 'queued' ? ' queued' : ''}${message.status === 'canceled' ? ' canceled' : ''}`, 'data-message-id': message.id, 'data-exact-time': !showMetadata ? time?.full : undefined, role: 'article', 'aria-label': origin ? 'Agent 消息' : user ? '用户消息' : '助手消息' }}
  showBubble={!!(message.text || inlineAttachments.length)}
  before={<>
   {['error','queued','canceled'].includes(message.status || '') ? <div className="message-state">{message.status === 'queued' ? '已加入队列' : message.status === 'canceled' ? '已取消' : '发送失败'}</div> : null}
   {images.length ? <MessageImageRow aria-label="消息图片">{images.map(renderAttachment)}</MessageImageRow> : null}
  </>}
  content={<>
   {inlineAttachments.length ? <div className="message-attachments" role="list">{inlineAttachments.map(renderAttachment)}</div> : null}
   {props.compactMessages ? <SubagentMessagePreview>{body}</SubagentMessagePreview> : body}
   {message.displayTruncated ? <MessageDetail messageId={message.id} read={props.readMessageChunk} /> : null}
  </>}
  actions={showMetadata ? <div className="message-actions message-meta">
   {model ? <span className="message-meta-model">{model}</span> : null}
   {origin ? <button type="button" className="message-meta-source" onClick={() => props.onSource(origin.sourceSessionId)}>来自 {origin.sourceTitle?.trim() || 'Agent 消息'}</button> : null}
   {time ? <time className="message-meta-time" dateTime={time.dateTime} title={time.full}>{time.short}</time> : null}
   {sideAsk ? <button type="button" className="message-meta-sideask" aria-label="针对这条回复发起 Side Ask" onClick={() => props.onSideAsk(message.id)}>↗</button> : null}
  </div> : undefined} />;
}
function ToolDetails({ message, props }: { message: Message; props: Props }) {
 const [open, setOpen] = useState(false);
 const stringify = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
 const presentation = mobileToolPresentation(message);
 // Remote clients do not load third-party favicons from tool results.
 const iconTool = { toolName: message.toolName, toolArgs: message.toolArgs };
 return <ToolRowView className={`tool-row status-${presentation.running ? 'running' : message.isError ? 'error' : message.toolStatus || 'success'}${presentation.running ? ' is-tool-running' : ''}${open ? ' open' : ''}`} data-message-id={message.id} role="region" aria-label={presentation.label} detailsId={'tool-' + message.id}
   header={<div className="tool-row-head"><button className="tool-row-header" type="button" aria-expanded={open} aria-controls={'tool-' + message.id} onClick={() => setOpen(!open)}><span className="tool-row-icon"><ToolActionIcon tool={iconTool} /></span><span className="tool-row-name">{presentation.label}</span>{presentation.summary ? <span className="tool-row-summary" title={presentation.summary}>{presentation.summary}</span> : null}<span className="tool-row-caret"><Chevron /></span><span className={`tool-row-status tool-row-state ${presentation.running ? 'is-running' : message.isError ? 'is-error' : 'is-complete'}`} role="status">{presentation.running ? '运行中' : message.isError ? '失败' : '已完成'}</span></button></div>}
   details={open ? <>{message.toolArgs !== undefined ? <><div>参数</div><pre>{stringify(message.toolArgs)}</pre></> : null}{message.toolResult !== undefined || message.text ? <><div>结果</div><pre>{stringify(message.toolResult ?? message.text)}</pre></> : null}{message.displayTruncated ? <MessageDetail messageId={message.id} read={props.readMessageChunk} /> : null}</> : undefined} />;
}
function Activity({ items, liveThought, props, messages, active, live }: { items: MobileActivityItem<Message>[]; liveThought?: Message; props: Props; messages: Message[]; active: boolean; live: boolean }) {
 const [open, setOpen] = useState(props.expandTools);
 const delegates = items.filter(item => item.kind === 'tool' && isDelegationStartTool(item.message.toolName));
 if (delegates.length) {
  const ordinary = items.filter(item => !delegates.includes(item));
  return <><MobileSubagents tasks={delegates.map(item => item.message)} messages={messages} active={active}
   clock={{subscribe:subscribeTranscriptClock,now:getTranscriptClock}} modelLabel={props.modelLabel}
   renderMessages={(children, childActive) => <Parts messages={children} props={{...props,compactMessages:true}} active={childActive} />} />
   {ordinary.length ? <Activity items={ordinary} liveThought={liveThought} props={props} messages={messages} active={active} live={live} /> : null}</>;
 }
 const tools = items.filter(item => item.kind === 'tool');
 const showThinking = props.showThinking === true;
 const preview = liveThought?.thinking ? <ThinkingPreview source={latestThinkingPreviewLine(liveThought.thinking)} /> : null;
 if (!tools.length) return showThinking ? <>{items.map(item => <Thinking key={item.message.id} text={item.message.thinking || ''} streaming={item.message === liveThought} />)}</>
  : preview ? <div className="tool-activity-thinking-inline" role="note">{preview}</div> : null;
 const { running, headerTool, label } = mobileToolActivityPresentation(tools.map(item => item.message), live);
 return <ActivityGroupView className={`tool-activity-group${open ? ' open' : ''}${running || preview ? ' active' : ''}${running ? ' is-tool-running' : ''}`} open={open} detailsId={'tools-' + items[0].message.id} onToggle={() => setOpen(!open)}
  header={<>{preview && !running ? null : <span className="tool-activity-icon" aria-hidden><ToolActionIcon tool={headerTool ? { toolName: headerTool.toolName, toolArgs: headerTool.toolArgs } : undefined} /></span>}{preview && !running ? <span className="tool-activity-label running">{preview}</span> : <SharedChatView kind="activity" label={label} running={running} />}<span className="tool-activity-caret"><Chevron /></span></>}>
  {items.map(item => item.kind === 'tool' ? <ToolDetails key={item.message.id} message={item.message} props={props} />
   : showThinking ? <Thinking key={item.message.id} text={item.message.thinking || ''} streaming={item.message === liveThought} /> : null)}
  {!showThinking && preview ? <div className="tool-activity-thinking-inline" role="note">{preview}</div> : null}
 </ActivityGroupView>;
}
function Parts({ messages, props, active, individualTools, projected }: { messages: Message[]; props: Props; active: boolean; individualTools?: boolean; projected?: ReturnType<typeof projectMobileActivityParts<Message>> }) {
 const parts = projected ?? projectMobileActivityParts(messages, active, individualTools);
 return <>{parts.map((part, index) => part.kind === 'activity'
  ? <div className="turn-process-step" key={'activity-' + part.items[0].message.id}><Activity items={part.items} liveThought={part.liveThought} props={props} messages={messages} active={active} live={active && index === parts.length - 1} /></div>
  : <div className="turn-process-step" key={part.message.id}>{part.kind === 'tool'
    ? <ToolDetails message={part.message} props={props} />
    : <MessageView message={part.message} props={props} showMetadata={part.message.role === 'user'} />}</div>)}</>;
}
const Turn = memo(function Turn({ group, latest, props }: { group: Group; latest: boolean; props: Props }) {
 const [open, setOpen] = useState<boolean>();
 const active = latest && props.turnState.active && !props.turnState.standaloneCompaction;
 const stableSteps = Math.max(group.history?.steps ?? 0, group.metrics.steps);
 // Only a successfully completed turn can promote its last reply to a conclusion.
 const concluded = !group.history?.partialAfter && !active && (!latest || props.turnState.standaloneCompaction || props.turnState.status === '已完成' || !props.turnState.status);
 let finalIndex = -1;
 if (concluded) for (let i = group.responses.length - 1; i >= 0; i--) if (!group.responses[i].parentToolCallId && group.responses[i].role === 'assistant' && group.responses[i].text) { finalIndex = i; break; }
 const history = active ? undefined : group.history;
 // A later timeline record must stay after the reply it follows.
 if (finalIndex >= 0 && group.responses.slice(finalIndex + 1).some(message => message.role === 'compaction' ||
  (history && !message.parentToolCallId && (message.role === 'tool' || message.role === 'user')))) finalIndex = -1;
 const final = finalIndex >= 0 ? group.responses[finalIndex] : undefined;
 const hasSteps = group.responses.length > (final ? 1 : 0) || !!final?.thinking?.trim();
 const pageTurnId = history?.partialBefore && props.hasMoreHistory && props.onTurnHistory ? history.turnId : undefined;
 // A page containing only the answer has nothing to auto-expand. Leave the
 // first tap available to request the missing steps even with expandTools on.
 const defaultOpen = pageTurnId ? props.expandTools && hasSteps : finalIndex < 0 || props.expandTools;
 const processOpen = active || (open ?? defaultOpen);
 // Keep collapsed turns cheap. Live turns use the original immutable response array.
 const parts = !processOpen ? [] : !final ? group.responses : group.responses.flatMap((message, i) => i !== finalIndex ? [message]
  : message.thinking?.trim() ? [{...message, text:'', attachments:[]}] : []);
 function toggleProcess() {
  setOpen(!processOpen);
  if (!processOpen && pageTurnId && !props.loadingHistory) props.onTurnHistory?.(pageTurnId);
 }
 const metadata = [...group.responses].reverse().find(m => !m.parentToolCallId && (m.modelId || m.providerId));
 const measured = latest && !props.turnState.standaloneCompaction && props.turnState.endedAt ? props.turnState.endedAt - props.turnState.startedAt : group.history?.durationMs ?? group.metrics.durationMs;
 // Match desktop waiting-row ownership: tool activity and streamed replies already
 // show progress; later visible output also replaces an older waiting snapshot.
 const projected = active ? projectMobileActivityParts(parts, true) : undefined;
 const tail = projected?.at(-1);
 const toolActivity = tail?.kind === 'activity' && tail.items.some(item => item.kind === 'tool');
 const answering = tail?.kind === 'message' && tail.message.role === 'assistant' && tail.message.status === 'streaming' && !!tail.message.text?.trim();
 const outputAt = tail?.kind === 'activity' && toolActivity ? tail.items.at(-1)?.message.createdAt
  : tail?.kind === 'message' && tail.message.role === 'assistant' && tail.message.text?.trim() ? tail.message.createdAt : undefined;
 const waitingReplaced = outputAt && props.turnState.providerWaiting && Date.parse(outputAt) >= props.turnState.providerWaiting.since;
 const showProviderWaiting = !toolActivity && !answering && !waitingReplaced;
 const partial = group.history?.partialBefore || group.history?.partialAfter;
 const loadedOnly = partial && group.history?.steps == null;
 // An empty host list is authoritative. Older hosts only expose loaded tools.
 const actions = processOpen && history ? history.toolActions ?? parts.flatMap(message =>
  message.role === 'tool' && !message.parentToolCallId ? [getToolAction(message.toolName)] : []) : [];
 const actionSummary = [...new Set(actions)].map(action => props.toolLabel(action, false)).join('、');
 const historyHint = partial ? <span className="turn-history-hint"> · 部分历史</span> : null;
 const label = active ? <span className="tool-activity-label turn-process-label"><Clock state={props.turnState} />{stableSteps ? <><span className="transcript-meta-separator">·</span>{loadedOnly ? '已加载 ' : ''}{stableSteps} 个步骤</> : null}{historyHint}</span> : <span className="tool-activity-label turn-process-label"><SharedChatView kind="summary" elapsed={(!partial || group.history?.durationMs != null) && measured ? '用时' + elapsed(measured) : undefined} steps={stableSteps ? `${loadedOnly ? '已加载 ' : ''}${stableSteps} 个步骤` : loadedOnly ? '已加载的步骤' : undefined} />{historyHint}</span>;
 return <section className="turn-group">
  {group.request ? <MessageView message={group.request} props={props} /> : null}
  <div className="turn-response assistant-turn" data-turn-settled={!active ? 'true' : undefined}>
   <TurnProcessView processOpen={processOpen} isActive={active} hasBody={hasSteps || !!pageTurnId} showHeader={active || hasSteps || !!measured || !!stableSteps || !!partial} detailsId={'process-' + (group.request?.id || group.responses[0]?.id || 'empty')} onToggle={toggleProcess} label={label} caret={<Chevron />} runtimePhase={active && props.turnState.activity !== 'compaction' ? props.turnState.providerReconnect ? <ProviderReconnect state={props.turnState.providerReconnect} props={props} /> : props.turnState.providerWaiting && showProviderWaiting ? <ProviderWaiting since={props.turnState.providerWaiting.since} /> : props.turnState.providerWaiting ? undefined : props.turnState.status !== '正在工作' ? props.turnState.status : undefined : undefined} >
    {processOpen ? <>
     {actionSummary && <div className="turn-history-actions">{actionSummary}</div>}
     <Parts messages={parts} props={props} active={active} individualTools={!!actionSummary} projected={projected} />
    </> : null}
   </TurnProcessView>
   {final ? <MessageView message={final} metadata={metadata} props={props} /> : null}
  </div>
 </section>;
}, sameTranscriptTurnProps);
type AssistantRow = Message & { link?: AssistantWorkLink; proposal?: RemoteAssistantChat["proposals"][number]; memoryTags?: AssistantMemoryTag[] };
function assistantRows(group: Group, active: boolean, receipts: Set<string>): AssistantRow[] {
 const rows: AssistantRow[] = [];
 const tools: Message[] = [];
 let failure: string | undefined;
 for (const message of [group.request, ...group.responses]) {
  if (!message || message.parentToolCallId || message.sessionMessage) continue;
  if (message.role === 'tool') {
   tools.push(message);
   const link = !message.isError && !message.error && message.toolStatus !== 'running' &&
    message.toolName === 'plugin_pi_session_orchestrator_SessionTask'
    ? assistantWorkLink({ ...message, content: message.text }) : undefined;
   if (link && !receipts.has(link.messageId)) {
    receipts.add(link.messageId);
    rows.push({ ...message, link });
   } else if (message.toolName === 'send_voice' && message.toolStatus === 'success' && !message.isError) {
    const rawResult = message.toolResult && typeof message.toolResult === 'object' ? message.toolResult as Record<string, unknown> : undefined;
    const payload = (rawResult?.structuredResult ?? rawResult?.details ?? rawResult) as { text?: unknown } | undefined;
    const voiceText = typeof payload?.text === 'string' && payload.text.trim() ? payload.text.trim() : message.text?.trim();
    if (voiceText) rows.push({ ...message, role: 'assistant', text: `🔊 ${voiceText}` });
   } else if ((message.toolName === 'asktool' || message.toolName === 'AskUserQuestion') && message.toolStatus === 'success' && !message.isError && message.text?.trim()) {
    rows.push({ ...message, role: 'assistant', text: message.text.trim() });
   }
   if (message.toolStatus === 'denied') failure = '这项操作未获授权，未执行。';
   else if (message.isError || message.toolStatus === 'error') failure = '操作未完成，可以让我重试。';
   continue;
  }
  if (message.role !== 'user' && message.role !== 'assistant') continue;
  if (message.role === 'assistant') {
   if (message.error || message.status === 'error' || message.status === 'aborted') {
    failure = message.status === 'aborted' ? '回复已停止。' : '回复失败，请重试。';
    continue;
   }
   if (message.text?.trim()) failure = undefined;
  }
  if (message.text?.trim() || message.attachments?.length || message.displayTruncated) rows.push(message);
 }
 if (!active && failure) rows.push({ id: 'failure-' + (group.turnId || group.responses.at(-1)?.id), role: 'assistant', text: failure });
 if (!active && tools.length) {
  const memoryTags = extractAssistantMemoryTags(tools);
  if (memoryTags.length) {
   for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role === 'assistant' && !rows[i].link && !rows[i].proposal) {
     rows[i] = { ...rows[i], memoryTags };
     break;
    }
   }
  }
 }
 return rows;
}

const AssistantTimeMarker = memo(function AssistantTimeMarker({ at, now }: { at: string; now: number }) {
 return <div className="assistant-time-marker"><time dateTime={at}>{assistantTimeLabel(at, now)}</time></div>;
});

function useMessageTime() {
 const [time, setTime] = useState("");
 const timer = useRef<number | undefined>(undefined);
 const point = useRef({ x: 0, y: 0 });
 const cancel = () => window.clearTimeout(timer.current);
 useEffect(() => {
  const close = () => { cancel(); setTime(""); };
  document.addEventListener("asterdesk:viewchange", close);
  document.addEventListener("visibilitychange", close);
  return () => {
   cancel();
   document.removeEventListener("asterdesk:viewchange", close);
   document.removeEventListener("visibilitychange", close);
  };
 }, []);
 function timestamp(target: EventTarget) {
  if (!(target instanceof Element) || target.closest("a,button,input,textarea,summary")) return;
  return target.closest<HTMLElement>("[data-exact-time]")?.dataset.exactTime;
 }
 const handlers: React.HTMLAttributes<HTMLDivElement> = {
  onPointerDown(event) {
   cancel();
   const value = timestamp(event.target);
   if (!value || !event.isPrimary || event.pointerType === "mouse") return;
   point.current = { x: event.clientX, y: event.clientY };
   timer.current = window.setTimeout(() => setTime(value), 500);
  },
  onPointerMove(event) {
   if (Math.hypot(event.clientX - point.current.x, event.clientY - point.current.y) > 10) cancel();
  },
  onPointerUp: cancel, onPointerCancel: cancel,
  onContextMenu(event) {
   const value = timestamp(event.target);
   if (!value || window.getSelection()?.toString()) return;
   event.preventDefault();
   cancel();
   setTime(value);
  },
 };
 return { handlers, menu: time && <dialog className="assistant-message-time" aria-label="消息时间"
   ref={node => { if (node && !node.open) node.showModal(); }} onClose={() => setTime("")}>
   <time>{time}</time><form method="dialog"><button>关闭</button></form>
 </dialog> };
}

function AssistantConversation({ props }: { props: Props }) {
 const slot = useSyncExternalStore(subscribeHistorySlot, getHistorySlot);
 const now = useTranscriptDay();
 const receipts = new Set<string>();
 const allRows = props.groups.flatMap((group, index) => assistantRows(group, props.turnState.active && index === props.groups.length - 1, receipts));
 const cards = useAssistantCards(props.assistantAccess, [...receipts], props.turnState.active);
 const checkIns = useReminderCheckIns(props.assistantAccess, allRows.some(row => row.role === "assistant" && props.displayText(row).trimStart().startsWith("提醒：")));
 const history: { link: AssistantWorkLink; receipt: RemoteAssistantChat["receipts"][number] }[] = [];
 const rows = allRows.filter(({ link }) => {
  if (!link) return true;
  const receipt = historicalReceipt(link, cards.data?.receipts.get(link.messageId));
  if (!receipt) return true;
  history.push({ link, receipt });
  return false;
 });
 for (const proposal of cards.data?.proposals ?? []) {
  const index = rows.findIndex(row => Date.parse(row.createdAt ?? "") > proposal.createdAt);
  rows.splice(index < 0 ? rows.length : index, 0, { id: "proposal-" + proposal.requestId, role: "proposal", proposal,
    createdAt: new Date(proposal.createdAt).toISOString() });
 }
 const breaks = assistantTimeBreaks(rows);
 const retrying = props.turnState.active && props.turnState.providerReconnect;
 const { handlers, menu } = useMessageTime();
 return <div className="personal-assistant-chat" {...handlers}>
  {menu}
  {props.hasMoreHistory && !props.loadingHistory && !props.historyLoadError ?
   <button className="history-retry" type="button" onClick={props.onHistory}>加载更早消息</button> : null}
  {rows.map((message, index) => {
   const at = breaks.get(message.id);
   const isLastRow = index === rows.length - 1;
   const text = message.role === "assistant" && !message.link && !message.proposal ? props.displayText(message) : "";
   const settledAssistant = Boolean(text) && !(props.turnState.active && isLastRow);
   return <Fragment key={message.id}>
    {at && <AssistantTimeMarker at={at} now={now} />}
    {message.link ? <WorkCard link={message.link} receipt={cards.data?.receipts.get(message.link.messageId)}
      pending={!cards.data && !!props.assistantAccess} access={props.assistantAccess} />
      : message.proposal ? cards.proposal(message.proposal)
      : <MessageView message={message} props={props} showMetadata={false} />}
    {settledAssistant && <AssistantMemorySavedTags tags={message.memoryTags} access={props.assistantAccess} />}
    {settledAssistant && <AssistantReminderBubbleActions messageId={message.id} content={text} access={props.assistantAccess} checkIns={checkIns.data} t={translate} />}
    {settledAssistant && isLastRow && <AssistantQuickReplyBar messageId={message.id} content={text} access={props.assistantAccess} />}
   </Fragment>;
  })}
  {slot && history.length > 0 && props.assistantAccess && createPortal(
    <WorkHistory records={history} access={{ ...props.assistantAccess, open: slot.open }} />, slot.element
  )}
  {checkIns.error && <button className="history-retry" type="button" onClick={checkIns.refresh}>{translate(checkIns.error)}</button>}
  {cards.error}
  {!history.length && !rows.length && !props.turnState.active && !props.hasMoreHistory ? <div className="empty">还没有消息</div> : null}
  {retrying ? <button type="button" className="history-retry" disabled={props.retryPending} onClick={props.onRetryNow}>连接中断 · 立即重试</button> : null}
 </div>;
}

export function renderTranscript(element: HTMLElement, props: Props) {
 let inputs = transcriptInputs.get(element);
 if (!inputs || inputs.sessionKey !== props.sessionKey) {
  inputs = { sessionKey: props.sessionKey, prepare: createTranscriptInputs() };
  transcriptInputs.set(element, inputs);
 }
 props = inputs.prepare(keepThinkingStep(element, props));
 updateTranscriptClock(Date.now());
 const body = props.personalAssistant ? <AssistantConversation key={props.assistantAccess?.selection} props={props} /> : !props.groups.length && !props.turnState.active ? <div className="empty">当前会话还没有可显示的历史消息。</div> : (props.groups.length ? props.groups : [{request:null,responses:[],metrics:{steps:0,durationMs:0}}]).map((group, i) => <Turn key={transcriptGroupKey(group)} group={group} latest={i === props.groups.length - 1 || !props.groups.length} props={props} />);
 // Reuse the exact React children for the zero-height loading indicator. The
 // assistant's in-flow history status still requires a full anchored render.
 const paint = (loading: boolean) => mount(element, <Fragment key={props.sessionKey}>
  {props.hasMoreHistory && !props.personalAssistant ? (
   <div className="history-header" role={loading ? "status" : undefined} aria-label={loading ? "正在加载更早历史" : undefined}>
    {loading ? <span className="history-spinner" aria-hidden="true" /> : null}
   </div>
  ) : null}
  {props.hasMoreHistory && props.personalAssistant && (loading || props.historyLoadError) ? (
   <div className="history-status">{props.historyLoadError ? <button type="button" className="history-retry" onClick={props.onHistory}>加载失败 · 重试</button> : <span role="status"><span className="history-spinner" aria-hidden="true" />正在加载历史…</span>}</div>
  ) : null}
  {body}
 </Fragment>);
 paint(props.loadingHistory);
 if (props.hasMoreHistory && !props.personalAssistant) return () => {
  if (transcriptInputs.get(element) === inputs) paint(true);
 };
}

const labels: Record<string, string> = {
 'reminder.skipOccurrence':'跳过本次','reminder.skippedOccurrence':'已跳过本次',
 'reminder.followStart':'开启跟进','reminder.followMute':'停止本次跟进','reminder.followSnooze':'跟进延后 10 分钟',
 'reminder.followConfirm':'仅本次提醒开启跟进？开启后第 30 和 110 分钟，助手会在助手对话中提醒你并按正常设置发送通知，最多额外 2 次。第 120 分钟截止，不跨天。延后会把下次跟进改到 10 分钟后。打卡即停止，撤销打卡也不会恢复。',
 'reminder.followLate':'今天剩余时间不足 2 小时，无法开启跟进。','reminder.followCutoff':'跟进即将截止，无法再延后。',
 'reminder.followInvalid':'请检查跟进时间，截止不得跨过桌面当地午夜。',
 'reminder.followActive':'个人助手对话 · 最多 {{rounds}} 次 · 下次跟进 {{next}}，{{cutoff}} 截止（{{zone}}）',
 'reminder.followNext':'下次跟进 {{time}}','reminder.followMuted':'已停止本次跟进','reminder.followFinished':'本次跟进已结束',
 'reminder.followConflict':'跟进状态已更新，请核对后再操作。','reminder.followFailed':'跟进操作未能确认，请检查最新状态。',
 'reminder.check':'已完成打卡','reminder.checked':'✓ 已打卡','reminder.checkCount':'✓ 已打卡 · 累计 {{count}} 次',
 'reminder.checkConflict':'打卡状态已更新，请核对后再操作。','reminder.checkFailed':'打卡操作未能确认，请检查最新状态。','reminder.checkUnavailable':'暂时无法读取打卡状态，点击重试。',
 'askTool.title':'需要回答几个问题','askTool.progress':'第 {{current}} / {{total}} 题','askTool.queued':'还有 {{count}} 项','askTool.decline':'全部拒绝','askTool.indicatorLabel':'问题进度','askTool.questionNumber':'问题 {{number}}',
 'askTool.status.answered':'问题 {{number}} 已回答','askTool.status.unanswered':'问题 {{number}} 未回答','askTool.status.skipped':'问题 {{number}} 已跳过','askTool.customOption':'输入其他答案','askTool.customPlaceholder':'输入你的回答','askTool.skip':'跳过','askTool.submit':'提交答案','askTool.next':'下一题',
 'askTool.browseChoices':'展开查看选项','askTool.closeChoices':'关闭选项对比','askTool.candidateCount':'共 {{count}} 个选项','askTool.chosenCount':'已选 {{count}} 项',
 'askTool.candidatePosition':'第 {{current}} / {{total}} 个选项','askTool.previousCandidate':'上一个选项','askTool.nextCandidate':'下一个选项','askTool.backQuestion':'上一题',
 'askTool.selectionHint':'选择仅表示偏好，不代表操作授权。','askTool.submitting':'正在提交…','askTool.imageLoading':'正在加载图片…',
 'askTool.loadImage':'加载图片','askTool.imageUnavailable':'图片暂不可用','askTool.viewSource':'查看来源',
 'permission.title':'需要权限','permission.queued':'还有 {{count}} 项','permission.risk.low':'低风险','permission.risk.medium':'中风险','permission.risk.high':'高风险','permission.fromSubagent':'来自 {{agent}}','permission.workspace':'项目：{{workspace}}','permission.temporarySession':'临时会话',
};
function translate(key: string, vars: Record<string, unknown> = {}) { return (labels[key] || key).replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? '')); }
type Request = { id: string; sessionId?: string; kind?: string; title?: string; summary?: string; question?: string; toolName?: string; agentName?: string; reason?: string; risk?: string; expiresAt?: string; allowedDecisions?: string[]; allowedPermissionModes?: string[]; questions?: AskToolQuestion[]; artifact?: { relativePath?: string }; argsPreview?: unknown };
type Item = { key: string; type: string; request: Request };
type InteractionProps = { item: Item | null; queued: number; busy: boolean; connected: boolean; workspace?: string; resolve(payload: unknown): Promise<boolean>; dismiss?(): void; onError(error: unknown): void };
function Interaction({ item, queued, busy, connected, workspace, resolve, dismiss, onError }: InteractionProps & { item: Item }) {
 const request = item.request;
 const [now, setNow] = useState(Date.now);
 const [mode, setMode] = useState(request.allowedPermissionModes?.includes('ask') ? 'ask' : request.allowedPermissionModes?.[0] || 'ask');
 useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
 // Older Hosts attached an approval timer even to questions that were still open.
 const expiry = item.type === 'approval' && request.expiresAt ? Date.parse(request.expiresAt) : NaN;
 const expired = Number.isFinite(expiry) && expiry <= now;
 const disabled = busy || expired || !connected;
 const context = () => ({ requestId: 'mobile-' + Date.now() });
 if (item.type !== 'approval') return <div>
  {disabled ? <p className="muted" role="status">{!connected ? '连接已断开，恢复连接后可继续回答。' : '正在提交…'}</p> : null}
  <QuestionCard request={{ requestId: request.id, questions: request.questions || [] }} queued={queued} t={translate} disabled={disabled}
   onSubmit={async answers => { if (!await resolve({ inputId:request.id, answers, context:context() })) throw new Error('回答未提交，请重试'); }} onError={onError} />
 </div>;
 const plan = request.kind === 'plan' || request.kind === 'goal';
 const allowed = request.allowedDecisions || [];
 const decisions = plan ? ['reject','approve'] : ['deny','allow-session','allow-once'].filter(d => allowed.includes(d) && !(request.toolName === 'exec' && d === 'allow-session'));
 const decisionLabels: Record<string,string> = {reject:'拒绝',approve:'批准执行',deny:'拒绝','allow-session':'允许本次对话','allow-once':'允许一次'};
 const risk = request.risk === 'low' || request.risk === 'medium' ? request.risk : 'high';
 return <PermissionCardView permission={request.toolName === 'exec' ? {...request, reason:'允许此脚本在结束前读取项目外路径。下一次脚本仍需审批，完全访问模式除外。'} : request} risk={risk} queued={queued} workspace={workspace} t={(key, vars) => key === 'permission.title' && plan ? request.kind === 'goal' ? '批准目标执行' : '批准执行计划' : translate(key, vars)}
  prompt={[request.title,request.summary || request.question,request.toolName ? `允许 ${request.toolName} 运行吗？` : '',request.artifact?.relativePath ? `文件：${request.artifact.relativePath}` : ''].filter(Boolean).join('\n')}
  details={<>{request.argsPreview !== undefined ? <pre>{typeof request.argsPreview === 'string' ? request.argsPreview : JSON.stringify(request.argsPreview,null,2)}</pre> : null}{plan ? <div className="approval-modes">{(request.allowedPermissionModes || ['ask']).map(value => <label key={value}><input type="radio" name={'mode-' + request.id} value={value} checked={value === mode} disabled={disabled} onChange={() => setMode(value)} />{{ask:'请求批准','accept-edits':'自动编辑',auto:'完全访问'}[value] || value}</label>)}</div> : null}</>}
  countdown={!connected ? '连接已断开' : expired ? '已过期' : Number.isFinite(expiry) ? `剩余 ${Math.ceil((expiry - now) / 1000)} 秒` : '等待处理'}
  actions={expired && dismiss ? <Button variant="secondary" className="chat-action" onClick={dismiss}>关闭</Button> : decisions.map(decision => <Button key={decision} variant="primary" className="chat-action chat-action-primary" disabled={disabled} onClick={() => void resolve({approvalId:request.id,decision,...(plan && decision === 'approve' ? {permissionMode:mode} : {}),context:context()})}>{decisionLabels[decision]}</Button>)} />;
}
export function renderInteractions(element: HTMLElement, props: InteractionProps) {
 mount(element, props.item ? <Interaction key={props.item.key} {...props} item={props.item} /> : null);
}
