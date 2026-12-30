import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { fetchPluginNetwork } = await import("../electron/main/plugin-net-fetch.ts");
const url = "https://example.test/binary";
const allow = () => {};
const bytes = Buffer.from([0, 128, 255, 195, 40, 10, 13]);
const base64 = bytes.toString("base64");

test("base64 requests and streamed responses preserve non-UTF8 bytes", async () => {
  let calls = 0;
  const result = await fetchPluginNetwork({ url, method: "POST", bodyBase64: base64, responseType: "base64", maxBytes: bytes.length }, allow, async (_, init) => {
    calls++;
    assert.deepEqual(Buffer.from(init.body), bytes);
    assert.equal(init.credentials, "omit"); assert.equal(init.cache, "no-store");
    return new Response(new ReadableStream({ start(c) {
      c.enqueue(bytes.subarray(0, 2)); c.enqueue(bytes.subarray(2, 4)); c.enqueue(bytes.subarray(4)); c.close();
    } }));
  });
  assert.equal(calls, 1); assert.equal(result.bodyBase64, base64);
  assert.equal(result.bodyText, ""); assert.equal(result.finalUrl, url);
});

test("empty binary bodies and null response streams have explicit empty base64", async () => {
  const result = await fetchPluginNetwork({url, method: "POST", bodyBase64: "", responseType: "base64"}, allow, async (_, init) => {
    assert.equal(Buffer.from(init.body).length, 0);
    return new Response(null, {status: 204});
  });
  assert.equal(result.bodyBase64, ""); assert.equal(result.bodyText, "");
  assert.equal(result.byteLength, 0);
  assert.equal(result.contentType, "application/octet-stream");
});

test("binary metadata uses the received bytes and media type, not the declared length", async () => {
  const response = () => new Response(bytes, { headers: { "content-type": "image/png", "content-length": "999" } });
  const binary = await fetchPluginNetwork({ url, responseType: "base64" }, allow, async () => response());
  assert.equal(binary.contentType, "image/png");
  assert.equal(binary.byteLength, bytes.length);
  const text = await fetchPluginNetwork({ url }, allow, async () => response());
  assert.equal("contentType" in text, false);
  assert.equal("byteLength" in text, false);
});

test("text mode stays the default including split UTF8 and empty bodies", async () => {
  const raw = Buffer.from("hello 世界");
  const result = await fetchPluginNetwork({url, body: ""}, allow, async (_, init) => {
    assert.equal(init.body, "");
    return new Response(new ReadableStream({start(c) {c.enqueue(raw.subarray(0, 7)); c.enqueue(raw.subarray(7)); c.close();}}));
  });
  assert.equal(result.bodyText, "hello 世界"); assert.equal(Object.hasOwn(result, "bodyBase64"), false);
  assert.equal((await fetchPluginNetwork({url, responseType:"text"}, allow, async()=>new Response(null))).bodyText, "");
});

test("malformed, noncanonical and ambiguous binary inputs fail before network", async () => {
  let calls = 0;
  const transport = async () => { calls++; return new Response(); };
  for (const input of [
    {bodyBase64:"!"}, {bodyBase64:"Zg"}, {bodyBase64:"Zh=="}, {bodyBase64:"Z g=="},
    {bodyBase64:"Zg==\n"}, {bodyBase64:"__8="}, {bodyBase64:3}, {bodyBase64:null},
    {body:"",bodyBase64:""}, {body:3}, {responseType:"binary"}, {responseType:3},
  ]) await assert.rejects(fetchPluginNetwork({url,...input},allow,transport), e=>e.code==="INVALID_ARGUMENT");
  assert.equal(calls, 0);
});

test("binary response limit counts decoded bytes and cancels excess stream", async () => {
  let cancelled = 0;
  await assert.rejects(fetchPluginNetwork({url,responseType:"base64",maxBytes:bytes.length-1},allow,async()=>new Response(new ReadableStream({start(c){c.enqueue(bytes)},cancel(){cancelled++}}))),e=>e.code==="LIMIT_EXCEEDED");
  assert.equal(cancelled,1);
});

