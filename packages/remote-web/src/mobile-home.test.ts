import { describe, expect, it } from "vitest";
import { formatSessionLink } from "@asterdesk/shared";
import { mobileClientHtml } from "./mobile-client";
const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" });
const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
const displayTextFn = script.slice(script.indexOf("const sessionLinkDisplayText="), script.indexOf("\nconst isUserQueuedPrompt="));
const prepare = script.slice(script.indexOf("async function prepareConversation("), script.indexOf("async function clearSelectedSession("));
function harness(fail = false, config: Record<string,string> = {}, transport?: (method: string, params?: Record<string, unknown>) => Promise<{session:{id:string}}>) {
  const calls: string[] = [], callParams: Array<Record<string, unknown> | undefined> = [], drafts: Record<string,string> = {};
  const previews: Array<{id:string;status?:string}> = [];
  const load = new Function("call", "saveDraft", "showToast", "newConversationConfig", "renderTranscript", `
    let currentSession=null,creatingConversation=false,sessionSelection=0,mobilePreferences={},sessions=[],currentSessionMeta=null,currentSubscription=null;
    const transcript=new Map();
    const NEW_CONVERSATION_DRAFT='new';
    ${displayTextFn}
    function renderSubmitControl(){} function renderComposerControls(){} function renderProjects(){}
    async function selectSession(s){currentSession=s.id;currentSubscription='attached'}
    function applyDraft(value){saveDraft('input',value)} function saveCurrentDraft(){}
    ${prepare}
    return {prepareConversation,switchSession(){sessionSelection++;currentSession='other';currentSessionMeta={id:'other'}},state:()=>({currentSessionMeta,creatingConversation})};
  `);
  return { calls, callParams, drafts, ...load(async (method: string, params?: Record<string, unknown>) => {
    calls.push(method); callParams.push(params); if(fail) throw new Error("offline");
    if(transport)return transport(method, params);
    return {session:{id:"created"}};
  }, (key:string,value:string)=>{drafts[key]=value}, ()=>{}, config, (message:{id:string;status?:string})=>previews.push(message)), previews };
}
describe("mobile new conversation",()=>{
  it("shows branding only inside the drawer and status outside the centered title",()=>{
    expect(html).not.toContain('<header class="app-header">');
    expect(html.match(/class="brand-mark"/g)).toHaveLength(1);
    expect(html).toMatch(/class="drawer-head"><img class="brand-mark"/);
    expect(html).toMatch(/id="sessionTitle">新对话<\/strong><\/div><span class="status disconnected" id="status"/);
    expect(html.match(/id="status"/g)).toHaveLength(1);
  });
  it("offers a separate assistant destination and keeps the drawer backdrop uniform",()=>{
    expect(script).toContain('data-goto="assistant"');
    expect(html).toContain('#app #sessionDrawer{background:var(--page)}');
    expect(script).toContain('assistant/snapshot');
  });
  it("tightens only iOS home chrome while retaining hardware safe areas",()=>{
    const css=[...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match=>match[1]).join("\n");
    const start=css.indexOf("@supports (-webkit-touch-callout:none)");
    expect(start).toBeGreaterThan(-1);
    const end=css.indexOf("\n}",start);
    expect(end).toBeGreaterThan(start);
    const overrides=css.slice(start,end+2);
    expect(overrides).toContain('body:is([data-view="list"],[data-view="assistant"],[data-view="settings"])');
    expect(overrides).toContain('--mobile-tab-offset:max(6px,calc(env(safe-area-inset-bottom) - 12px))');
    expect(overrides).toContain('#app:is([data-view="list"],[data-view="assistant"],[data-view="settings"]) .session-drawer{padding-top:max(4px,env(safe-area-inset-top))}');
    expect(overrides).toContain('#app[data-view="list"] .list-head{padding-top:8px}');
    expect(overrides).not.toMatch(/data-view="chat"|\.conversation-head|\.composer|\.sheet/);
  });

  it("creates on first send only and rejects concurrent creation",async()=>{
    const h=harness();const first=h.prepareConversation("hello");
    expect(await h.prepareConversation("duplicate")).toBe(false);
    expect(await first).toBe(true);expect(h.calls).toEqual(["session/create"]);
    expect(h.drafts.created).toBe("hello");
    expect(await h.prepareConversation("second")).toBe(true);expect(h.calls).toHaveLength(1);
  });
  it("strips raw session-reference Markdown syntax when creating a fallback title",async()=>{
    const h=harness();
    const prompt=`${formatSessionLink("905c1c4b","查询AsterDesk额度与GPT模型调用问题（分支）")}，这是什么bug`;
    expect(await h.prepareConversation(prompt)).toBe(true);
    expect(h.callParams[0]?.title).toBe("查询AsterDesk额度与GPT模型调用问题（分支），这是什么bug");
    expect(h.drafts.created).toBe(prompt);
  });
  it("keeps a failed creation draft and allows retry",async()=>{
    const h=harness(true);expect(await h.prepareConversation("keep me")).toBe(false);
    expect(h.drafts.input).toBe("keep me");await h.prepareConversation("retry");expect(h.calls).toHaveLength(2);
  });
  it("previews a new request before Host creation resolves and retains its draft on failure",async()=>{
    let rejectCreation!: (reason: Error) => void;
    const h=harness(false,{},()=>new Promise((_resolve,reject)=>{rejectCreation=reject}));
    const pending=h.prepareConversation('keep me',{id:'local-user',status:'complete'});
    expect(h.previews).toEqual([{id:'local-user',status:'complete'}]);
    rejectCreation(new Error('offline'));expect(await pending).toBe(false);
    expect(h.previews.at(-1)).toEqual({id:'local-user',status:'error'});
    expect(h.drafts.input).toBe('keep me');expect(h.state().creatingConversation).toBe(false);
  });
  it("ignores a configuration reply after the user navigates to another session",async()=>{
    let finish!: (value:{session:{id:string}}) => void;
    let started!: () => void;const reached=new Promise<void>(resolve=>{started=resolve});
    const h=harness(false,{modelId:'test'},async method=>method==='session/configure'?new Promise(resolve=>{finish=resolve;started()}):{session:{id:'created'}});
    const pending=h.prepareConversation('hello');
    await reached;
    h.switchSession();finish({session:{id:'created'}});
    expect(await pending).toBe(false);expect(h.state().currentSessionMeta).toEqual({id:'other'});
  });
  it("does not open the drawer on connection or via the new-chat shortcut",()=>{
    const connect=script.slice(script.indexOf("async function connect("),script.indexOf("async function refresh("));
    expect(connect).not.toContain("setDrawer(true)");expect(connect).toContain("showNewConversation()");
    expect(script).toContain("$('#headerNewSession').onclick=()=>void clearSelectedSession()");
    expect(html).not.toContain('aria-label="打开会话列表">☰');
  });
  it("prevents iOS focus zoom with input-only font floors while retaining manual zoom", () => {
    const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match => match[1]).join("\n");
    expect(styles).toContain('@supports (-webkit-touch-callout:none){\n body :is(input,textarea,select,[contenteditable="true"]){font-size:max(16px,1em)}\n body .composer #prompt{font-size:max(16px,var(--chat-font-size,14px))}\n}');
    expect(html).toContain('content="width=device-width,initial-scale=1,viewport-fit=cover"');
    expect(html).not.toMatch(/user-scalable\s*=\s*no|maximum-scale\s*=\s*1(?:[,."\s]|$)/);
  });
});
