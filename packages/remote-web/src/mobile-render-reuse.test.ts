import { afterEach, describe, expect, it, vi } from "vitest";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranscriptGroupSnapshots, sameTranscriptTurnProps, snapshotTranscriptValue, type TranscriptGroup } from "../browser/transcript-reuse.js";
import { clearTranscript, renderInteractions, renderTranscript, updateTranscriptClock } from "../browser/transcript.js";

// The DOM root is the only mocked boundary. Projection and components are real;
// server rendering verifies their output without a browser or a generated bundle.
const mounted = vi.hoisted(() => new Map<HTMLElement, ReactNode>());
vi.mock("react-dom/client", () => ({
 createRoot: (element: HTMLElement) => ({
  render: (node: ReactNode) => mounted.set(element, node),
  unmount: () => mounted.delete(element),
 }),
}));
afterEach(() => { for (const element of mounted.keys()) clearTranscript(element); });

type Props = Parameters<typeof renderTranscript>[1];
type TurnInputs = { group: TranscriptGroup; latest: boolean; props: Props };
function group(id: string): TranscriptGroup {
 return { turnId: id, request: { id: `request-${id}`, role: "user", text: `Request ${id}` },
  responses: [{ id: `answer-${id}`, role: "assistant", text: `Answer ${id}`, status: "complete" }],
  metrics: { steps: 1, durationMs: 2000 } };
}
function props(groups = [group("old"), group("live")]): Props {
 return { sessionKey: "session-a", renderRevision: 0, groups,
  turnState: { active: true, startedAt: 1, endedAt: 0, status: "正在工作" },
  expandTools: false, showThinking: false, hasMoreHistory: true, loadingHistory: false,
  displayText: message => message.text || "", modelLabel: model => model || "", timestamp: () => null,
  toolAction: name => name || "", toolLabel: action => action,
  onSource: vi.fn(), onSideAsk: vi.fn(), onHistory: vi.fn(),
  readMessageChunk: vi.fn(async () => ({ text: "first reader" })),
  loadAttachmentImage: vi.fn(async () => "first image"), onRetryNow: vi.fn(),
 };
}
function root(): HTMLElement { return {} as HTMLElement; }
function turns(element: HTMLElement): ReactElement<TurnInputs>[] {
 const node = mounted.get(element);
 if (!isValidElement<{ children: ReactNode }>(node)) throw new Error("Missing transcript root");
 return Children.toArray(node.props.children).filter((child): child is ReactElement<TurnInputs> =>
  isValidElement<TurnInputs>(child) && !!child.props.group);
}
function markup(element: HTMLElement) { return renderToStaticMarkup(mounted.get(element)); }

