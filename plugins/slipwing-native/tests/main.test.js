"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const {createPlugin}=require("../main");
const {validateRun,validateGuide,RUN}=require("../tools");
const fixture=path.join(__dirname,"main-fixture.js");
async function setup(t,{clock=()=>100,settingsHook,prepareState}={}) {
 const dir=fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR||os.tmpdir(),"native-main-"));
 const tools=new Map();let unregister=0;
 const api={plugin:{getDataPath:async()=>dir,getSettings:settingsHook||(async()=>({cliPath:fixture,nodePath:process.execPath}))},commands:{register:async()=>{},unregister:async()=>{}},ui:{openPanel:async()=>{}},agent:{registerTool:async x=>tools.set(x.name,x),unregisterTool:async()=>unregister++}};
 const plugin=createPlugin(api,{now:clock,prepareState});await plugin.onLoad();
 t.after(async()=>{await plugin.onUnload();fs.rmSync(dir,{recursive:true,force:true});});
 return {dir,plugin,tools,unregistered:()=>unregister,run:(a,c={mode:"agent"})=>tools.get("run").execute(a,c)};
}
test("register -> guide -> run original CLI -> preserved result",async t=>{
 const s=await setup(t);assert.equal(s.tools.get("run").risk,"high");assert.equal(s.tools.get("run").planSafeActions,undefined);
 const guide=await s.tools.get("guide").execute({part:"api"},{mode:"agent"});assert.equal(guide.ok,true);assert.match(guide.result,/fixture guide/);
 const r=await s.run({script:"return await desktop.read('计算器');",args:{label:"中文"}});assert.equal(r.ok,true);
 assert.equal(r.result.data.mode,"background");assert.equal(r.result.data.result.args.label,"中文");
 assert.match(r.result.data.result.script,/计算器/);assert.ok(!r.result.data.result.argv.includes("--allow-input"));
 assert.equal((await s.run({script:"return 0;",args:{fail:true}})).result.code,"CLICK_UNCONFIRMED");
});
async function allow(s, request, kinds = ["input"], context) {
 const running=s.run(request, context); await new Promise(resolve=>setImmediate(resolve));
 const {approval}=await s.plugin.onPanelInvoke("slipwing.state"); assert.ok(approval);
 for(const kind of kinds) await s.plugin.onPanelInvoke("slipwing.grant",{id:approval.id,kind});
 return running;
}
test("approved original CLI receives foreground flags once",async t=>{
 const s=await setup(t,{prepareState:async dir=>{fs.mkdirSync(dir,{recursive:true});}});const request={script:"return 0;",allow_input:true,mode:"direct"};
 const allowed=await allow(s,request);assert.equal(allowed.ok,true);assert.ok(allowed.result.data.result.argv.includes("--allow-input"));
 const next=s.run(request);await new Promise(resolve=>setImmediate(resolve));
 const state=await s.plugin.onPanelInvoke("slipwing.state");assert.ok(state.approval);assert.equal(state.approval.inputGranted,false);
 await s.plugin.onPanelInvoke("slipwing.reject",{id:state.approval.id});assert.equal((await next).code,"APPROVAL_DENIED");
});
test("final-action flag requires separate approval; schema rejects before dispatch",async t=>{
 const s=await setup(t,{prepareState:async dir=>{fs.mkdirSync(dir,{recursive:true});}});const request={script:"return 0;",allow_final:true};
 assert.equal((await allow(s,request,["final"])).ok,true);
 assert.equal((await s.run({script:"return 0;"},{mode:"plan"})).code,"MODE_RESTRICTED");
 assert.throws(()=>validateRun({script:"return 0;",detach:true}),/Unknown argument/);
 assert.throws(()=>validateRun({script:"return 0;",mode:"direct"}),/requires/);
 assert.throws(()=>validateRun({script:"return 0;",allow_input:"yes"}),/boolean/);
 assert.throws(()=>validateRun({script:"return 0;",browser:"chrome",session:"x"}),/mutually/);
 assert.throws(()=>validateRun({script:"return 0;",timeout_ms:91000}),/timeout/);
 assert.throws(()=>validateRun({script:"return 0;",approval_description:" "}),/approval_description/);
 assert.throws(()=>validateGuide({part:"install"}),/Unknown/);
 assert.equal(RUN.schema.additionalProperties,false);
 const manifest=require("../manifest.json");assert.deepEqual(manifest.contributes.agentTools[0].schema,RUN.schema);
 assert.equal(manifest.contributes.agentTools[0].description,RUN.description);
});
function fileReady(file) {return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{watcher.close();reject(new Error("Fixture readiness timed out"));},5000);const check=()=>{if(fs.existsSync(file)){watcher.close();clearTimeout(timer);resolve();}};const watcher=fs.watch(path.dirname(file),check);check();});}
test("panel Stop cancels live CLI, prevents resume until Start",async t=>{
 const s=await setup(t);const ready=path.join(s.dir,"ready");const wait=fileReady(ready);
 const running=s.run({script:"return 0;",args:{ready}});await wait;
 assert.equal((await s.run({script:"return 0;"})).code,"BUSY");await s.plugin.onPanelInvoke("slipwing.stop");
 assert.equal((await running).ok,false);assert.equal((await s.run({script:"return 0;"})).code,"STOPPED");
 await s.plugin.onPanelInvoke("slipwing.start");assert.equal((await s.run({script:"return 0;"})).ok,true);
});
test("Stop during settings await prevents a late process launch",async t=>{
 let release;const pending=new Promise(resolve=>{release=resolve;});const s=await setup(t,{settingsHook:()=>pending});
 const running=s.run({script:"return 0;"});await s.plugin.onPanelInvoke("slipwing.stop");release({cliPath:fixture,nodePath:process.execPath});
 assert.equal((await running).code,"STOPPED");assert.equal(fs.existsSync(path.join(s.dir,"native-state")),false);
});
test("host cancellation stops and revokes grants",async t=>{
 const s=await setup(t);const c=new AbortController();const ready=path.join(s.dir,"abort-ready");const wait=fileReady(ready);
 const running=s.run({script:"return 0;",args:{ready}},{mode:"agent",signal:c.signal});await wait;c.abort();
 assert.equal((await running).ok,false);assert.equal((await s.plugin.onPanelInvoke("slipwing.state")).stopped,true);
});

