import { describe, expect, it, vi } from "vitest";
import { groupHistoryTurns } from "../browser/history";
import { mobileClientHtml } from "./mobile-client";
import { connectionHarness } from "./test-support/mobile-connection-harness";

// Execute the actual shipped browser functions, with only DOM/transport boundaries replaced.
const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string, source = script): string {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`Missing browser function boundary: ${start}`);
  return source.slice(a, b);
}
const presentation = (source = script) => section("// These shared presentation", "const PINNED_SESSIONS_KEY=", source);
const normalizers = section("function messageText(", "function formatElapsed(");
const origin = { kind: "completion", sourceSessionId: "worker", sourceTitle: "独立评审", messageId: "callback", replyToMessageId: "task" };
const report = { sessionId: "worker", messageId: "task", status: "completed", result: "评审通过", error: null };

class Element {
  open = false;
  showModal() { this.open = true; }
  close() { this.open = false; }
  children: Element[] = []; dataset: Record<string, string> = {}; attributes: Record<string, string> = {};
  className = ""; textContent = ""; value = ""; checked = false; hidden = false; disabled = false; type = ""; name = "";
  onclick?: () => unknown; oninput?: () => unknown; onchange?: () => unknown;
  listeners: Record<string, (event: any) => void> = {};
  classList = { add() {}, toggle() {} };
  constructor(public tag = "div") {}
  append(...children: Element[]) { this.children.push(...children); }
  appendChild(child: Element) { this.append(child); return child; }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  addEventListener(key: string, fn: (event: any) => void) { this.listeners[key] = fn; }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap(child => {
      const matches = selector === "input:checked" ? child.tag === "input" && child.checked : selector.startsWith(".") ? child.className.split(" ").includes(selector.slice(1)) : child.tag === selector;
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
}
const documentStub = { createElement: (tag: string) => new Element(tag), createTextNode: (value: string) => Object.assign(new Element("text"), { textContent: value }), querySelectorAll: () => [] };

describe("shared mobile collaboration presentation", () => {
  for (const mode of ["lan", "relay"] as const) {
    it(`${mode}: embeds executable shared rules, never guesses identity from JSON`, () => {
      const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
      const api = new Function(`${presentation(source)}; return {displayMessageText,isUserQueuedPrompt,questionAnswerValues}`)();
      const text = JSON.stringify(report);
      expect(api.displayMessageText({ text, sessionMessage: origin })).toBe("评审通过");
      expect(api.displayMessageText({ text })).toBe(text);
      expect(api.displayMessageText({ text, sessionMessage: { ...origin, sourceSessionId: "other" } })).toBe(text);
      expect(api.displayMessageText({ text, sessionMessage: { ...origin, replyToMessageId: "other" } })).toBe(text);
      for (const status of ["failed", "cancelled", "interrupted"]) {
        const result = api.displayMessageText({ text: JSON.stringify({ ...report, status, result: "部分结果", error: "连接失败" }), sessionMessage: origin });
        expect(result).toContain("连接失败"); expect(result).toContain("部分结果");
      }
      expect(api.isUserQueuedPrompt({ sessionMessageId: "callback" })).toBe(false);
      expect(api.isUserQueuedPrompt({})).toBe(true);
      expect(api.questionAnswerValues(["继续"], "  先做备份  ", true)).toEqual(["继续", "先做备份"]);
      expect(api.questionAnswerValues([], "  ", true)).toEqual([]);
    });
  }

  it("history and live events retain the same provenance and replay without duplicate messages", () => {
    const api = new Function(`${presentation()}; const text=v=>String(v??''),turnState={},transcript=new Map(),hasMoreHistory=false,queuedTurns=[],activeTurnId=null,beginSubmittedReading=()=>{throw Error('A session callback must not move the reading position')}; ${normalizers}; ${section("function applyMessageEvent(", "function handleSessionEvent(")}; return {normalizeItem,applyMessageEvent,upsertMessage,transcript,displayMessageText}`)();
    const message = { id: "callback", role: "user", content: JSON.stringify(report), sessionMessage: origin };
    const history = api.normalizeItem({ id: message.id, itemType: "user_message", content: message });
    api.upsertMessage(history);
    api.applyMessageEvent({ type: "message_start", message }, "complete");
    api.applyMessageEvent({ type: "message_end", message }, "complete");
    expect(api.transcript.size).toBe(1);
    expect(api.transcript.get(message.id).sessionMessage).toEqual(origin);
    expect(api.displayMessageText(api.transcript.get(message.id))).toBe("评审通过");
    expect(message.content).toBe(JSON.stringify(report));
  });

  it("only human queued turns receive reorder/cancel controls", () => {
    const root = new Element();
    let items: { id: string; summary: string; images?: unknown; bindDrag(): void; onEdit(): void; onRemove(): void; onSendNow(): void }[] = [];
    const sidebar = { renderQueuedPrompts: (_root: unknown, props: { items: typeof items }) => { items = props.items; } };
    const render = new Function("AsterDeskSidebar", "$", `${presentation()}; let queuedTurns=[]; const queueSummary=()=>"消息",queuedTurnImages=()=>[],queuedTurnCopy=()=>"消息",bindQueueDrag=()=>{},openQueueEditor=()=>{},cancelQueuedTurn=()=>{},sendQueuedTurnNow=()=>{},syncComposerInset=()=>{},queueBusy=false; ${section("function renderQueue(){", "function interactionKey(")}; return turns=>{queuedTurns=turns;renderQueue()}`)(sidebar, () => root);
    render([{ id: "c", sessionMessageId: "callback", queuePosition: 1 }]);
    expect(root.hidden).toBe(true);
    expect(items).toHaveLength(0);
    render([{ id: "c", sessionMessageId: "callback" }, { id: "u", queuePosition: 2 }]);
    expect(root.hidden).toBe(false);
    expect(items).toEqual([{ id: "u", summary: "消息", title: "消息", bindDrag: expect.any(Function), onEdit: expect.any(Function), onRemove: expect.any(Function), onSendNow: expect.any(Function) }]);
    expect(typeof items[0].onSendNow).toBe("function");
  });

  it("shared transcript adapter navigates provenance without exposing an unavailable source", async () => {
    let props: any;const notices: string[]=[];
    const navigation = { socket: {}, sessions: [] as {id: string}[], open: vi.fn() };
    const render = new Function("AsterDeskSidebar", "showToast", "navigation", `const currentSession='s',currentSessionMeta={},transcript=new Map(),turnState={},mobilePreferences={},hasMoreHistory=false,loadingHistory=false,sessions=navigation.sessions,models=[],chat={},refresh=async()=>{await Promise.resolve();ws=navigation.socket},selectSession=navigation.open;
      let ws=navigation.socket;
      let submittedReading=null,transcriptScrollSignature='';const transcriptContentSignature=()=>'',resetSubmittedReading=()=>{};
      const historyPaging={error:false},readMobileMessageChunk=()=>{};
      let providerRetryRequest=null;const sessionSelection=1,requestProviderRetry=()=>{},syncHeaderState=()=>{};
      const $=()=>chat,viewportNearBottom=()=>true,storableMessage=()=>true,visibleMessage=()=>true,groupTranscriptTurns=()=>[],turnProcessMetrics=()=>({}),displayMessageText=()=>'',renderMarkdown=()=>{},messageModelLabel=()=>'',formatMessageTimestamp=()=>null,toolActionLabel=()=>'',loadOlderHistory=()=>{},openSideAskForMessage=()=>{},renderContext=()=>{},scrollIfPinned=()=>{};
      ${section("function positionCompactionMessages(", "function recordCompaction(")}
      ${section("function renderTranscript(", "function formatTokens(")};return renderTranscript`)({renderTranscript: (_: unknown,p: any)=>{props=p}},(value: string)=>notices.push(value),navigation);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026,11,23,23,59,59));
      render();await props.onSource('deleted');expect(notices).toEqual(['来源会话已删除或当前无权访问']);
      await props.onSource('s');
      const pending=props.onSource('late');
      navigation.socket={};navigation.sessions.push({id:'late'});
      await pending;
      expect(navigation.open).not.toHaveBeenCalled();
      expect(notices).toHaveLength(1);
      expect(props.sessionKey).toBe('s');
      expect(JSON.parse(props.renderRevision)).toEqual([new Date(2026,11,23).toDateString(),[]]);
      const beforeMidnight=props.renderRevision;
      vi.setSystemTime(new Date(2026,11,24,0,0,1));render();
      expect(props.renderRevision).not.toBe(beforeMidnight);
      expect(JSON.parse(props.renderRevision)).toEqual([new Date(2026,11,24).toDateString(),[]]);
    } finally { vi.useRealTimers(); }
  });