describe("mobile immutable turn snapshots", () => {
 it("reuses old turns through fresh group arrays, reordered/prepended pages and live edits", () => {
  const capture = createTranscriptGroupSnapshots(), old = group("old"), live = group("live");
  const first = capture([old, live], "a");
  live.responses[0].text += " streamed";
  const second = capture([group("earlier"), { ...old, responses: [...old.responses] }, { ...live }], "a");
  expect(second[1]).toBe(first[0]);
  expect(second[2]).not.toBe(first[1]);
  expect(second[2].responses[0].text).toContain("streamed");
  expect(first[1].responses[0].text).toBe("Answer live");
  expect(Object.isFrozen(first[0])).toBe(true);
  expect(Object.isFrozen(first[0].responses[0])).toBe(true);
  expect(Object.isFrozen(old.responses[0])).toBe(false);
 });

 it("captures in-place scalar, nested tool, attachment and source metadata changes", () => {
  const capture = createTranscriptGroupSnapshots(), input = group("old");
  const answer = input.responses[0];
  const payload = { content: [{ text: "before" }] };
  answer.toolResult = payload;
  answer.attachments = [{ name: "before.txt" }];
  answer.sessionMessage = { sourceSessionId: "source", sourceTitle: "Before" };
  const before = capture([input], "a")[0];
  answer.text = "Edited"; answer.modelId = "late-model"; answer.status = "error";
  answer.attachments[0].name = "after.txt";
  answer.sessionMessage.sourceTitle = "After";
  payload.content[0].text = "after";
  const after = capture([input], "a")[0];
  expect(after).not.toBe(before);
  expect(after.request).toBe(before.request);
  expect(after.responses[0]).toMatchObject({ text: "Edited", modelId: "late-model", status: "error",
   attachments: [{ name: "after.txt" }], sessionMessage: { sourceTitle: "After" }, toolResult: { content: [{ text: "after" }] } });
  expect(before.responses[0]).toMatchObject({ text: "Answer old", attachments: [{ name: "before.txt" }],
   sessionMessage: { sourceTitle: "Before" }, toolResult: { content: [{ text: "before" }] } });
 });

 it("invalidates late history headers and metrics without changing loaded messages or totals", () => {
  const capture = createTranscriptGroupSnapshots(), input = group("old");
  input.history = { turnId: "old", request: input.request!, partialBefore: true, partialAfter: true };
  const before = capture([input], "a")[0];
  input.history.steps = 750; input.history.durationMs = 9000; input.history.partialAfter = false;
  input.history.request!.text = "Late request"; input.metrics.steps = 4;
  const after = capture([input], "a")[0];
  expect(after).not.toBe(before);
  expect(after.responses).toBe(before.responses);
  expect(after.history).toMatchObject({ steps: 750, durationMs: 9000, partialBefore: true, partialAfter: false });
  expect(after.request?.text).toBe("Late request");
  expect(before.request?.text).toBe("Request old");
 });

 it("drops departed turns, never reuses across sessions and disables legacy reuse without a key", () => {
  const capture = createTranscriptGroupSnapshots(), input = group("old");
  const first = capture([input], "a")[0];
  expect(capture([input], "a")[0]).toBe(first);
  capture([], "a");
  expect(capture([input], "a")[0]).not.toBe(first);
  const second = capture([input], "b")[0];
  expect(second).not.toBe(first);
  expect(capture([input], "a")[0]).not.toBe(second);
  expect(capture([input])[0]).not.toBe(capture([input])[0]);
 });

 it("captures deleted/undefined fields and safe JSON keys without mutating the input", () => {
  const source = JSON.parse('{"id":"x","status":"complete","toolResult":{"__proto__":{"text":"safe"}}}') as Record<string, unknown>;
  const first = snapshotTranscriptValue(source);
  delete source.status; source.modelId = undefined;
  const second = snapshotTranscriptValue(source, first);
  expect(second).not.toBe(first);
  expect(Object.hasOwn(second, "status")).toBe(false);
  expect(Object.hasOwn(second, "modelId")).toBe(true);
  expect(Object.getPrototypeOf(second.toolResult)).toBe(Object.prototype);
  expect(Object.hasOwn(second.toolResult as object, "__proto__")).toBe(true);
  expect(snapshotTranscriptValue(source, second)).toBe(second);
 });
});