test("unload terminates a live invocation and unregisters the tools",async t=>{
 const s=await setup(t);const ready=path.join(s.dir,"unload-ready");const wait=fileReady(ready);
 const running=s.run({script:"return 0;",args:{ready}});await wait;await s.plugin.onUnload();
 assert.equal((await running).ok,false);assert.equal(s.unregistered(),3);
 assert.equal((await s.run({script:"return 0;"})).code,"STOPPED");
});

test("Stop aborts state preparation without starting the native process",async t=>{
 let started;const entered=new Promise(resolve=>{started=resolve;});
 const s=await setup(t,{prepareState:(_dir,{signal})=>new Promise((resolve,reject)=>{started();signal.addEventListener("abort",()=>reject(Object.assign(new Error("cancelled"),{code:"ABORTED"})),{once:true});})});
 const running=s.run({script:"return 0;"});await entered;await s.plugin.onPanelInvoke("slipwing.stop");
 assert.equal((await running).code,"ABORTED");assert.equal(fs.existsSync(path.join(s.dir,"native-state")),false);
});
test("state permission failure never launches or leaves an approval for later reuse",async t=>{
 const s=await setup(t,{prepareState:async()=>{throw Object.assign(new Error("ACL refused"),{code:"STATE_PERMISSIONS"});}});
 const result=await s.run({script:"return 0;",allow_input:true});assert.equal(result.code,"STATE_PERMISSIONS");
 assert.equal((await s.plugin.onPanelInvoke("slipwing.state")).approval,null);
});

test("registered tool deadline cancels a real CLI and updates panel before host timeout",async t=>{
 const s=await setup(t,{clock:Date.now,prepareState:async dir=>{fs.mkdirSync(dir,{recursive:true});}});
 const ready=path.join(s.dir,"deadline-ready");const wait=fileReady(ready);const started=Date.now();
 const running=s.run({script:"return 0;",timeout_ms:3000,args:{ready}});
 await wait;assert.equal((await s.plugin.onPanelInvoke("slipwing.state")).active,true);
 const result=await running;assert.equal(result.code,"TIMEOUT");assert.equal(result.ok,false);
 const state=await s.plugin.onPanelInvoke("slipwing.state");
 assert.equal(state.active,false);assert.equal(state.lastCode,"TIMEOUT");assert.equal(state.stopped,true);
 assert.ok(Date.now()-started<20000,"fixture cleanup must finish below host 60s limit");
 assert.deepEqual(fs.readdirSync(path.join(s.dir,"native-state")),[]);
});
