"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs"),path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../renderer/panel.js"),"utf8");
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function harness(invoke) {
 const ids=[...fs.readFileSync(path.join(__dirname,"../renderer/index.html"),"utf8").matchAll(/id="([^"]+)"/g)].map(m=>m[1]);
 const elements=Object.fromEntries(ids.map(id=>[id,{textContent:"",disabled:false,hidden:false,open:false,focus(){this.focused=true;},scrollIntoView(){}}]));
 let pagehide,tick,cleared=false;const calls=[];
 const ctx={navigator:{language:"en"},document:{documentElement:{},body:{dataset:{}},getElementById:id=>elements[id]},window:{pluginBridge:{invoke:async(channel,payload)=>{calls.push([channel,payload]);return invoke(channel,payload);}},addEventListener:(name,fn)=>{if(name==="pagehide")pagehide=fn;}},setInterval:fn=>{tick=fn;return 7;},clearInterval:id=>{cleared=id===7;}};
 vm.runInNewContext(source,ctx);
 return {elements,calls,ctx,tick:()=>tick(),close:()=>pagehide(),cleared:()=>cleared};
}
const pending=()=>({locale:"zh-CN",active:true,awaitingApproval:true,approval:{id:"request-A",sessionId:"session-A",description:"Only hover",script:'<img src=x onerror="bad()">',args:"{}",mode:"background",browser:"chrome",cliPath:"C:/engine",expiresAt:Date.now()+60000,inputRequired:true,finalRequired:false,inputGranted:false,finalGranted:false}});
test("waiting UI allows an exact bound decision, escapes script text, and sends close rejection",async()=>{
 const state=pending();const h=harness(async()=>state);await flush();
 assert.equal(h.elements.input.disabled,false);assert.equal(h.elements.final.hidden,true);
 assert.equal(h.elements.script.textContent,state.approval.script);assert.equal(h.elements.reject.focused,true);
 await h.elements.input.onclick();const grant=h.calls.find(([c])=>c==="slipwing.grant");
 assert.deepEqual(JSON.parse(JSON.stringify(grant[1])),{id:"request-A",kind:"input"});
 h.close();await flush();assert.equal(h.cleared(),true);assert.equal(h.calls.at(-1)[0],"slipwing.reject");
});
test("polling does not overwrite an action error or send concurrent polls",async()=>{
 let hold;const state=pending();const h=harness(async(channel)=>{
  if(channel==="slipwing.grant")throw new Error("expired decision");
  return hold ? new Promise(resolve=>{hold=resolve;}) : state;
 });await flush();await h.elements.input.onclick();
 assert.equal(h.elements.bridgeError.hidden,false);assert.match(h.elements.bridgeError.textContent,/expired/);
 hold=true;h.tick();const count=h.calls.length;h.tick();assert.equal(h.calls.length,count);
 const release=hold;hold=null;release(state);await flush();
 assert.equal(h.elements.bridgeError.hidden,false);h.close();
});
test("late poll cannot resurrect an approval after an action response",async()=>{
 const state=pending();let release,delayed=false,done=false;
 const h=harness(async(channel)=>{
  if(channel==="slipwing.grant"){done=true;return {active:true,approval:null,lastCode:"RUNNING"};}
  if(delayed&&!done)return new Promise(resolve=>{release=resolve;});
  return done?{active:true,approval:null,lastCode:"RUNNING"}:state;
 });await flush();delayed=true;h.tick();await flush();await h.elements.input.onclick();
 release(state);await flush();assert.equal(h.elements.approval.hidden,true);h.close();
});

test("finished timeout or native failure replaces the running status",async()=>{
 for(const [code,expected] of [["TIMEOUT",/已超时/],["NATIVE_ERROR",/返回错误/]]) {
  let state={locale:"zh-CN",active:true,lastCode:"RUNNING",approval:null};
  const h=harness(async()=>state);await flush();assert.match(h.elements.status.textContent,/正在执行/);
  state={locale:"zh-CN",active:false,stopped:code==="TIMEOUT",lastCode:code,approval:null};
  await h.tick();assert.match(h.elements.status.textContent,expected);
  assert.equal(h.elements.start.hidden,code!=="TIMEOUT");h.close();
 }
});

test("approval defaults to Chinese even when browser and host are English",async()=>{
 const h=harness(async()=>({locale:"en",approval:{id:"one",description:"仅悬停",inputRequired:true,expiresAt:Date.now()+20000},lastCode:"AWAITING_APPROVAL"}));
 await flush();assert.equal(h.elements.heading.textContent,"操作授权");
 assert.equal(h.elements.input.textContent,"允许本次操作");
 assert.match(h.elements.status.textContent,/等待确认/);h.close();
});
test("language selection can follow host or explicitly select Chinese",async()=>{
 const h=harness(async()=>({locale:"en",lastCode:"IDLE",approval:null}));await flush();
 h.elements.language.value="auto";h.elements.language.onchange();
 assert.equal(h.elements.heading.textContent,"Operation approval");
 h.elements.language.value="zh-CN";h.elements.language.onchange();
 assert.equal(h.elements.heading.textContent,"操作授权");h.close();
});

test("turn waiver checkbox sends rememberTurn, shows active grant and can revoke",async()=>{
 let state=pending();state.approval.turnScoped=true;
 const h=harness(async(channel)=>{
  if(channel==="slipwing.grant")state={locale:"zh-CN",active:true,approval:null,lastCode:"RUNNING",turnGrant:{sessionId:"session-A",expiresAt:Date.now()+600000}};
  if(channel==="slipwing.revokeTurnGrant")state={...state,turnGrant:null};
  return state;
 });
 await flush();assert.equal(h.elements.rememberRow.hidden,false);
 h.elements.rememberTurn.checked=true;await h.elements.input.onclick();
 const grant=h.calls.find(([c])=>c==="slipwing.grant");
 assert.deepEqual(JSON.parse(JSON.stringify(grant[1])),{id:"request-A",kind:"input",rememberTurn:true});
 assert.equal(h.elements.grantStatus.hidden,false);assert.match(h.elements.grantStatus.textContent,/session-A/);
 assert.equal(h.elements.revokeGrant.hidden,false);
 await h.elements.revokeGrant.onclick();assert.ok(h.calls.some(([c])=>c==="slipwing.revokeTurnGrant"));
 assert.equal(h.elements.grantStatus.hidden,true);h.close();
});
test("remember checkbox is hidden without turn scope and resets for a new request",async()=>{
 let state=pending();
 const h=harness(async()=>state);await flush();
 assert.equal(h.elements.rememberRow.hidden,true);
 state=pending();state.approval.id="request-B";state.approval.turnScoped=true;
 await h.tick();assert.equal(h.elements.rememberRow.hidden,false);
 h.elements.rememberTurn.checked=true;
 state={...state,approval:{...state.approval,id:"request-C"}};
 await h.tick();assert.equal(h.elements.rememberTurn.checked,false);h.close();
});