describe("public mobile transcript rendering", () => {
 it("preserves turn identity when paging hydrates its missing request", () => {
  const element = root(), input = props([group("partial")]);
  input.groups[0].request = null;
  renderTranscript(element, input);
  const before = turns(element)[0];
  input.groups[0].request = { id: "late-request", role: "user", text: "Earlier request" };
  renderTranscript(element, input);
  const after = turns(element)[0];
  expect(after.key).toBe(before.key);
  expect(after.props.group.responses).toBe(before.props.group.responses);
  expect(markup(element)).toContain("Earlier request");
 });
 it("wires memoized old-turn reuse while streaming mutable live messages and refreshing callbacks", async () => {
  const element = root(), input = props();
  input.groups[0].responses[0].sessionMessage = { sourceSessionId: "origin", sourceTitle: "Origin" };
  input.groups[0].responses[0].displayTruncated = true;
  renderTranscript(element, input);
  const first = turns(element), initialHtml = markup(element);
  const onSource = vi.fn(), onHistory = vi.fn(), onSideAsk = vi.fn();
  const readMessageChunk = vi.fn(async () => ({ text: "latest reader" }));
  const loadAttachmentImage = vi.fn(async () => "latest image"), onRetryNow = vi.fn();
  input.groups[1].responses[0].text += " streamed";
  input.groups[1].responses[0].status = "streaming";
  input.turnState.providerWaiting = { since: 100 };
  renderTranscript(element, { ...input, groups: input.groups.map(item => ({ ...item, responses: [...item.responses] })),
   onSource, onHistory, onSideAsk, readMessageChunk, loadAttachmentImage, onRetryNow });
  const second = turns(element);
  expect(first[0].type).toHaveProperty("compare", sameTranscriptTurnProps);
  expect(second[0].props.group).toBe(first[0].props.group);
  expect(sameTranscriptTurnProps(first[0].props, second[0].props)).toBe(true);
  expect(sameTranscriptTurnProps(first[1].props, second[1].props)).toBe(false);
  expect(first[0].props.props.onSource).toBe(second[0].props.props.onSource);
  first[0].props.props.onSource("origin");
  first[0].props.props.onHistory();
  first[0].props.props.onSideAsk("answer-old");
  expect(await first[0].props.props.readMessageChunk?.("answer-old", 0)).toEqual({ text: "latest reader" });
  first[0].props.props.onRetryNow?.();
  expect(onRetryNow).toHaveBeenCalledOnce();
  expect(await first[0].props.props.loadAttachmentImage?.("answer-old", 0)).toBe("latest image");
  expect(onSource).toHaveBeenCalledWith("origin");
  expect(onHistory).toHaveBeenCalledOnce();
  expect(onSideAsk).toHaveBeenCalledWith("answer-old");
  expect(input.onSource).not.toHaveBeenCalled();
  const html = markup(element);
  expect(html.replace(/<[^>]*>/g, "")).toContain("Answer live streamed");
  expect(initialHtml).not.toContain("streamed");
  expect(html.indexOf('data-message-id="answer-old"')).toBeLessThan(html.indexOf('data-message-id="request-live"'));
 });

 it('keeps 100 unchanged turns memoized during paging and refreshes the partial disclosure guard', () => {
  const element = root(), input = props(Array.from({ length: 101 }, (_, i) => group(String(i))));
  input.groups[0].history = { turnId: '0', partialBefore: true, partialAfter: false };
  input.onTurnHistory = vi.fn();
  renderTranscript(element, input);
  let prior = turns(element);
  for (const state of [{ loadingHistory: true }, { loadingHistory: false, historyLoadError: true }, { hasMoreHistory: false }]) {
   renderTranscript(element, { ...input, ...state });
   const next = turns(element);
   expect(next.flatMap((turn, i) => sameTranscriptTurnProps(prior[i].props, turn.props) ? [] : [i])).toEqual([0]);
   prior = next;
  }
 });

 it.each<Partial<Props>>([
  { expandTools: true }, { showThinking: true },
  { compactMessages: true }, { retryPending: true }, { renderRevision: 1 },
  { displayText: message => `Updated ${message.text}` }, { modelLabel: () => "Updated model" },
  { timestamp: () => ({ dateTime: "2026-12-23", short: "Updated time", full: "Updated timestamp" }) },
  { readMessageChunk: undefined }, { loadAttachmentImage: undefined }, { onRetryNow: undefined },
 ])("invalidates settled turns when a render input changes: %o", change => {
  const element = root(), input = props();
  renderTranscript(element, input);
  const before = turns(element)[0];
  renderTranscript(element, { ...input, ...change });
  const after = turns(element)[0];
  expect(after.props.group).toBe(before.props.group);
  expect(sameTranscriptTurnProps(before.props, after.props)).toBe(false);
 });

 it("refreshes metadata, partial-history headers, settings, model labels and formatter identities", () => {
  const element = root(), input = props([group("old")]);
  input.turnState.active = false; input.turnState.status = "已完成";
  input.groups[0].history = { turnId: "old", partialBefore: true, partialAfter: false, steps: 750 };
  let label = "Before";
  input.modelLabel = () => label;
  renderTranscript(element, input);
  const before = turns(element)[0];
  const initial = markup(element);
  expect(initial).toContain("750 个步骤");
  expect(initial).not.toContain("加载更早步骤");
  expect(initial).not.toContain("history-spinner");
  label = "After";
  renderTranscript(element, { ...input, renderRevision: 1, showThinking: true, expandTools: true, loadingHistory: true });
  const settings = turns(element)[0];
  expect(sameTranscriptTurnProps(before.props, settings.props)).toBe(false);
  const loading = markup(element);
  expect(loading).toContain("After");
  expect(loading).toContain('role="status"');
  expect(loading).toContain('class="history-spinner"');
  expect(loading).not.toContain("加载更早步骤");
  expect(loading).not.toContain("正在加载历史…");
  input.groups[0].responses[0].modelId = "late-model";
  input.groups[0].history!.steps = 751;
  renderTranscript(element, { ...input, modelLabel: model => `Label ${model}` });
  const html = markup(element);
  expect(html).toContain("Label late-model");
  expect(html).toContain("751 个步骤");
  expect(html).not.toContain("加载更早步骤");
  expect(html).toContain('class="history-header"');
  expect(html).not.toContain("history-spinner");
  expect(html).toContain('data-message-id="answer-old"');
 });

 it.each([true,false])("keeps the settled turn clock separate from standalone compaction (active=%s)", active => {
  const element=root(),input=props([group('old')]);
  input.groups[0].metrics.durationMs=13000;
  input.turnState={active,startedAt:1000,endedAt:active?0:26000,status:'正在压缩上下文…',activity:'compaction',standaloneCompaction:true};
  renderTranscript(element,input);
  const html=markup(element);
  expect(html).toContain('用时13秒');
  expect(html).not.toContain('用时25秒');
 });
 it("formats long turn durations with hours and days like the desktop transcript", () => {
  const element=root(),input=props([group('old')]);
  input.turnState={active:true,startedAt:1000,endedAt:0,status:'正在工作'};
  const realNow=Date.now;
  try {
   Date.now=()=>1000+3673000;
   renderTranscript(element,input);
   expect(markup(element)).toContain('用时1小时1分13秒');
   Date.now=()=>1000+90061000;
   renderTranscript(element,input);
   expect(markup(element)).toContain('用时1天1小时1分1秒');
  } finally {Date.now=realNow;updateTranscriptClock(Date.now());}
 });

 it.each([
  {connected:false,busy:false,expiresAt:'2099-01-01T00:00:00Z',reason:'连接已断开'},
  {connected:true,busy:true,expiresAt:'2099-01-01T00:00:00Z',reason:'正在提交'},
 ])('explains disabled question cards: $reason', ({reason,expiresAt,...state}) => {
  const element=root();
  renderInteractions(element,{...state,queued:0,item:{key:'input:q',type:'input',request:{id:'q',expiresAt,questions:[{question:'Continue?',options:['Continue']}] }},resolve:async()=>false,onError:vi.fn()});
  expect(markup(element)).toContain(reason);
  expect(markup(element)).toContain('disabled=""');
 });

 it("allows a pending question with a legacy deadline but closes expired approvals", () => {
  const element=root(), expiresAt='2000-01-01T00:00:00Z';
  const state={connected:true,busy:false,queued:0,resolve:async()=>false,dismiss:vi.fn(),onError:vi.fn()};
  renderInteractions(element,{...state,item:{key:'input:q',type:'input',request:{id:'q',expiresAt,questions:[{question:'Continue?',options:['Continue']}]}}});
  expect(markup(element)).toContain('Continue?');
  expect(markup(element)).not.toContain('请求已过期');
  renderInteractions(element,{...state,item:{key:'approval:a',type:'approval',request:{id:'a',expiresAt,toolName:'Bash',allowedDecisions:['allow-once']}}});
  expect(markup(element)).toContain('已过期');
  expect(markup(element)).not.toContain('允许一次');
 });

 it("keeps settled process bodies lazy and preserves finals and chronological compaction markers", () => {
  const element = root(), input = props([group("old")]);
  input.turnState = { active: false, startedAt: 0, endedAt: 0, status: "已完成" };
  input.groups[0].responses.unshift({ id: "step", role: "assistant", text: "Earlier step" });
  renderTranscript(element, input);
  expect(markup(element)).not.toContain("Earlier step");
  expect(markup(element)).toContain("Answer old");
  input.groups[0].responses.push({ id: "checkpoint", role: "compaction", text: "Checkpoint" });
  renderTranscript(element, input);
  const html = markup(element);
  expect(html).toContain("Earlier step");
  expect(html.indexOf('data-message-id="answer-old"')).toBeLessThan(html.indexOf('data-compaction-id="checkpoint"'));
 });

 it("resets snapshot and root identity for session changes, per-root isolation and disposal", () => {
  const element = root(), other = root(), input = props();
  renderTranscript(element, input);
  const first = turns(element)[0];
  const firstRoot = mounted.get(element);
  renderTranscript(other, input);
  expect(turns(other)[0].props.group).not.toBe(first.props.group);
  renderTranscript(element, { ...input, sessionKey: "session-b" });
  expect(turns(element)[0].props.group).not.toBe(first.props.group);
  expect(mounted.get(element)).not.toHaveProperty("key", (firstRoot as ReactElement).key);
  clearTranscript(element);
  renderTranscript(element, input);
  expect(turns(element)[0].props.group).not.toBe(first.props.group);
 });
});
