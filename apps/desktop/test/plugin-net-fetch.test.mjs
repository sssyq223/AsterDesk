import assert from "node:assert/strict";
import test from "node:test";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

async function fixture(t, handler, services = {}, runSource) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "plugin-net-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({schemaVersion:1,id:"net.fixture",name:"Net fixture",version:"0.0.1",main:"main.js",permissions:["net.fetch"],net:{domains:["127.0.0.1"]}}));
  writeFileSync(join(dir, "main.js"), runSource ? runSource(url) : `module.exports={async onLoad(){pi.commands.register({id:"net.fixture.run",title:"Run",async run(){const result=await pi.net.fetch({url:${JSON.stringify(url + '/account')},headers:{Cookie:"account=explicit"},redirect:"error",maxBytes:4096});if(result.finalUrl!==${JSON.stringify(url + "/account")} || result.bodyText!=='{"loggedIn":true}') throw new Error("account response mismatch");}});}};`);
  const runtime = new PluginRuntime({
    hostEntry: new URL("../electron/main/plugin-host-process.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"),
    spawnProcess: ({entry}) => {
      const child = fork(entry, [], {stdio:["ignore","pipe","pipe","ipc"]});
      return {postMessage:m=>child.connected && child.send(m),onMessage:h=>child.on("message",h),onExit:h=>child.on("exit",c=>h(c??0)),kill:()=>child.kill()};
    },
    ...services,
  });
  await runtime.loadFromPath(dir);
  t.after(async () => {await runtime.unload("net.fixture");rmSync(dir,{recursive:true,force:true});});
  return {runtime,url,call:input=>runtime.invokePanelBridge("net.fixture","net.fetch",{url:url+"/account",...input})};
}

test("plugin fetch always omits ambient credentials and bypasses shared cache", async t => {
  const seen=[];
  const original=globalThis.fetch;
  t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async (_url,init)=>{seen.push(init);return new Response("ok");};
  const {call}=await fixture(t,(_req,res)=>res.end());
  await call({headers:{Cookie:"account=explicit"}});
  assert.equal(seen[0].credentials,"omit");
  assert.equal(seen[0].cache,"no-store");
  assert.equal(new Headers(seen[0].headers).get("cookie"),"account=explicit");
});

test("response size aliases enforce the stricter limit through the plugin panel", async t => {
  const {call}=await fixture(t,(_req,res)=>res.end("123456"));
  for (const input of [
    {maxResponseBytes:3},
    {maxBytes:3,maxResponseBytes:10},
    {maxBytes:10,maxResponseBytes:3},
    {responseType:"base64",maxResponseBytes:3},
  ]) await assert.rejects(call(input), e=>e.code==="LIMIT_EXCEEDED");
  assert.equal((await call({maxResponseBytes:6})).bodyText,"123456");
  for (const value of [0,-1,1.5,"3",null,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
    await assert.rejects(call({maxResponseBytes:value}), e=>e.code==="INVALID_ARGUMENT");
    await assert.rejects(call({maxBytes:6,maxResponseBytes:value}), e=>e.code==="INVALID_ARGUMENT");
    await assert.rejects(call({maxBytes:value,maxResponseBytes:6}), e=>e.code==="INVALID_ARGUMENT");
  }
});

test("panel redirect modes refuse or expose redirects without following them", async t => {
  const hits=[];
  const {call,url}=await fixture(t,(req,res)=>{hits.push(req.url);if(req.url==="/account")res.writeHead(302,{location:"/target"}).end();else res.end("target");});
  await assert.rejects(call({redirect:"error"}),e=>e.code==="UNAVAILABLE");
  assert.deepEqual(hits,["/account"]);
  const manual=await call({redirect:"manual"});
  assert.equal(manual.status,302); assert.equal(manual.finalUrl,url+"/account");
  assert.deepEqual(hits,["/account","/account"]);
  const followed=await call({}); assert.equal(followed.bodyText,"target");assert.equal(followed.finalUrl,url+"/target");
});

test("streamed response limit is enforced by the panel bridge", async t => {
  const {call}=await fixture(t,(_req,res)=>{res.write("abcd");res.end("efgh");});
  await assert.rejects(call({maxBytes:7}),e=>e.code==="LIMIT_EXCEEDED");
  assert.equal((await call({maxBytes:8})).bodyText,"abcdefgh");
});

test("cross-origin redirects permanently remove explicit credentials", async t => {
  const received=[];
  let target;
  const a=await fixture(t,(req,res)=>{received.push({side:"a",path:req.url,cookie:req.headers.cookie,auth:req.headers.authorization,proxy:req.headers["proxy-authorization"]});if(req.url==="/account")res.writeHead(302,{location:target.url+"/return"}).end();else res.end("done");});
  target=await fixture(t,(req,res)=>{received.push({side:"b",cookie:req.headers.cookie,auth:req.headers.authorization,proxy:req.headers["proxy-authorization"]});res.writeHead(302,{location:a.url+"/done"}).end();});
  const result=await a.call({headers:{cOoKiE:"account=explicit",AUTHORIZATION:"Bearer fake", "Proxy-Authorization":"Basic fake"}});
  assert.equal(result.bodyText,"done");
  assert.equal(received[0].cookie,"account=explicit");
  for(const entry of received.slice(1)){assert.equal(entry.cookie,undefined);assert.equal(entry.auth,undefined);assert.equal(entry.proxy,undefined);}
});

test("redirect methods follow HTTP semantics and preserve 307 bodies", async t => {
  const received=[];
  const {call}=await fixture(t,(req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{received.push({method:req.method,body,type:req.headers["content-type"]});if(req.url==="/account")res.writeHead(303,{location:"/target"}).end();else res.end("ok");});});
  await call({method:"POST",body:"payload",headers:{"content-type":"text/plain"}});
  assert.deepEqual(received[1],{method:"GET",body:"",type:undefined});
});

