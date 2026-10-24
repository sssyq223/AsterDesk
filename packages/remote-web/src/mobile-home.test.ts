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
});