  it("input adapter keeps the durable request and queued count for the shared question card", () => {
    let props: any;const request={id:'q',questions:[{question:'如何继续',options:['继续'],multiSelect:true}]};
    const render=new Function("AsterDeskSidebar","item", `const root={},$=()=>root,currentSession='s',pendingInteractions=[item],resolvingInteractions=new Set(),ws={readyState:1},WebSocket={OPEN:1},currentSessionMeta={},resolveInteraction=()=>{},showToast=()=>{},syncComposerInset=()=>{};${section("function renderInteractions(){", "function tickInteractions(")};return renderInteractions`)({renderInteractions:(_:unknown,p:any)=>{props=p}},{key:'input:q',type:'input',request});
    render();expect(props.item.request).toBe(request);expect(props.connected).toBe(true);expect(props.queued).toBe(0);
  });
});

describe("remote confirmation transport", () => {
  function harness(fail = false) {
    const sent: any[] = [], calls: any[] = [], socket = { readyState: 1 };
    const api = new Function("sendSocket", "call", "ws", `const WebSocket={OPEN:1},resolvingInteractions=new Set();let pendingInteractions=[];const renderInteractions=()=>{},showToast=()=>{};${section("async function resolveInteraction(", "function renderInteractions(")};return {resolveInteraction,set:item=>pendingInteractions=[item],pending:()=>pendingInteractions}`)(async (_: unknown, body: string) => { if (fail) throw Error("offline"); sent.push(JSON.parse(body)); }, async (...args: any[]) => calls.push(args), socket);
    return { ...api, sent, calls };
  }
  it("server requests use the encryption-aware send wrapper; failures retain the card", async () => {
    const item = { key: "approval:p", type: "approval", responseId: 42 }, payload = { approvalId: "p", decision: "allow-once" };
    const ok = harness(); ok.set(item); await ok.resolveInteraction(item, payload);
    expect(ok.sent).toEqual([{ jsonrpc: "2.0", id: 42, result: payload }]); expect(ok.pending()).toHaveLength(0);
    const failed = harness(true); failed.set(item); await failed.resolveInteraction(item, payload);
    expect(failed.pending()).toHaveLength(1);
    await failed.resolveInteraction(item, payload); expect(failed.pending()).toHaveLength(1);
  });
  it("restored approvals and inputs use durable ids through their response RPCs", async () => {
    const api = harness();
    for (const type of ["approval", "input"]) {
      const item = { key: type + ":p", type, responseId: null }; api.set(item);
      await api.resolveInteraction(item, { id: "p" });
      expect(api.calls.at(-1)).toEqual([type + "/respond", { id: "p" }]);
    }
  });
});

function selectionHarness(transport: (method: string, params: any) => Promise<any>, mode: "lan" | "relay" = "lan") {
  const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode }).match(/<script>([\s\S]*)<\/script>/)![1];
  const nodes = new Map<string, Element>();
  const query = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  query("#sideAskOverlay").hidden = true;
  return new Function("document", "$", "transport", `${presentation(source)};${normalizers};
    const clearPrediction=()=>{},requestPrediction=()=>{};
    const text=v=>String(v??'');let currentView='list',ws={},currentSession=null,currentSessionMeta=null,currentSubscription=null,pendingAttachments=[],queuedTurns=[],hasMoreHistory=false,oldestItemId=null,loadingHistory=false,activeTurnId=null,timerHandle=null,turnState={},transcript=new Map(),pendingInteractions=[];
    let historyCursor=null,historyTurns=new Map(),historyPaging={error:false,nextAutoAt:0,touchY:null};
    let transcriptScrollSignature=null;const scrollRoot=()=>({scrollBy:()=>{},scrollHeight:100}),requestAnimationFrame=callback=>callback();
    const resetSubmittedReading=()=>{},applyRemoteContextUsage=value=>{remoteContextUsage=value},renderContext=()=>{};let remoteContextUsage=null;
    ${section('function recordCompaction(', 'function startCompaction(', source)}
    const AsterDeskSidebar={clearTranscript:()=>{}},openProjects=new Set(),openToolGroups=new Set(),toasts=[],noop=()=>{},showToast=message=>toasts.push(message),hideSelectionToolbar=noop,closeSideAskPanel=noop,renderPendingAttachments=noop,renderProjects=noop,renderQueue=noop,renderTranscript=noop,renderComposerControls=noop,renderInteractions=noop,syncComposerInset=noop,setDrawer=open=>{currentView=open?'list':'chat'},scrollToLatest=noop,projectKeyFor=s=>s.id;
    const localStorage=new Map(),draftVersions=new Map(),DRAFT_KEY_PREFIX="test-";
    localStorage.getItem=key=>localStorage.get(key);
    localStorage.setItem=(key,value)=>localStorage.set(key,value);
    localStorage.removeItem=key=>localStorage.delete(key);
    const renderSubmitControl=noop;
    $("#prompt").style={};
    ${section("function draftKey(", "function syncComposerInset(", source)}
    const startTimer=(startedAt,status,activity)=>{turnState={active:true,startedAt,status,activity,standaloneCompaction:activity==='compaction'&&!activeTurnId}},enqueueInteraction=(type,request)=>pendingInteractions.push({type,request});
    const rpc=(_,method,params)=>transport(method,params);
    const call=(method,params)=>rpc(ws,method,params);
    let connectionReady=true;const connectionControl={};
    ${section("const syncSessionContext=", "injectMobileChrome();", source)}
    const clearInterval=noop,handleSessionEvent=noop,window={confirm:()=>true},pinnedSessions=new Set(),persistPinnedSessions=noop,refresh=noop;
    ${section("const recentHistory=", "function handleSessionEvent(", source)}
    ${section("async function deleteSession(", "let sidebarSnapshot=", source)}
    ${section("function envelopeTime(", "function updateElapsed(", source)}
    ${section("function positionCompactionMessages(", "function startCompaction(", source)}
    ${section("const submittedPrompts=", "function updateQueuedTurn(", source)}
    ${section("function applySelectedSnapshot(", "async function reconcileSelectedSession(", source)}
    ${section("function applyHistoryTurns(", "const submittedPrompts=", source)}
    ${section("async function selectSession(", "function projectLabelFor(", source)}
    return {selectSession,deleteSession,deleteProject,notify:params=>receiveEventNotification(ws,{method:'session/event',params}),loadOlderHistory,node:$,navigate:v=>{currentView=v;syncSessionContext()},disconnect:()=>{sessionSelection++;connectionReady=false;connectionControl.onConnectionChange()},live:m=>upsertMessage(normalizeMessage(m)),reconnect:()=>{ws={};connectionReady=true;connectionControl.onConnectionChange()},state:()=>({view:currentView,remoteContextUsage,currentSession,currentSubscription,currentSessionMeta,transcript,queuedTurns,pendingInteractions,turnState,historyTurns,loadingHistory,hasMoreHistory,historyLoadError:historyPaging.error,toasts})};`)({...documentStub,documentElement:{scrollHeight:100}}, query, transport);
}

