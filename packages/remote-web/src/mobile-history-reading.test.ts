import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";

const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
const start = source.indexOf("function applyHistoryTurns(");
const end = source.indexOf("const submittedPrompts=", start);

function fixture({ anchor = true, native = false } = {}) {
  let finish!: (page: unknown) => void;
  const request = new Promise(resolve => { finish = resolve; });
  const api = new Function("request", "hasAnchor", "native", `
    let currentSession='s',sessionSelection=1,ws={},hasMoreHistory=true,loadingHistory=false;
    let oldestItemId='read',historyCursor='page',historyTurns=new Map(),historyPaging={error:false,nextAutoAt:0,readingRevision:0};
    let transcript=new Map([['read',{id:'read',role:'assistant',text:'reading'}]]);
    let top=400,prefix=0,tail=0,spinner=0;const frames=[];
    const root={get scrollTop(){return top},get scrollHeight(){return 1600+prefix+tail+spinner},scrollBy:(_x,y)=>{top+=y}};
    const row={dataset:{messageId:'read'},getBoundingClientRect:()=>({top:500+prefix+spinner-top,bottom:700+prefix+spinner-top})};
    const document={querySelectorAll:()=>hasAnchor?[row]:[]};
    const $=()=>({getBoundingClientRect:()=>({bottom:80})});
    const scrollRoot=()=>root,requestAnimationFrame=fn=>frames.push(fn);
    const normalizeMessage=item=>item,normalizeItem=item=>item,storableMessage=()=>true;
    const renderTranscript=()=>{const before=prefix+spinner;spinner=loadingHistory?40:0;prefix=transcript.has('older')?300:0;if(native)top+=prefix+spinner-before};
    const call=()=>request;
    ${source.slice(start, end)}
    return {load:loadOlderHistory,read:()=>({top,rowTop:row.getBoundingClientRect().top,error:historyPaging.error}),
      move:delta=>{top+=delta;historyPaging.readingRevision++},grow:delta=>{tail+=delta},
      switchSession:()=>{currentSession='other';sessionSelection++},
      flush:()=>{while(frames.length)frames.shift()()}};
  `)(request, anchor, native);
  return { api, finish: () => finish({ items: [{ id: "older", role: "assistant", text: "older" }], hasMore: false }) };
}

describe("mobile history reading position through the shipped loader", () => {
  it("keeps the visible message fixed while the loading header appears and disappears", async () => {
    const { api, finish } = fixture();
    const before = api.read().rowTop;
    const pending = api.load();
    expect(api.read().rowTop).toBe(before);
    api.flush();
    finish(); await pending; api.flush();
    expect(api.read().rowTop).toBe(before);
  });

  it("anchors the current reading position, not the position at request start", async () => {
    const { api, finish } = fixture();
    const pending = api.load(); api.flush();
    api.move(60); const reading = api.read().rowTop;
    finish(); await pending; api.flush();
    expect(api.read().rowTop).toBe(reading);
  });

  it("does not count streamed tail growth as prepended history when no row is available", async () => {
    const { api, finish } = fixture({ anchor: false });
    const pending = api.load(); api.flush();
    api.grow(1000); api.move(60); const top = api.read().top;
    finish(); await pending; api.flush();
    expect(api.read().top - top).toBe(260);
  });

  it("does not override a user gesture between the commit and next animation frame", async () => {
    const { api, finish } = fixture();
    const pending = api.load(); api.flush(); finish(); await pending;
    api.move(60); const top = api.read().top;
    api.flush();
    expect(api.read().top).toBe(top);
  });

  it("does not double-compensate the browser's native scroll anchoring", async () => {
    const { api, finish } = fixture({ native: true });
    const before = api.read().rowTop;
    const pending = api.load(); api.flush(); finish(); await pending; api.flush();
    expect(api.read().rowTop).toBe(before);
  });

  it("does not double-compensate native anchoring when no message row is available", async () => {
    const { api, finish } = fixture({ anchor: false, native: true });
    const before = api.read().top;
    const pending = api.load(); api.flush(); finish(); await pending; api.flush();
    expect(api.read().top - before).toBe(300);
  });

  it("does not apply a scheduled correction after switching sessions", async () => {
    const { api, finish } = fixture();
    const pending = api.load(); api.flush(); finish(); await pending;
    api.switchSession(); api.move(60); const top = api.read().top; api.flush();
    expect(api.read().top).toBe(top);
  });
});