test("invalid policies and credentialed URLs fail before transport", async t => {
  let hits=0;const {call,url}=await fixture(t,(_req,res)=>{hits++;res.end("ok");});
  for(const input of [{redirect:"invalid"},{maxBytes:0},{maxBytes:1.5},{timeoutMs:-1},{url:url.replace("://","://user:password@")}]) {
    await assert.rejects(call(input),e=>e.code==="INVALID_ARGUMENT");
  }
  assert.equal(hits,0);
});

test("real child plugin uses the same bounded account-request path", async t => {
  const {runtime,url}=await fixture(t,(req,res)=>{assert.equal(req.headers.cookie,"account=explicit");res.end('{"loggedIn":true}');});
  await runtime.getCommands().find(command=>command.id==="net.fixture.run").run();
  assert.ok(url.startsWith("http://127.0.0.1:"));
});

test("real child plugin forwards response size aliases without dropping either limit", async t => {
  const {runtime}=await fixture(t,(_req,res)=>res.end("123456"),{},url=>
    'module.exports={async onLoad(){pi.commands.register({id:"net.fixture.aliases",title:"Aliases",async run(){'+
    'const url='+JSON.stringify(url+'/account')+';'+
    'for(const input of [{maxResponseBytes:3},{maxBytes:3,maxResponseBytes:10},{maxBytes:10,maxResponseBytes:3},{responseType:"base64",maxResponseBytes:3}]){'+
    'let rejected=false;try{await pi.net.fetch({url,...input})}catch(error){if(error.code!=="LIMIT_EXCEEDED")throw error;rejected=true}if(!rejected)throw Error("response limit ignored");}'+
    'const result=await pi.net.fetch({url,maxResponseBytes:6});if(result.bodyText!=="123456")throw Error("exact limit rejected");'+
    '}});}};');
  await runtime.getCommands().find(command=>command.id==="net.fixture.aliases").run();
});


const binaryBytes = Buffer.from([0,128,255,195,40,10,13]);
const binaryBase64 = binaryBytes.toString("base64");
const invalidBinaryInputs = [{body:"",bodyBase64:""},{bodyBase64:null},{bodyBase64:123},{bodyBase64:"Zh=="},{bodyBase64:"__8="},{responseType:"invalid"},{responseType:null}];

test("panel binary upload/download preserves bytes and metadata-only audit", async t => {
  const audits=[];
  const {call}=await fixture(t,(req,res)=>{
    const chunks=[];req.on("data",c=>chunks.push(c));req.on("end",()=>{
      assert.deepEqual(Buffer.concat(chunks),binaryBytes);
      assert.equal(req.headers["content-type"],"application/octet-stream");
      res.writeHead(429,{"retry-after":"3","content-type":"application/octet-stream"});
      res.write(binaryBytes.subarray(0,2));res.end(binaryBytes.subarray(2));
    });
  },{audit:entry=>audits.push(entry)});
  const result=await call({method:"POST",bodyBase64:binaryBase64,responseType:"base64",maxBytes:7,headers:{"content-type":"application/octet-stream",Cookie:"private-test-cookie"}});
  assert.equal(result.status,429);assert.equal(result.bodyText,"");assert.equal(result.bodyBase64,binaryBase64);
  assert.equal(result.byteLength,binaryBytes.length);
  assert.equal(result.contentType,"application/octet-stream");
  const entries=audits.filter(e=>e.api==="net.fetch");
  assert.equal(entries.length,1);assert.equal(entries[0].status,429);assert.equal(entries[0].retryAfter,"3");
  const encoded=JSON.stringify(entries);
  for(const secret of [binaryBase64,"private-test-cookie","bodyText","bodyBase64"]) assert.equal(encoded.includes(secret),false);
});

test("panel rejects invalid binary input before sending and applies byte limits", async t => {
  let hits=0;
  const {call}=await fixture(t,(_req,res)=>{hits++;res.end(binaryBytes)});
  for(const input of invalidBinaryInputs) await assert.rejects(call(input),e=>e.code==="INVALID_ARGUMENT");
  assert.equal(hits,0);
  await assert.rejects(call({responseType:"base64",maxBytes:6}),e=>e.code==="LIMIT_EXCEEDED");
  assert.equal((await call({responseType:"base64",maxBytes:7})).bodyBase64,binaryBase64);
});

test("real child plugin forwards binary fields and host rejects malformed input", async t => {
  let hits=0;
  const {runtime}=await fixture(t,(req,res)=>{
    hits++;const chunks=[];req.on("data",c=>chunks.push(c));req.on("end",()=>{
      assert.deepEqual(Buffer.concat(chunks),binaryBytes);res.end(binaryBytes);
    });
  },{},url=>
    'module.exports={async onLoad(){pi.commands.register({id:"net.fixture.binary",title:"Binary",async run(){'+
    'const url='+JSON.stringify(url+'/binary')+';'+
    'for(const input of '+JSON.stringify(invalidBinaryInputs)+'){let rejected=false;try{await pi.net.fetch({url,...input})}catch(error){if(error.code!=="INVALID_ARGUMENT")throw error;rejected=true}if(!rejected)throw Error("invalid input sent");}'+
    'const result=await pi.net.fetch({url,method:"POST",bodyBase64:'+JSON.stringify(binaryBase64)+',responseType:"base64",maxBytes:7});'+
    'if(result.bodyText!==""||result.bodyBase64!=='+JSON.stringify(binaryBase64)+')throw Error("binary result mismatch");'+
    '}});}};');
  await runtime.getCommands().find(command=>command.id==="net.fixture.binary").run();
  assert.equal(hits,1);
});
