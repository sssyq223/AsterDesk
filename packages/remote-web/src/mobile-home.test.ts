import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" });
const script = html.match(/<script>([\s\S]*)<\/script>/)![1];
const prepare = script.slice(script.indexOf("async function prepareConversation("), script.indexOf("async function clearSelectedSession("));
function harness(fail = false) {
  const calls: string[] = [], drafts: Record<string,string> = {};
  const load = new Function("call", "saveDraft", "showToast", `
    let currentSession=null,creatingConversation=false,sessionSelection=0,newConversationConfig={},mobilePreferences={},sessions=[],currentSessionMeta=null,currentSubscription=null;
    const NEW_CONVERSATION_DRAFT='new';
    function renderSubmitControl(){} function renderComposerControls(){} function renderProjects(){}
    async function selectSession(s){currentSession=s.id;currentSubscription='attached'}
    function applyDraft(value){saveDraft('input',value)} function saveCurrentDraft(){}
    ${prepare}
    return {prepareConversation};
  `);
  return { calls, drafts, ...load(async (method: string) => {
    calls.push(method); if(fail) throw new Error("offline");
    return {session:{id:"created"}};
  }, (key:string,value:string)=>{drafts[key]=value}, ()=>{}) };
}
describe("mobile new conversation",()=>{
  it("shows branding only inside the drawer and status outside the centered title",()=>{
    expect(html).not.toContain('<header class="app-header">');
    expect(html.match(/class="brand-mark"/g)).toHaveLength(1);
    expect(html).toMatch(/class="drawer-head"><img class="brand-mark"/);
    expect(html).toMatch(/id="sessionTitle">新对话<\/strong><\/div><span class="status disconnected" id="status"/);
    expect(html.match(/id="status"/g)).toHaveLength(1);
  });
  it("tightens only iOS home chrome while retaining hardware safe areas",()=>{
    const css=[...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match=>match[1]).join("\n");
    const start=css.indexOf("@supports (-webkit-touch-callout:none)");
    expect(start).toBeGreaterThan(-1);
    const end=css.indexOf("\n}",start);
    expect(end).toBeGreaterThan(start);
    const overrides=css.slice(start,end+2);
    expect(overrides).toContain('body:is([data-view="list"],[data-view="settings"])');
    expect(overrides).toContain('--mobile-tab-offset:max(6px,env(safe-area-inset-bottom))');
    expect(overrides).toContain('#app[data-view="list"] .session-drawer,#app[data-view="settings"] .session-drawer{padding-top:max(4px,env(safe-area-inset-top))}');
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
  it("keeps a failed creation draft and allows retry",async()=>{
    const h=harness(true);expect(await h.prepareConversation("keep me")).toBe(false);
    expect(h.drafts.input).toBe("keep me");await h.prepareConversation("retry");expect(h.calls).toHaveLength(2);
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
