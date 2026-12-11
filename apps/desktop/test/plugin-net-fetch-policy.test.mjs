import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { fetchPluginNetwork } = await import("../electron/main/plugin-net-fetch.ts");
const url = "https://example.test/start";
const allow = () => {};

test("HTTPS downgrade and URL credentials never reach a second hop", async () => {
  for (const location of ["http://example.test/end", "https://user:secret@example.test/end"]) {
    let hits = 0;
    await assert.rejects(fetchPluginNetwork({url},allow,async()=>{hits++;return new Response(null,{status:302,headers:{location}});}),e=>["PERMISSION_DENIED","INVALID_ARGUMENT"].includes(e.code));
    assert.equal(hits,1);
  }
});

test("five redirects succeed, a sixth is refused, and discarded bodies are cancelled", async () => {
  for (const count of [5,6]) {
    let hits=0,cancelled=0;
    const result=fetchPluginNetwork({url},allow,async()=>{
      const redirect=hits++<count;
      return new Response(redirect?new ReadableStream({cancel(){cancelled++;}}):"done",{status:redirect?302:200,headers:redirect?{location:"/hop"+hits}:{}});
    });
    if(count===5)assert.equal((await result).bodyText,"done");
    else await assert.rejects(result,e=>e.code==="UNAVAILABLE");
    assert.equal(hits,6);assert.equal(cancelled,count);
  }
});

test("301/302 POST and 303 PUT become GET while 307/308 retain the body", async () => {
  for(const status of [301,302,303,307,308]) {
    const requests=[];
    await fetchPluginNetwork({url,method:status===303?"PUT":"POST",body:"value",headers:{"content-type":"text/plain"}},allow,async(_url,init)=>{
      requests.push(init);return requests.length===1?new Response(null,{status,headers:{location:"/end"}}):new Response("done");
    });
    const retained=status>=307;
    assert.equal(requests[1].method,retained?"POST":"GET");
    assert.equal(requests[1].body,retained?"value":undefined);
    assert.equal(requests[1].headers.get("content-type"),retained?"text/plain":null);
  }
});

test("304 with Location is not followed; upstream errors and retry headers remain data", async () => {
  for(const status of [304,401,403,429,503]) {
    let hits=0;
    const result=await fetchPluginNetwork({url},allow,async()=>{hits++;return new Response(status===304?null:"upstream",{status,headers:{location:"/other","retry-after":"2"}});});
    assert.equal(hits,1);assert.equal(result.status,status);assert.equal(result.headers["retry-after"],"2");
  }
});

test("UTF-8 split chunks are decoded once and limits count bytes, not characters", async () => {
  const bytes=new TextEncoder().encode("中");
  let cancelled=0;
  const transport=async()=>new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,1));c.enqueue(bytes.slice(1));c.close();},cancel(){cancelled++;}}));
  assert.equal((await fetchPluginNetwork({url,maxBytes:3},allow,transport)).bodyText,"中");
  await assert.rejects(fetchPluginNetwork({url,maxBytes:2},allow,transport),e=>e.code==="LIMIT_EXCEEDED");
  // A live stream is explicitly cancelled when its budget is exceeded.
  await assert.rejects(fetchPluginNetwork({url,maxBytes:2},allow,async()=>new Response(new ReadableStream({start(c){c.enqueue(bytes);},cancel(){cancelled++;}}))),e=>e.code==="LIMIT_EXCEEDED");
  assert.equal(cancelled,1);
});

test("deadline covers stalled body and cancels the stream", async () => {
  let cancelled=false;
  await assert.rejects(fetchPluginNetwork({url,timeoutMs:25},allow,async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}))),e=>e.code==="UNAVAILABLE");
  assert.equal(cancelled,true);
});

test("deadline aborts stalled transport and drains its late rejection", async () => {
  let signal;
  let reject;
  const pending=fetchPluginNetwork({url,timeoutMs:25},allow,async(_url,init)=>{signal=init.signal;return new Promise((_r,j)=>{reject=j;});});
  await assert.rejects(pending,e=>e.code==="UNAVAILABLE");
  assert.equal(signal.aborted,true);
  reject(new Error("late synthetic failure"));
});

test("policy checks precede every injected transport hop", async () => {
  const allowed=[];let hits=0;
  await assert.rejects(fetchPluginNetwork({url},candidate=>{allowed.push(candidate);if(candidate.includes("other.test"))throw Object.assign(new Error("denied"),{code:"PERMISSION_DENIED"});},async()=>{hits++;return new Response(null,{status:302,headers:{location:"https://other.test/"}});}),e=>e.code==="PERMISSION_DENIED");
  assert.equal(hits,1);assert.equal(allowed.length,2);
});


test("error policy rejects locationless redirect statuses", async () => {
  for (const headers of [{}, {location:""}]) {
    await assert.rejects(fetchPluginNetwork({url,redirect:"error"},allow,async()=>new Response(null,{status:302,headers})),e=>e.code==="UNAVAILABLE");
    assert.equal((await fetchPluginNetwork({url,redirect:"manual"},allow,async()=>new Response(null,{status:302,headers}))).status,302);
  }
});

test("extension HTTP method tokens retain their original case", async () => {
  for(const method of ["myVerb","patch","post"]) {
    let actual;
    await fetchPluginNetwork({url,method},allow,async(_url,init)=>{actual=init.method;return new Response("ok");});
    assert.equal(actual,method==="post"?"POST":method);
  }
});