function deferred<T = any>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("mobile session context drawer", () => {
  function drawer(context: (id: string) => Promise<unknown>, mode: "lan" | "relay" = "lan") {
    const requests: string[] = [];
    const api = selectionHarness(async (method, params) => {
      if (method === "session/context") {
        requests.push(params.sessionId);
        return context(params.sessionId);
      }
      return method === "session/attach" ? { snapshot: {} } : { subscriptionId: "sub" };
    }, mode);
    const body: Element = api.node("#sessionContextBody");
    const text = (node: Element): string => node.textContent + node.children.map(text).join(" ");
    return { ...api, requests, body, text: () => text(body), trigger: api.node("#openSessionContext"),
      dialog: api.node("#sessionContext"), refresh: api.node("#refreshSessionContext"),
      retry: api.node("#retrySessionContext"), notice: api.node("#sessionContextNotice") };
  }
  const result = (sessionId: string) => ({ sessionId, branch: "branch-" + sessionId, detached: false, files: null, todos: null });

  it.each(["lan", "relay"] as const)("%s: opens on demand, shows bounded read-only lists and refreshes", async mode => {
    const payload = '<img src=x onerror="alert(1)">';
    const next = deferred();
    const ui = drawer(() => next.promise, mode);
    ui.trigger.onclick();
    await ui.selectSession({ id: "a" });
    expect(ui.requests).toEqual([]);
    expect(ui.trigger.hidden).toBe(false);
    const opened = ui.trigger.onclick();
    expect(ui.dialog.open).toBe(true);
    expect(ui.trigger.attributes["aria-expanded"]).toBe("true");
    expect(ui.notice.textContent).toContain("正在加载");
    expect(ui.refresh.disabled).toBe(true);
    next.resolve({ ...result("a"), branch: payload,
      files: { total: 3, partial: true, items: [{ path: "src/" + payload, status: "modified", additions: 2, deletions: 1 }] },
      todos: { done: 1, total: 6, items: ["pending", "in_progress", "blocked", "completed", "cancelled"].map(status => ({ text: status + payload, status })) },
    });
    await opened;
    for (const value of ["修改", "+2", "−1", "仅显示近期记录", "仅显示 1 / 3 项", "仅显示 5 / 6 项", "1 / 6 已完成", "待办", "进行中", "受阻", "已完成", "已取消"]) {
      expect(ui.text()).toContain(value);
    }
    expect(ui.body.querySelectorAll("bdi").map((node: Element) => node.textContent)).toEqual([
      payload, "src/" + payload, ...["pending", "in_progress", "blocked", "completed", "cancelled"].map(status => status + payload),
    ]);
    expect(ui.refresh.disabled).toBe(false);
    await ui.refresh.onclick();
    expect(ui.requests).toEqual(["a", "a"]);
    ui.dialog.onclick({ target: ui.body });
    expect(ui.dialog.open).toBe(true);
    ui.dialog.onclick({ target: ui.dialog });
    expect(ui.dialog.open).toBe(false);
    expect(ui.text()).toBe("");
    expect(ui.trigger.attributes["aria-expanded"]).toBe("false");
  });

  it("keeps cancelled steps visible and distinguishes a partial empty window", async () => {
    const ui = drawer(async id => ({ ...result(id), files: { total: 0, partial: true, items: [] },
      todos: { done: 0, total: 0, items: [{ text: "Cancelled step", status: "cancelled" }] } }));
    await ui.selectSession({ id: "a" });
    await ui.trigger.onclick();
    expect(ui.text()).toContain("Cancelled step");
    expect(ui.text()).not.toContain("暂无待办事项");
    expect(ui.text()).toContain("近期记录中没有文件变更");
  });

  it("discards late replies after switching, closing, navigating and reconnecting", async () => {
    const slow = [deferred(), deferred(), deferred()];
    const replies = [...slow];
    const ui = drawer(async id => replies.shift()?.promise ?? result(id));
    await ui.selectSession({ id: "a" });
    const first = ui.trigger.onclick();
    await ui.selectSession({ id: "b" });
    expect(ui.dialog.open).toBe(false);
    const second = ui.trigger.onclick();
    ui.node("#closeSessionContext").onclick();
    const third = ui.trigger.onclick();
    ui.disconnect();
    expect(ui.dialog.open).toBe(false);
    await ui.trigger.onclick();
    expect(ui.notice.textContent).toContain("未连接");
    ui.reconnect();
    expect(ui.dialog.open).toBe(false);
    await ui.trigger.onclick();
    expect(ui.requests).toEqual(["a", "b", "b", "b"]);
    slow.forEach((pending, index) => pending.resolve({ ...result(index ? "b" : "a"), branch: "stale" }));
    await Promise.all([first, second, third]);
    expect(ui.text()).toContain("branch-b");
    expect(ui.text()).not.toContain("stale");
    ui.disconnect();
    expect(ui.text()).toBe("");
    ui.reconnect();
    await ui.trigger.onclick();
    ui.navigate("list");
    expect(ui.dialog.open).toBe(false);
    expect(ui.text()).toBe("");
  });

  it("offers retry for failures or wrong sessions and distinguishes unavailable, detached and empty data", async () => {
    const context = vi.fn().mockRejectedValueOnce(new Error("private error"))
      .mockResolvedValueOnce(result("other"))
      .mockResolvedValueOnce({ ...result("a"), branch: null })
      .mockResolvedValueOnce({ ...result("a"), branch: null, detached: true,
        files: { total: 0, items: [] }, todos: { total: 0, done: 0, items: [] } });
    const ui = drawer(context);
    await ui.selectSession({ id: "a" });
    await ui.trigger.onclick();
    expect(ui.retry.hidden).toBe(false);
    expect(ui.notice.textContent).toBe("会话概览暂不可用");
    await ui.retry.onclick();
    expect(ui.text()).toBe("");
    expect(ui.retry.hidden).toBe(false);
    await ui.retry.onclick();
    expect(ui.retry.hidden).toBe(true);
    expect(ui.text().match(/暂不可用/g)).toHaveLength(3);
    await ui.refresh.onclick();
    expect(ui.text()).toContain("分离 HEAD");
    expect(ui.text()).toContain("暂无文件变更");
    expect(ui.text()).toContain("暂无待办事项");
    ui.dialog.oncancel({ preventDefault: vi.fn() });
    expect(ui.dialog.open).toBe(false);
    expect(ui.text()).toBe("");
  });
});