test("binary streams remain subject to deadline and cleanup", async () => {
  let cancelled=0;
  await assert.rejects(fetchPluginNetwork({url,responseType:"base64",timeoutMs:10},allow,async()=>new Response(new ReadableStream({cancel(){cancelled++}}))),e=>e.code==="UNAVAILABLE");
  assert.equal(cancelled,1);
});

test("307 retains binary payload, 303 drops it, and each hop is authorized", async () => {
  for (const status of [303,307]) {
    let calls=0;const authorized=[];
    await fetchPluginNetwork({url,method:"POST",bodyBase64:base64,responseType:"base64",headers:{"content-type":"application/octet-stream",cookie:"private"}},u=>authorized.push(u),async(_,init)=>{
      if(calls++===0) {assert.deepEqual(Buffer.from(init.body),bytes);return new Response(null,{status,headers:{location:"https://other.test/end"}})}
      assert.equal(init.headers.get("cookie"),null);
      if(status===307) {assert.equal(init.method,"POST");assert.deepEqual(Buffer.from(init.body),bytes)}
      else {assert.equal(init.method,"GET");assert.equal(init.body,undefined);assert.equal(init.headers.get("content-type"),null)}
      return new Response(bytes);
    });
    assert.equal(authorized.length,2);
  }
});

test("binary mode does not weaken domain checks or manual/error redirects", async () => {
  let calls=0;
  await assert.rejects(fetchPluginNetwork({url,responseType:"base64"},()=>{throw Error("denied")},async()=>{calls++;return new Response(bytes)}),/denied/);
  assert.equal(calls,0);
  const result=await fetchPluginNetwork({url,responseType:"base64",redirect:"manual"},allow,async()=>new Response(bytes,{status:302,headers:{location:"https://denied.test"}}));
  assert.equal(result.status,302);assert.equal(result.bodyBase64,base64);
  await assert.rejects(fetchPluginNetwork({url,responseType:"base64",redirect:"error"},allow,async()=>new Response(bytes,{status:302,headers:{location:"https://denied.test"}})),e=>e.code==="UNAVAILABLE");
});


test("binary request ceiling is checked before transport and large valid payloads avoid regex recursion", async () => {
  const maximum=16*1024*1024;
  const payload=Buffer.alloc(maximum,255);
  let calls=0;
  const transport=async(_,init)=>{calls++;assert.equal(init.body.byteLength,maximum);return new Response(null)};
  await fetchPluginNetwork({url,method:"POST",bodyBase64:payload.toString("base64")},allow,transport);
  for(const size of [maximum+1,maximum+3]) {
    await assert.rejects(fetchPluginNetwork({url,bodyBase64:Buffer.alloc(size).toString("base64")},allow,transport),e=>e.code==="LIMIT_EXCEEDED");
  }
  assert.equal(calls,1);
});

test("binary response ceiling applies by default and cannot be raised", async () => {
  const oversized=new Uint8Array(16*1024*1024+1);
  for(const maxBytes of [undefined,32*1024*1024]) {
    let cancelled=false;
    await assert.rejects(fetchPluginNetwork({url,responseType:"base64",maxBytes},allow,async()=>new Response(new ReadableStream({start(c){c.enqueue(oversized)},cancel(){cancelled=true}}))),e=>e.code==="LIMIT_EXCEEDED");
    assert.equal(cancelled,true);
  }
});


test("binary response accepts exactly 16 MiB with default and explicit limits", async () => {
  const payload = Buffer.alloc(16 * 1024 * 1024, 255);
  for (const maxBytes of [undefined, payload.length]) {
    const result = await fetchPluginNetwork({url, responseType:"base64", maxBytes}, allow, async () => new Response(payload));
    assert.equal(result.bodyText, "");
    assert.equal(result.bodyBase64, payload.toString("base64"));
  }
});
