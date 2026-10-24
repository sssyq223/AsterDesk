import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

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
    const api = new Function(`${presentation()}; const text=v=>String(v??''),turnState={},transcript=new Map(); ${normalizers}; ${section("function applyMessageEvent(", "function handleSessionEvent(")}; return {normalizeItem,applyMessageEvent,upsertMessage,transcript,displayMessageText}`)();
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
    const render = new Function("document", "$", `${presentation()}; let queuedTurns=[]; const queuedTurnCopy=()=>"消息",prioritizeQueuedTurn=()=>{},cancelQueuedTurn=()=>{},syncComposerInset=()=>{}; ${section("function renderQueue(){", "function interactionKey(")}; return turns=>{queuedTurns=turns;renderQueue()}`)(documentStub, () => root);
    render([{ id: "c", sessionMessageId: "callback", queuePosition: 1 }]);
    expect(root.hidden).toBe(true); expect(root.children).toHaveLength(0);
    render([{ id: "c", sessionMessageId: "callback" }, { id: "u", queuePosition: 2 }]);
    expect(root.children).toHaveLength(1); expect(root.querySelectorAll("button")).toHaveLength(2);
  });

  it("source precedes time, has a readable fallback, and handles deleted source sessions", async () => {
    const notices: string[] = [], navigated: string[] = [];
    const append = new Function("document", "showToast", "selectSession", `const sessions=[],refresh=async()=>{},formatMessageTimestamp=()=>({dateTime:'now',short:'今天',full:'今天'}),messageModelLabel=()=>'',openSideAskForMessage=()=>{}; ${section("function appendMessageMeta(", "function buildMessageNode(")}; return appendMessageMeta`)(documentStub, (value: string) => notices.push(value), (session: any) => navigated.push(session.id));
    const row = new Element(); append(row, { id: "c", role: "user", sessionMessage: { ...origin, sourceTitle: "" } });
    expect(row.children[0].children.map(n => n.tag)).toEqual(["button", "time"]);
    const button = row.querySelector("button")!;
    expect(button.textContent).toBe("来自 Agent 消息"); expect(button.textContent).not.toContain("worker");
    await button.onclick!(); expect(notices).toEqual(["来源会话已删除或当前无权访问"]); expect(navigated).toEqual([]);
  });

  it("input cards allow custom answers with options, and multi-select preserves both", async () => {
    const submitted: any[] = [];
    const make = new Function("document", "resolveInteraction", `${presentation()}; const resolvingInteractions=new Set(),interactionMeta=()=>{},interactionButton=(label,cls,fn)=>{const b=document.createElement('button');b.textContent=label;b.onclick=fn;return b}; ${section("function inputCard(", "function renderInteractions(")}; return inputCard`)(documentStub, (_: unknown, payload: any) => submitted.push(payload));
    for (const multiSelect of [false, true]) {
      const card = make({ key: "input:q", request: { id: "q", questions: [{ question: "如何继续", options: ["继续", "暂停"], multiSelect }] } });
      const block = card.querySelector(".question-block")!, custom = block.querySelector(".question-input")!, option = block.querySelector("input")!;
      option.checked = true; custom.value = "先做备份"; custom.oninput!();
      await card.querySelectorAll("button").at(-1)!.onclick!();
      expect(submitted.at(-1).answers).toEqual([multiSelect ? ["继续", "先做备份"] : ["先做备份"]]);
    }
  });
});

describe("remote confirmation transport", () => {
  function harness(fail = false) {
    const sent: any[] = [], calls: any[] = [], socket = { readyState: 1 };
    const api = new Function("sendSocket", "call", "ws", `const WebSocket={OPEN:1},resolvingInteractions=new Set();let pendingInteractions=[];const renderInteractions=()=>{},showToast=()=>{};${section("async function resolveInteraction(", "function approvalCard(")};return {resolveInteraction,set:item=>pendingInteractions=[item],pending:()=>pendingInteractions}`)(async (_: unknown, body: string) => { if (fail) throw Error("offline"); sent.push(JSON.parse(body)); }, async (...args: any[]) => calls.push(args), socket);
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

function selectionHarness(transport: (method: string, params: any) => Promise<any>) {
  const nodes = new Map<string, Element>();
  const query = (selector: string) => { if (!nodes.has(selector)) nodes.set(selector, new Element()); return nodes.get(selector)!; };
  query("#sideAskOverlay").hidden = true;
  return new Function("document", "$", "transport", `${presentation()};${normalizers};
    const text=v=>String(v??'');let ws={},currentSession=null,currentSessionMeta=null,currentSubscription=null,pendingAttachments=[],queuedTurns=[],hasMoreHistory=false,oldestItemId=null,loadingHistory=false,activeTurnId=null,timerHandle=null,turnState={},transcript=new Map(),pendingInteractions=[];
    const openProjects=new Set(),openToolGroups=new Set(),noop=()=>{},saveCurrentDraft=noop,hideSelectionToolbar=noop,closeSideAskPanel=noop,renderPendingAttachments=noop,renderProjects=noop,renderQueue=noop,renderTranscript=noop,renderComposerControls=noop,renderInteractions=noop,syncComposerInset=noop,setDrawer=noop,scrollToLatest=noop,applyDraft=noop,loadDraft=noop,projectKeyFor=s=>s.id;
    const startTimer=()=>{},enqueueInteraction=(type,request)=>pendingInteractions.push({type,request});
    const rpc=(_,method,params)=>transport(method,params);
    ${section("async function selectSession(", "function projectLabelFor(")}
    return {selectSession,live:m=>upsertMessage(normalizeMessage(m)),state:()=>({currentSession,currentSubscription,currentSessionMeta,transcript,queuedTurns,pendingInteractions})};`)(documentStub, query, transport);
}

describe("snapshot and subscription recovery", () => {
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

  it("a completed connection reattaches the selected conversation instead of only listing sessions", async () => {
    const restored: string[] = [];
    const sockets: any[] = [];
    class Socket { readyState = 0; onopen?: () => Promise<void>; constructor(..._: any[]) { sockets.push(this); } close() {} }
    const api = new Function("WebSocket", "restore", `let reconnectTimer=null,ws=null,hostSubscription=null,currentSubscription=null,currentSession='s',serverCapabilities={},sessions=[{id:'s'}],pendingInteractions=[];const location={protocol:'http:',host:'localhost'},TRANSPORT_MODE='lan',RACP_SUBPROTOCOL='racp',CLIENT_VERSION='test',pending=new Map();
      const setStatus=()=>{},$=()=>({hidden:true}),rpc=async()=>({capabilities:{}}),sendSocket=async()=>{},subscribeHost=async()=>{},refresh=async()=>{},setDrawer=()=>{},selectSession=async session=>restore(session.id),clearSelectedSession=async()=>{},saveCurrentDraft=()=>{};
      ${section("async function connect(){", "async function selectSession(")}; return {connect};`)(Socket, (id: string) => restored.push(id));
    const connected = api.connect(); await sockets[0].onopen(); await connected;
    expect(restored).toEqual(["s"]);
  });
});