describe("mobile session entry", () => {
  for (const mode of ["lan", "relay"] as const) {
    it(`${mode}: restores the foreground compaction clock without restarting the turn clock`, async () => {
      const api = selectionHarness(async method => method === "session/attach" ? {
        session: { id: "s", status: "running" },
        snapshot: { activeTurn: { id: "turn", status: "running", startedAt: "1970-01-01T00:00:01.000Z" }, activeItems: [{ id: "compact", itemType: "compaction", status: "streaming", turnId: "turn", createdAt: "1970-01-01T00:00:17.000Z", content: { reason: "manual", background: false, progress: { id: "a", throughMessageId: "x" } } }] },
      } : { subscriptionId: "sub" }, mode);
      await api.selectSession({ id: "s" });
      expect(api.state().turnState).toMatchObject({ startedAt: 1000, activity: "compaction", compactionStartedAt: 17000, standaloneCompaction: false });
    });
    it(`${mode}: restores standalone compaction without charging the last settled turn`, async () => {
      const api = selectionHarness(async method => method === "session/attach" ? {
        session: { id: "s", status: "idle" },
        snapshot: { activeItems: [{ id: "compact", itemType: "compaction", status: "streaming", turnId: "", createdAt: "1970-01-01T00:00:17.000Z", content: { reason: "manual", background: false, progress: { id: "a", throughMessageId: "x" } } }] },
      } : { subscriptionId: "sub" }, mode);
      await api.selectSession({ id: "s" });
      expect(api.state().turnState).toMatchObject({ startedAt: 17000, compactionStartedAt: 17000, standaloneCompaction: true });
    });
    it(`${mode}: switching during attach preserves the draft of each session`, async () => {
      const slow = deferred();
      const api = selectionHarness(async (method, params) => {
        if (method === "session/attach" && params.sessionId === "b") return slow.promise;
        return method === "session/attach" ? {snapshot:{}} : {subscriptionId:"sub"};
      }, mode);
      await api.selectSession({id:"a"});
      api.node("#prompt").value = "Draft for A";
      const pending = api.selectSession({id:"b"});
      expect(api.node("#prompt").value).toBe("");
      await api.selectSession({id:"a"});
      slow.resolve({snapshot:{}});
      await pending;
      expect(api.node("#prompt").value).toBe("Draft for A");
    });

    it(`${mode}: displays messages before usage and ignores late usage from another session`, async () => {
      const usage = deferred();
      const calls: string[] = [];
      const api = selectionHarness(async (method, params) => {
        calls.push(method);
        if (method === "session/attach") return {snapshot: {
          contextUsageDeferred: params.deferContextUsage, items: [{id:params.sessionId, content:{role:"assistant",content:"Hello"}}],
        }};
        if (method === "session/history" && params.projection === "usage") return usage.promise;
        return {subscriptionId:"sub"};
      }, mode);
      await api.selectSession({id:"one"});
      expect(calls).toEqual(["session/attach", "events/subscribe", "session/history"]);
      expect(api.state().transcript.get("one")?.text).toBe("Hello");
      expect(api.node("#composer").hidden).toBe(false);
      api.disconnect();
      usage.resolve({contextUsage:{contextTokens:77}});
      await usage.promise;
      await Promise.resolve();
      expect(api.state().remoteContextUsage).toBeFalsy();
    });

    it(`${mode}: applies delayed usage without replacing the current messages`, async () => {
      const usage = deferred();
      const api = selectionHarness(async method => {
        if (method === "session/attach") return {snapshot: {contextUsageDeferred:true, items:[{id:"a",content:{role:"assistant",content:"Ready"}}]}};
        if (method === "session/history") return usage.promise;
        return {subscriptionId:"sub"};
      }, mode);
      await api.selectSession({id:"s"});
      usage.resolve({contextUsage:{contextTokens:77}});
      await usage.promise;
      await Promise.resolve();
      expect(api.state().remoteContextUsage).toEqual({contextTokens:77});
      expect(api.state().transcript.get("a")?.text).toBe("Ready");
    });

    it.each([5, 10, 11])(`${mode}: bounds the preview when cycling through %i active sessions`, async count => {
      const api = selectionHarness(async (method, params) => method === "session/attach" ? {
        snapshot: { items: Array.from({ length: 55 }, (_, index) => ({
          id: params.sessionId + "-" + index, content: {role:"assistant",content:"Text"},
        })) },
      } : {subscriptionId:"sub"}, mode);
      for (let i = 0; i < count; i++) {
        await api.selectSession({id:String(i), status:"running"});
        if (i > 0) api.notify({scope:"host",kind:"session.activity",sessionId:"0"});
      }
      const pending = api.selectSession({id:"0",status:"running"});
      const ids = [...api.state().transcript.keys()];
      expect(ids).toEqual(count <= 10 ? Array.from({length:50}, (_, i) => "0-" + (i + 5)) : []);
      await pending;
      expect(api.state().transcript.size).toBe(55);
    });

    it.each(["archive", "delete", "project"])(`${mode}: never previews after %s removal`, async action => {
      const api = selectionHarness(async (method, params) => method === "session/attach" ? {
        snapshot: {items:[{id:params.sessionId,content:{role:"assistant",content:"Old"}}]},
      } : {subscriptionId:"sub"}, mode);
      const one = {id:"one", projectId:"p"};
      await api.selectSession(one);
      if (action === "archive") api.notify({scope:"host",kind:"session.archived",sessionId:"one"});
      await api.selectSession({id:"two"});
      if (action === "delete") await api.deleteSession(one);
      if (action === "project") await api.deleteProject({projectId:"p",key:"p",sessions:[one]});
      const pending = api.selectSession(one);
      expect(api.state().transcript.size).toBe(0);
      await pending;
    });

    it(`${mode}: does not revive a preview after an empty snapshot`, async () => {
      let visits = 0;
      const api = selectionHarness(async (method, params) => {
        if (method !== "session/attach") return { subscriptionId: "sub" };
        const empty = params.sessionId === "one" && ++visits > 1;
        return { snapshot: { items: empty ? [] : [{ id: params.sessionId, content: { role: "assistant", content: "Old" } }] } };
      }, mode);
      await api.selectSession({id:"one"});
      await api.selectSession({id:"two"});
      const returning = api.selectSession({id:"one"});
      expect([...api.state().transcript.keys()]).toEqual(["one"]);
      await returning;
      expect(api.state().transcript.size).toBe(0);
      await api.selectSession({id:"two"});
      const next = api.selectSession({id:"one"});
      expect(api.state().transcript.size).toBe(0);
      await next;
    });

    it(`${mode}: previews recent settled messages only within one connection`, async () => {
      const refresh = deferred();
      let visits = 0;
      const api = selectionHarness(async (method, params) => {
        if (method !== "session/attach") return {subscriptionId:"sub"};
        if (params.sessionId === "one" && ++visits === 2) return refresh.promise;
        return { snapshot: { items: [{id:params.sessionId,content:{role:"assistant",content:"Hello"}}] } };
      }, mode);
      await api.selectSession({id:"one"});
      await api.selectSession({id:"two"});
      const pending = api.selectSession({id:"one"});
      expect([...api.state().transcript.keys()]).toEqual(["one"]);
      refresh.resolve({snapshot:{items:[{id:"new",content:{role:"assistant",content:"Updated"}}]}});
      await pending;
      expect([...api.state().transcript.keys()]).toEqual(["new"]);
      api.reconnect();
      const reconnect = api.selectSession({id:"one"});
      expect(api.state().transcript.size).toBe(0);
      await reconnect;
    });

    it(`${mode}: previews the latest running transcript when returning before attach finishes`, async () => {
      const refresh = deferred();
      let visits = 0;
      const api = selectionHarness(async (method, params) => {
        if (method !== "session/attach") return {subscriptionId:"sub"};
        if (params.sessionId === "one") {
          if (++visits === 2) return refresh.promise;
          return {
            session:{id:"one",status:"running",activeTurnId:"turn-1"},
            snapshot:{
              activeTurn:{id:"turn-1",status:"running",startedAt:"2026-09-10T00:00:00Z"},
              items:[{id:"a",itemType:"message",content:{role:"assistant",content:"Before"}}],
              historyTurns:[{turnId:"turn-1",steps:3,durationMs:1200,partialBefore:false,partialAfter:true,request:{id:"u",content:{role:"user",content:"Task"}}}],
              pendingApprovals:[{id:"approval-1",sessionId:"one"}],
            },
          };
        }
        return {session:{id:params.sessionId,status:"idle"},snapshot:{items:[{id:params.sessionId,itemType:"message",content:{role:"assistant",content:"Other"}}]}};
      }, mode);
      await api.selectSession({id:"one",status:"running",activeTurnId:"turn-1"});
      api.live({id:"a",role:"assistant",content:"Streamed text",status:"streaming",turnId:"turn-1",createdAt:"2026-09-10T00:00:01.000Z"});
      await api.selectSession({id:"two",status:"idle"});
      api.notify({scope:"host",kind:"session.activity",sessionId:"one"});
      api.notify({scope:"session",kind:"item.delta",sessionId:"one"});
      const pending = api.selectSession({id:"one",status:"running",activeTurnId:"turn-1"});
      expect(api.state().pendingInteractions).toEqual([]);
      expect(api.node("#composer").hidden).toBe(true);
      expect([...api.state().transcript.values()].map(message=>message.text)).toEqual(["Streamed text"]);
      expect(api.state().historyTurns.get("turn-1")?.steps).toBe(3);
      expect(api.state().turnState.active).toBe(false);
      refresh.resolve({
        session:{id:"one",status:"running",activeTurnId:"turn-1"},
        snapshot:{activeTurn:{id:"turn-1",status:"running",startedAt:"2026-09-10T00:00:00Z"},items:[{id:"fresh",itemType:"message",content:{role:"assistant",content:"Fresh"}}]},
      });
      await pending;
      expect([...api.state().transcript.keys()]).toEqual(["fresh"]);
    });

    it(`${mode}: restores compaction progress from attach status without an active item`, async () => {
      const api=selectionHarness(async method=>method==='session/attach'?{
        session:{id:'s',status:'running'},status:{compactionProgress:{id:'recovered',throughMessageId:'a',phase:'running',attempt:1}},
        snapshot:{activeTurn:{id:'turn-s',status:'running',startedAt:'2026-09-10T00:00:00Z'},items:[{id:'a',itemType:'message',content:{role:'assistant',content:'before'}}],activeItems:[]}
      }:{items:[],hasMore:false},mode);
      await api.selectSession({id:'s'});
      expect(api.state().turnState).toMatchObject({active:true,activity:'compaction',status:'正在压缩上下文…',startedAt:Date.parse('2026-09-10T00:00:00Z')});
      expect([...api.state().transcript.values()].filter(row=>row.role==='compaction')).toMatchObject([{id:'compaction-recovered',status:'streaming',throughMessageId:'a'}]);
    });
    it(`${mode}: restores foreground compaction and ignores background preparation`, async () => {
      for (const background of [false, true]) {
        const api = selectionHarness(async method => method === "session/attach" ? {
          session: { id: "s", status: "idle" }, snapshot: { activeItems: [{ id: "compacting", itemType: "compaction", status: "streaming", turnId: "", createdAt: "2026-09-10T00:00:00Z", content: { reason: "manual", background, progress: { id: "attempt", throughMessageId: "before" } } }] },
        } : { subscriptionId: "sub" }, mode);
        await api.selectSession({ id: "s" });
        expect(api.state().turnState.active).toBe(!background);
        if (!background) expect(api.state().turnState).toMatchObject({ status: "正在压缩上下文…", activity: "compaction" });
        const rows = [...api.state().transcript.values()].filter((message: any) => message.role === "compaction");
        expect(rows).toHaveLength(background ? 0 : 1);
        if (!background) expect(rows[0]).toMatchObject({ id: "compaction-attempt", status: "streaming", throughMessageId: "before" });
      }
      const done = selectionHarness(async method => method === "session/attach" ? { session: { id: "s", status: "idle" }, snapshot: { activeItems: [] } } : { subscriptionId: "sub" }, mode);
      await done.selectSession({ id: "s" }); expect(done.state().turnState.active).toBe(false);
    });
    it(`${mode}: keeps an active turn running during background compaction`, async () => {
      const api = selectionHarness(async method => method === "session/attach" ? {
        session: { id: "s", status: "running" }, snapshot: { activeTurn: { id: "t", status: "running", startedAt: "2026-09-10T00:00:00Z" }, activeItems: [{ id: "preparing", itemType: "compaction", content: { background: true } }] },
      } : { subscriptionId: "sub" }, mode);
      await api.selectSession({ id: "s" });
      expect(api.state().turnState).toMatchObject({ active: true, status: "正在工作", activity: "turn" });
    });
    it(`${mode}: opens immediately and shares repeated clicks while loading`, async () => {
      const attach = deferred(); let requests = 0;
      const api = selectionHarness(async method => {
        if (method === "session/attach") { requests++; return attach.promise; }
        return { subscriptionId: "sub" };
      }, mode);
      const first = api.selectSession({ id: "s", title: "Title" });
      expect(api.state().view).toBe("chat");
      expect(api.node("#chat").textContent).toBe("正在加载历史对话…");
      expect(api.node("#sessionTitle").textContent).toBe("Title");
      const again = api.selectSession({ id: "s" });
      expect(requests).toBe(1);
      api.navigate("settings");
      attach.resolve({ session: { id: "s" }, snapshot: {} });
      await Promise.all([first, again]);
      expect(api.state().view).toBe("settings");
      expect(api.state().currentSubscription).toBe("sub");
    });
    it(`${mode}: background restoration preserves the selected page`, async () => {
      const api = selectionHarness(async method => method === "session/attach" ? { snapshot: {} } : { subscriptionId: "sub" }, mode);
      api.navigate("settings");
      await api.selectSession({ id: "s" }, null, { openView: false });
      expect(api.state().view).toBe("settings");
    });
    it(`${mode}: disconnect during loading shows the error after invalidating the selection`, async () => {
      let reject!: (reason: Error) => void;
      const attach = new Promise((_, fail) => { reject = fail; });
      const api = selectionHarness(async () => attach, mode);
      const loading = api.selectSession({ id: "s" });
      api.disconnect(); reject(new Error("closed")); await loading;
      expect(api.state().view).toBe("chat");
      expect(api.node("#chat").textContent).toBe("closed");
      expect(api.node("#chat").children.at(-1).textContent).toBe("重试");
    });
    it(`${mode}: a late subscription from a previous selection is released`, async () => {
      const subscription = deferred(), started = deferred(); const released: string[] = [];
      const api = selectionHarness(async (method, params) => {
        if (method === "session/attach") return { snapshot: {} };
        if (method === "events/subscribe" && params.sessionId === "old") { started.resolve(null); return subscription.promise; }
        if (method === "events/unsubscribe") released.push(params.subscriptionId);
        return { subscriptionId: "new-sub" };
      }, mode);
      const old = api.selectSession({ id: "old" }); await started.promise;
      await api.selectSession({ id: "new" });
      subscription.resolve({ subscriptionId: "old-sub" }); await old;
      expect(released).toContain("old-sub");
      expect(api.state().currentSubscription).toBe("new-sub");
      expect(api.state().currentSession).toBe("new");
    });
    it(`${mode}: pending older history never blocks the snapshot, composer or live updates`, async () => {
      const older = deferred(), requested = deferred();
      const api = selectionHarness(async method => {
        if (method === "session/attach") return { snapshot: { items: [{ id: "a", itemType: "message", content: { role: "assistant", content: "Snapshot" } }], hasMoreHistory: true } };
        if (method === "session/history") { requested.resolve(null); return older.promise; }
        return { subscriptionId: "sub" };
      }, mode);
      await api.selectSession({ id: "s" }); const pending=api.loadOlderHistory(); await requested.promise;
      expect(api.state().currentSubscription).toBe("sub");
      expect(api.state().transcript.has("a")).toBe(true);
      expect(api.node("#composer").hidden).toBe(false);
      expect(api.state().loadingHistory).toBe(true);
      api.live({ id: "a", role: "assistant", text: "Fresh stream", status: "streaming" });
      older.resolve({ items: [{ id: "u", itemType: "message", content: { role: "user", content: "Question" } }], hasMore: false });
      await pending;
      expect(api.state().transcript.get("u").role).toBe("user");
      expect(api.state().transcript.get("a").text).toBe("Fresh stream");
    });
    it(`${mode}: failed older history keeps the displayed conversation usable`, async () => {
      const api = selectionHarness(async method => {
        if (method === "session/attach") return { snapshot: { items: [{ id: "a", itemType: "message", content: { role: "assistant", content: "Snapshot" } }], hasMoreHistory: true } };
        if (method === "session/history") throw new Error("offline");
        return { subscriptionId: "sub" };
      }, mode);
      await api.selectSession({ id: "s" });
      await api.loadOlderHistory();
      expect(api.node("#composer").hidden).toBe(false);
      expect(api.state().transcript.has("a")).toBe(true);
      expect(api.state().currentSubscription).toBe("sub");
      expect(api.state().hasMoreHistory).toBe(true);
      expect(api.state().historyLoadError).toBe(true);
      expect(api.state().toasts).toEqual([]);
    });
    it(`${mode}: late older history cannot replace another session`, async () => {
      const older = deferred(), requested = deferred();
      const api = selectionHarness(async (method, params) => {
        if (method === "session/attach") return params.sessionId === "old" ? { snapshot: { items: [{ id: "a", itemType: "message", content: { role: "assistant", content: "Old answer" } }], hasMoreHistory: true } } : { snapshot: { items: [{ id: "new-u", itemType: "message", content: { role: "user", content: "New question" } }] } };
        if (method === "session/history") { requested.resolve(null); return older.promise; }
        return { subscriptionId: params.sessionId };
      }, mode);
      await api.selectSession({ id: "old" }); const pending=api.loadOlderHistory(); await requested.promise;
      await api.selectSession({ id: "new" });
      older.resolve({ items: [{ id: "old-u", itemType: "message", content: { role: "user", content: "Old question" } }], hasMore: false });
      await pending;
      expect(api.state().currentSession).toBe("new");
      expect([...api.state().transcript.keys()]).toEqual(["new-u"]);
      expect(api.state().loadingHistory).toBe(false);
    });
    for (const failedMethod of ["session/attach", "events/subscribe"]) {
      it(`${mode}: ${failedMethod} failure is visible and can be retried`, async () => {
        let failed = true, attempts = 0;
        const api = selectionHarness(async (method) => {
          if (method === "session/attach") attempts++;
          if (method === failedMethod && failed) throw new Error("offline");
          if (method === "session/attach") return { snapshot: { items: [{ id: "a", role: "assistant" }], hasMoreHistory: true } };
          if (method === "session/history") return { items: [{ id: "u", role: "user" }], hasMore: false };
          return { subscriptionId: "sub" };
        }, mode);
        await api.selectSession({ id: "s" });
        expect(api.state().view).toBe("chat");
        expect(api.node("#chat").textContent).toBe("offline");
        const retry = api.node("#chat").children.at(-1);
        expect(retry.textContent).toBe("重试");
        failed = false; retry.onclick();
        await api.selectSession({ id: "s" });
        expect(attempts).toBe(2);
        expect(api.state().currentSubscription).toBe("sub");
      });
    }
  }
});

