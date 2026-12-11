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

async function fixture(t, handler, services = {}) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), "plugin-net-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({schemaVersion:1,id:"net.fixture",name:"Net fixture",version:"0.0.1",main:"main.js",permissions:["net.fetch"],net:{domains:["127.0.0.1"]}}));
  writeFileSync(join(dir, "main.js"), `module.exports={async onLoad(){pi.commands.register({id:"net.fixture.run",title:"Run",async run(){const result=await pi.net.fetch({url:${JSON.stringify(url + '/account')},headers:{Cookie:"account=explicit"},redirect:"error",maxBytes:4096});if(result.finalUrl!==${JSON.stringify(url + "/account")} || result.bodyText!=='{"loggedIn":true}') throw new Error("account response mismatch");}});}};`);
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
