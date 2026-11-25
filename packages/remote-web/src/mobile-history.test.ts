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
      const document={documentElement:{scrollHeight:100}},window={scrollBy(){}},renderTranscript=()=>{},normalizeItem=item=>item,normalizeMessage=item=>item,storableMessage=()=>true,requestAnimationFrame=callback=>callback();
      const toasts=[];const showToast=error=>toasts.push(error);
      ${section('function applyHistoryTurns(', 'const submittedPrompts=')}
      return {loadOlderHistory,switch(){currentSession='other';sessionSelection++;transcript=new Map([['other',{id:'other'}]])},state(){return {items:[...transcript.values()],historyCursor,hasMoreHistory,loadingHistory,toasts,headers:[...historyTurns.values()]}}};`)(call);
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
    await stalled.loadOlderHistory(); expect(stalled.state().toasts).toEqual(["历史消息分页未前进，请重试"]);
    let finish!: (value: unknown) => void;
    const late = loader(async () => new Promise(resolve => { finish = resolve; }));
    const loading = late.loadOlderHistory(); late.switch(); finish({ items: [user], hasMore: false, historyTurns: [header] }); await loading;
    expect(late.state().items).toEqual([{ id: "other" }]); expect(late.state().headers).toEqual([]);
  });
});