describe("snapshot and subscription recovery", () => {
  it("restores ordinary waiting from attach and clears it on a session switch", async () => {
    const api = selectionHarness(async (method, params) => method === 'session/attach'
      ? {session:{id:params.sessionId,status:params.sessionId==='s'?'running':'idle'},snapshot:params.sessionId==='s'?{activeTurn:{id:'t',status:'running',startedAt:'2026-01-01T00:00:00.000Z'},providerWaiting:{since:1000}}: {}}
      : {subscriptionId:params.sessionId});
    await api.selectSession({id:'s'});
    expect(api.state().turnState.providerWaiting).toEqual({since:1000});
    expect(api.state().turnState.providerReconnect).toBeUndefined();
    await api.selectSession({id:'other'});
    expect(api.state().turnState.providerWaiting).toBeUndefined();
  });
  it("restores a provider reconnect from the attach snapshot and clears it when switching sessions", async () => {
    const reconnect = {attempt:2,since:1000};
    const api = selectionHarness(async (method, params) => method === 'session/attach'
      ? {session:{id:params.sessionId,status:params.sessionId==='s'?'running':'idle'},snapshot:params.sessionId==='s'?{activeTurn:{id:'t',status:'running',startedAt:'2026-01-01T00:00:00.000Z'},providerReconnect:reconnect}: {}}
      : {subscriptionId:params.sessionId});
    await api.selectSession({id:'s'});
    expect(api.state().turnState.providerReconnect).toEqual(reconnect);
    expect(api.state().turnState.active).toBe(true);
    await api.selectSession({id:'other'});
    expect(api.state().turnState.providerReconnect).toBeUndefined();
  });
  it("hydrates the user request together with a turn cut by the snapshot limit", async () => {
    const requests: any[] = [];
    const item = (id: string, role: string) => ({ id, itemType: "message", content: { id, role, content: id } });
    const api = selectionHarness(async (method, params) => {
      requests.push({ method, params });
      if (method === "session/attach") return { session: { id: "s" }, snapshot: {
        items: [item("reply", "assistant")], activeItems: [], hasMoreHistory: true,
      } };
      if (method === "session/history") return { items: [item("prior", "assistant"), item("request", "user"), item("commentary", "assistant")], hasMore: false };
      if (method === "events/subscribe") return { subscriptionId: "sub" };
      return {};
    });
    await api.selectSession({ id: "s" });
    expect([...api.state().transcript.keys()]).toEqual(["reply"]);
    expect(requests.some(request => request.method === "session/history")).toBe(false);
    expect(api.state().currentSubscription).toBe("sub");
  });

  it("keeps events arriving before subscription acknowledgement and restores pending approvals", async () => {
    let api: any;
    api = selectionHarness(async (method, params) => {
      if (method === "session/attach") return { session: { id: "s" }, snapshot: { cursor: { epoch: "e", sequence: 3 }, items: [{ id: "old", content: { id: "old", role: "user", content: "原有消息" } }], pendingApprovals: [{ id: "p", sessionId: "s" }], queuedTurns: [{ id: "c", status: "queued", sessionMessageId: "callback" }] } };
      if (method === "events/subscribe") {
        expect(params.after).toEqual({ epoch: "e", sequence: 3 });
        api.live({ id: "live", role: "user", content: JSON.stringify(report), sessionMessage: origin });
        return { subscriptionId: "sub" };
      }
      return {};
    });
    await api.selectSession({ id: "s" }, null);
    expect([...api.state().transcript.keys()]).toEqual(["old", "live"]);
    expect(api.state().pendingInteractions[0].request.id).toBe("p");
    expect(api.state().queuedTurns[0].sessionMessageId).toBe("callback");
  });

  it("late snapshots cannot replace a newly selected conversation", async () => {
    let release!: (value: unknown) => void;
    const old = new Promise(resolve => { release = resolve; });
    const api = selectionHarness(async (method, params) => {
      if (method === "session/attach") return params.sessionId === "old" ? old : { session: { id: "new" }, snapshot: {} };
      return { subscriptionId: params.sessionId };
    });
    const pending = api.selectSession({ id: "old" }, null);
    await api.selectSession({ id: "new" }, null);
    release({ session: { id: "old" }, snapshot: { items: [{ id: "wrong", content: { role: "user", content: "旧会话" } }] } });
    await pending;
    expect(api.state().currentSessionMeta.id).toBe("new"); expect(api.state().transcript.size).toBe(0);
  });

  for (const view of ["chat", "list", "settings"]) {
    it(`reconnect restores the selected session while preserving ${view}`, async () => {
      const api = connectionHarness({ view });
      try {
        await api.connect();
        expect(api.snapshots).toHaveLength(1);
        expect(api.snapshots[0]).toMatchObject({ id: "s", preserve: true });
        expect(api.view()).toBe(view);
        expect(api.state().subscriptions).toBe(2);
      } finally { api.dispose(); }
    });
  }
});


