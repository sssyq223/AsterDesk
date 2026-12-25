import { describe, expect, it } from "vitest";
import { groupHistoryTurns } from "../browser/history";
import { mobileClientHtml } from "./mobile-client";
const script = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string): string {
 const a = script.indexOf(start), b = script.indexOf(end, a + start.length);
 if (a < 0 || b < 0) throw new Error("Missing history function boundary");
 return script.slice(a, b);
}
const user = { id: "u", role: "user", turnId: "turn" };
const header = { turnId: "turn", request: user, partialBefore: true, partialAfter: false };
describe("bounded mobile history", () => {
  it("keeps queued live IDs and persisted IDs in one request group", () => {
    const request={id:"u",role:"user",turnId:"queued-live"};
    const values=[request,{id:"commentary",role:"assistant",turnId:"persisted"},{id:"tool",role:"tool",turnId:"queued-live",toolCallId:"tool"},{id:"final",role:"assistant",turnId:"queued-live"}];
    const groups=groupHistoryTurns(values,[{turnId:"persisted",request:{...request,turnId:"persisted"},partialBefore:false,partialAfter:false,steps:20}]);
    expect(groups).toHaveLength(1);
    expect(groups[0].request?.id).toBe("u");
    expect(groups[0].responses.map(row=>row.id)).toEqual(["commentary","tool","final"]);
    expect(groups[0].history?.steps).toBe(20);
  });
  it("retains persisted ownership across history, live updates and recovery", () => {
    const merge=new Function(`const storableMessage=m=>!!m;${section("function messageOrderTime(","function upsertMessage(")}return mergeTranscriptHistory;`)();
    const history=[{id:"u",role:"user",turnId:"persisted"},{id:"commentary",role:"assistant",turnId:"persisted"}];
    let rows=merge(history,[{id:"commentary",role:"assistant",turnId:"queued-live"},{id:"final",role:"assistant",turnId:"queued-live"}],false);
    expect(rows.get("commentary")).toMatchObject({turnId:"queued-live",historyTurnId:"persisted"});
    expect(groupHistoryTurns([...rows.values()])).toHaveLength(1);
    rows=merge([...rows.values()],[{id:"tool",role:"tool",turnId:"queued-live"}],false,false);
    expect(rows.get("final").historyTurnId).toBeUndefined();
    expect(groupHistoryTurns([...rows.values()])).toHaveLength(1);
    const recovered=merge(history,[{id:"commentary",role:"assistant",turnId:"queued-live"}],false);
    rows=merge([...rows.values()],[...recovered.values()],false,false);
    const groups=groupHistoryTurns([...rows.values()]);
    expect(groups).toHaveLength(1);
    expect(groups[0].responses.map(row=>row.id)).toEqual(["commentary","final","tool"]);
    expect(rows.size).toBe(4);
  });
  it("keeps the live turn identity when recovery has no overlapping active item", () => {
    const merge=new Function(`const storableMessage=m=>!!m;${section("function messageOrderTime(","function upsertMessage(")}return mergeTranscriptHistory;`)();
    const request={id:"request",role:"user",turnId:"live-turn",text:"start"};
    const guide={id:"guide",role:"user",turnId:"live-turn",steering:true,text:"keep the conversation unchanged"};
    let rows=new Map([request,{id:"reply",role:"assistant",turnId:"live-turn",text:"understood"},guide].map(row=>[row.id,row]));
    const persisted=[...rows.values()].map(row=>({...row,turnId:"persisted-turn"}));
    for(let cycle=0;cycle<3;cycle++){
      const restored=merge(persisted,[],false);
      rows=merge([...rows.values()],[...restored.values()],false,false);
      rows=merge([...rows.values()],[{id:"tool-"+cycle,role:"tool",turnId:"live-turn",toolCallId:"tool-"+cycle}],false,false);
      const groups=groupHistoryTurns([...rows.values()],[{turnId:"persisted-turn",request:{...request,turnId:"persisted-turn"},partialBefore:false,partialAfter:false}]);
      expect(groups).toHaveLength(1);
      expect(groups[0].request?.id).toBe("request");
      expect(groups[0].responses.map(row=>row.id)).toContain("guide");
      expect(groups[0].responses.filter(row=>row.role==="tool")).toHaveLength(cycle+1);
    }
  });
  it("does not merge two real requests that happen to have the same text", () => {
    const values=[{id:"u1",role:"user",turnId:"live-1",text:"继续"},{id:"a1",role:"assistant",turnId:"db-1"},{id:"u2",role:"user",turnId:"live-2",text:"继续"},{id:"a2",role:"assistant",turnId:"db-2"}];
    const headers=[{turnId:"db-1",request:{...values[0],turnId:"db-1"},partialBefore:false,partialAfter:false},{turnId:"db-2",request:{...values[2],turnId:"db-2"},partialBefore:false,partialAfter:false}];
    const groups=groupHistoryTurns(values,headers);
    expect(groups.map(group=>group.request?.id)).toEqual(["u1","u2"]);
    expect(groups.map(group=>group.responses.map(row=>row.id))).toEqual([["a1"],["a2"]]);
  });
  it("keeps a partial turn without automatically fetching its prefix", async () => {
    const calls: unknown[] = [];
    const complete = new Function("call", section("async function completeHistoryTurn(", "async function loadOlderHistory(") + "return completeHistoryTurn;")((...args: unknown[]) => calls.push(args));
    const page = { items: [{ id: "tail", role: "assistant", turnId: "turn" }], hasMore: true, nextCursor: "opaque", historyTurns: [header] };
    expect(await complete(page, "s", () => true)).toEqual(page);
    expect(calls).toEqual([]);
    expect(await complete(page, "s", () => false)).toBeNull();
  });
  it("shows the user anchor once and joins older items into the same turn", () => {
    const tail = { id: "tail", role: "assistant", turnId: "turn" };
    const groups = groupHistoryTurns([tail], [header]);
    expect(groups).toHaveLength(1); expect(groups[0].request).toEqual(user);
    const joined = groupHistoryTurns([user, { id: "tool", role: "tool", turnId: "turn" }, tail], [{ ...header, partialBefore: false }]);
    expect(joined).toHaveLength(1); expect(joined[0].responses.map(message => message.id)).toEqual(["tool", "tail"]);
    expect(joined[0].history?.partialBefore).toBe(false);
  });
  it("keeps steering, system notices, queued prompts and nested user requests out of turn boundaries", () => {
    const messages = [user, { id: "tool", role: "tool", toolCallId: "call", turnId: "turn" }, { id: "notice", role: "system", turnId: "turn" }, { id: "steer", role: "user", steering: true, turnId: "turn" }, { id: "child", role: "user", parentToolCallId: "call", turnId: "child-turn" }, { id: "queued", role: "user", status: "queued" }];
    const groups = groupHistoryTurns(messages, [header]);
    expect(groups).toHaveLength(1); expect(groups[0].request?.id).toBe("u");
    expect(groups[0].responses.map(message => message.id)).toEqual(["tool", "notice", "steer", "child"]);
  });
  it("does not attach another turn's tail to the preceding loaded turn", () => {
    const second = { turnId: "second", request: { id: "u2", role: "user" }, partialBefore: true, partialAfter: false };
    const groups = groupHistoryTurns([user, { id: "a2", role: "assistant", turnId: "second" }], [header, second]);
    expect(groups.map(group => group.request?.id)).toEqual(["u", "u2"]);
  });
  it("keeps explicit turn ownership separate when its request header is unavailable", () => {
    const groups = groupHistoryTurns([user, { id: "a2", role: "assistant", turnId: "second" }]);
    expect(groups).toHaveLength(2);
    expect(groups[0].request?.id).toBe("u");
    expect(groups[0].responses).toEqual([]);
    expect(groups[1].request).toBeNull();
    expect(groups[1].responses.map(message => message.id)).toEqual(["a2"]);
  });
  function loader(call: (method: string, params: any) => Promise<any>) {
    return new Function("call", `
      let currentSession='s',sessionSelection=1,ws={},hasMoreHistory=true,loadingHistory=false,oldestItemId='tail',historyCursor='page-1',historyTurns=new Map(),transcript=new Map([['tail',{id:'tail',role:'assistant',text:'new'}]]);
      let historyPaging={error:false,nextAutoAt:0},manualTranscriptScroll=true,now=0;const Date={now:()=>now},$=()=>({classList:{contains:()=>true}});
      const scrolls=[],document={documentElement:{scrollHeight:100}},scrollRoot=()=>({scrollHeight:100,scrollBy:(x,y)=>scrolls.push(y)}),renderTranscript=()=>{},normalizeItem=item=>item,normalizeMessage=item=>item,storableMessage=()=>true,requestAnimationFrame=callback=>callback();
      ${section('function maybeLoadOlderHistory(', "scrollRoot().addEventListener('scroll'")}
      ${section('function applyHistoryTurns(', 'const submittedPrompts=')}
      return {loadOlderHistory,auto(top,up){historyPaging.inputUntil=now+1500;return maybeLoadOlderHistory(top,up)},programmatic:maybeLoadOlderHistory,advance(ms){now+=ms},manual(value){manualTranscriptScroll=value},switch(){currentSession='other';sessionSelection++;historyPaging={error:false,nextAutoAt:0};transcript=new Map([['other',{id:'other'}]])},state(){return {items:[...transcript.values()],historyCursor,hasMoreHistory,loadingHistory,error:historyPaging.error,scrolls,headers:[...historyTurns.values()]}}};`)(call);
  }
  it("uses the server cursor, progresses through empty pages, and preserves newer duplicate content", async () => {
    const requests: any[] = [], pages = [
      { items: [], hasMore: true, nextCursor: "page-2", historyTurns: [header] },
      { items: [user, { id: "tail", role: "assistant", text: "old" }], hasMore: false, historyTurns: [{ ...header, partialBefore: false }] },
    ];
    const api = loader(async (_method, params) => { requests.push(params); return pages.shift(); });
    await api.loadOlderHistory(); expect(api.state().historyCursor).toBe("page-2"); expect(api.state().hasMoreHistory).toBe(true);
    await api.loadOlderHistory();
    expect(requests.map(request => request.beforeCursor)).toEqual(["page-1", "page-2"]);
    expect(api.state().items.map((message: any) => message.id)).toEqual(["u", "tail"]);
    expect(api.state().items[1].text).toBe("new");
    expect(api.state().headers[0].partialBefore).toBe(false);
    expect(api.state().hasMoreHistory).toBe(false);
  });
  it("rejects an unchanging server cursor and ignores a late page after session switch", async () => {
    const stalled = loader(async () => ({ items: [], hasMore: true, nextCursor: "page-1" }));
    await stalled.loadOlderHistory(); expect(stalled.state().error).toBe(true); expect(stalled.state().scrolls).toEqual([]);
    let finish!: (value: unknown) => void;
    const late = loader(async () => new Promise(resolve => { finish = resolve; }));
    const loading = late.loadOlderHistory(); late.switch(); finish({ items: [user], hasMore: false, historyTurns: [header] }); await loading;
    expect(late.state().items).toEqual([{ id: "other" }]); expect(late.state().headers).toEqual([]);
  });
  it("allows the next distinct pull immediately after a successful prepend", async () => {
    let calls=0;
    const api=loader(async()=>({items:[],hasMore:true,nextCursor:'page-'+(++calls+1)}));
    await api.auto(0,true);
    await api.auto(0,true);
    expect(calls).toBe(2);
  });
  it("loads one page only on upward user scrolling near the top", async () => {
    let calls=0;
    const api=loader(async()=>({items:[],hasMore:true,nextCursor:'page-'+(++calls+1)}));
    api.manual(false); await api.auto(100,true); expect(calls).toBe(0);
    api.manual(true); await api.auto(801,true); await api.auto(100,false); expect(calls).toBe(0);
    await api.auto(800,true); expect(calls).toBe(1);
    api.advance(2001); await api.programmatic(800,true); expect(calls).toBe(1);
    await api.auto(0,true); expect(calls).toBe(2);
  });
  it("retries automatic requests after the failure cooldown without a manual button", async () => {
    let calls=0;
    const api=loader(async()=>{if(++calls===1)throw Error('offline');return {items:[],hasMore:false}});
    await api.loadOlderHistory(); expect(api.state().error).toBe(true);
    api.advance(1000); await api.auto(0,true); expect(calls).toBe(1);
    api.advance(1001); await api.auto(0,true); expect(calls).toBe(2); expect(api.state().error).toBe(false);
  });
  it("does not start a second page while one is pending", async () => {
    let finish!: (page: unknown)=>void,calls=0;
    const api=loader(async()=>{calls++;return new Promise(resolve=>{finish=resolve})});
    const pending=api.loadOlderHistory(); api.advance(3000); await api.auto(0,true);
    expect(calls).toBe(1);finish({items:[],hasMore:true,nextCursor:'page-2'});await pending;
    expect(calls).toBe(1);
  });
});