describe("steering retains the original execution clock", () => {
  it("preserves steering through message normalization", () => {
    const normalize = new Function(`${presentation()};const text=value=>typeof value==='string'?value:JSON.stringify(value??'');${normalizers};return normalizeMessage`)();
    expect(normalize({id:'guide',role:'user',text:'继续',steering:true}).steering).toBe(true);
  });
  it("keeps guides in one turn, but a later independent request starts another", () => {
    const group = new Function("AsterDeskSidebar", "historyTurns", `${section("function groupTranscriptTurns(", "function turnProcessMetrics(")};return groupTranscriptTurns`)({ groupHistoryTurns }, new Map());
    const messages=[{id:'request',role:'user'},{id:'progress',role:'assistant'},{id:'guide1',role:'user',steering:true},{id:'reply',role:'assistant'},{id:'guide2',role:'user',steering:true},{id:'final',role:'assistant'},{id:'next',role:'user'}];
    const groups=group(messages);
    expect(groups).toHaveLength(2);expect(groups[0].request.id).toBe('request');
    expect(groups[0].responses.map((m:any)=>m.id)).toEqual(['progress','guide1','reply','guide2','final']);
    expect(groups[1].request.id).toBe('next');
  });
});


describe("queued prompt text", () => {
  it("shows complete Host input without loaded transcript, including line breaks and attachments", () => {
    const copy=new Function(`const transcript=new Map();${section("function queuedTurnCopy(","async function sendQueuedTurnNow(")};return queuedTurnCopy`)();
    const text='第一行\n'+'完整消息'.repeat(100);
    expect(copy({id:'queued',queuedInput:{text,attachmentNames:['说明.txt']}})).toBe(text+'\n附件：说明.txt');
    expect(copy({id:'attachment',queuedInput:{text:'',attachmentNames:['图片.png']}})).toBe('附件：图片.png');
    expect(copy({id:'legacy'})).toBe('等待执行的消息');
  });
});


describe("first-request reserve eligibility and context authority", () => {
  function contextHarness() {
    const nodes = new Map<string, any>();
    const query = (key: string) => { if (!nodes.has(key)) nodes.set(key, {dataset:{},style:{setProperty:()=>{}},textContent:''});return nodes.get(key); };
    return new Function('$', `let hasMoreHistory=false,transcript=new Map();const selectedModel=()=>({contextWindow:100000}),formatTokens=String;
      ${section("let remoteContextUsage=null;", "function renderPendingAttachments(")}
      return {first:isFirstConversationRequest,apply:applyRemoteContextUsage,render:renderContext,state:()=>remoteContextUsage,messages:transcript,more:()=>{hasMoreHistory=true}};`)(query) as any & {nodes: typeof nodes};
  }
  it("only an empty, fully loaded conversation qualifies", () => {
    const h=contextHarness();expect(h.first()).toBe(true);
    h.messages.set('old',{role:'user'});expect(h.first()).toBe(false);
    h.messages.clear();h.more();expect(h.first()).toBe(false);
  });
  it("keeps runtime occupancy across history changes and rejects stale generations", () => {
    const h=contextHarness();h.apply({contextTokens:58000,contextWindow:100000,contextGeneration:1});
    h.messages.set('last',{role:'assistant',usage:{inputTokens:31000}});h.render();
    expect(h.state().contextTokens).toBe(58000);
    h.apply({contextTokens:10000,contextWindow:100000,contextGeneration:2});
    h.apply({contextTokens:99000,contextGeneration:1});expect(h.state().contextTokens).toBe(10000);
    h.apply({contextGeneration:3});expect(h.state().contextTokens).toBeUndefined();
  });
});


describe("compact mobile queue", () => {
  it("shows attachment images without a text prefix or changing original text", () => {
    const previews=new Map([["a1",{url:"blob:preview",session:"s"}]]);
    const message={role:"user",turnId:"q1",text:"第一行\n第二行",attachments:[{id:"a1",name:"image.png",kind:"image"},{id:"a2",name:"notes.txt",kind:"file"}]};
    const transcript=new Map([["m",message]]);
    const code=`const transcript=arguments[0],currentSession="s";${section("const submittedPrompts=", "function confirmSubmittedTurn(")};for(const [key,value] of arguments[1])mobileAttachmentPreviewUrls.set(key,value);${section("function queueSummary(", "function openQueueEditor(")};return {summary:queueSummary,images:queuedTurnImages}`;
    const {summary,images}=new Function(code)(transcript,previews);
    const turn={id:"q1",queuedInput:{text:"第一行\n第二行",attachmentNames:["image.png","notes.txt"]}};
    expect(summary(turn)).toBe("第一行 第二行");
    expect(images(turn)).toEqual([{src:"blob:preview",name:"image.png"}]);
    expect(turn.queuedInput.text).toBe("第一行\n第二行");
    expect(summary({queuedInput:{text:"纯文本"}})).toBe("纯文本");
    expect(images({id:"q2",queuedInput:{text:"纯文本",attachmentNames:["image.png"]}})).toEqual([]);
    expect(mobileClientHtml({appVersion:"test",subprotocol:"racp.v1"})).toContain("text-overflow:ellipsis");
  });
  it("moves once relative to target identity and accepts Host order", async () => {
    const calls:any[]=[];
    const api=new Function("call",`${presentation()};let queueBusy=false,currentSession='s',queuedTurns=[{id:'a'},{id:'b'},{id:'c'}];const renderQueue=()=>{},showToast=()=>{};${section("const submittedPrompts=","function updateQueuedTurn(")};${section("async function moveQueueTurn(","function bindQueueDrag(")};return {moveQueueTurn,get:()=>queuedTurns}`)(async(...args:any[])=>{calls.push(args);return{moved:true,queuedTurns:[{id:'c',status:'queued'},{id:'a',status:'queued'},{id:'b',status:'queued'}]}});
    await api.moveQueueTurn('c',0);
    expect(calls).toEqual([['turn/reorder',{turnId:'c',direction:{sessionId:'s',targetId:'a',placement:'before'}}]]);
    expect(api.get().map((turn:any)=>turn.id)).toEqual(['c','a','b']);
  });
});


describe("history and live-cache reconciliation", () => {
  function merger() {
    return new Function(`const storableMessage=message=>Boolean(message?.id);${section("function messageOrderTime(", "function upsertMessage(")};return mergeTranscriptHistory`)();
  }
  const message=(id:string,time:string,text=id)=>({id,role:'user',createdAt:`2026-10-24T${time}:00.000Z`,text});
  it("does not append an afternoon cached input after the evening history page", () => {
    const merge=merger();
    const history=[message('evening','14:06'),message('continue','14:08')];
    const result=merge(history,[message('afternoon','07:54'),message('stream','14:09')],true);
    expect([...result.keys()]).toEqual(['evening','continue','stream']);
  });
  it("inserts a delayed event inside the visible window and updates matching IDs in place", () => {
    const merge=merger();
    const result=merge([message('a','14:00'),message('c','14:06')],[message('b','14:03'),message('c','14:06','updated')],true);
    expect([...result.keys()]).toEqual(['a','b','c']);
    expect(result.get('c').text).toBe('updated');
  });
  it("keeps history order authoritative and handles empty history and equal or missing times", () => {
    const merge=merger();
    expect([...merge([message('a','14:06'),message('b','14:00')],[],false).keys()]).toEqual(['a','b']);
    expect([...merge([], [message('a','14:00')],true).keys()]).toEqual(['a']);
    expect([...merge([message('a','14:00')],[message('b','14:00'),{id:'stream'}],true).keys()]).toEqual(['a','b','stream']);
    expect([...merge([message('b','14:06')],[message('a','07:54')],false).keys()]).toEqual(['a','b']);
  });
  it("does not let an older history request change a newly selected session", async () => {
    let resolve:any;const request=new Promise(done=>resolve=done);
    const dependencies=`let historyCursor=null,historyTurns=new Map(),historyPaging={error:false,nextAutoAt:0};const normalizeMessage=item=>item,storableMessage=()=>true;${section('function applyHistoryTurns(', 'async function loadOlderHistory(')}`;
    const frames: Array<() => void> = [];
    const api=new Function('call','frames',`let currentSession='old',sessionSelection=1,ws={},hasMoreHistory=true,loadingHistory=false,oldestItemId='cursor',transcript=new Map();const document={querySelectorAll:()=>[]},scrollRoot=()=>({scrollHeight:100,scrollTop:0,scrollBy:()=>{throw Error('stale scroll')}}),renderTranscript=()=>{},normalizeItem=item=>item,visibleMessage=()=>true,showToast=()=>{throw Error('stale toast')},requestAnimationFrame=callback=>frames.push(callback);${dependencies}${section('async function loadOlderHistory(', 'function updateQueuedTurn(')};return {loadOlderHistory,switchSession(){currentSession='new';sessionSelection++;loadingHistory=true;transcript=new Map([['new',{id:'new'}]])},read(){return {ids:[...transcript.keys()],loadingHistory,oldestItemId}}}`)(()=>request,frames);
    const loading=api.loadOlderHistory();api.switchSession();resolve({items:[{id:'old-message'}],hasMore:false});await loading;
    frames.forEach(callback => callback());
    expect(api.read()).toEqual({ids:['new'],loadingHistory:true,oldestItemId:'cursor'});
  });
});
