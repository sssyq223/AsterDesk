import assert from "node:assert/strict";
import test from "node:test";
import { register, createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createManualContinuationFlow } = await import("../src/lib/manual-continuation-flow.ts");
const { IPC } = await import("../../../packages/shared/src/protocol.ts");
const request = {expectedSourceSessionId:"owner",workerSessionId:"worker",originalMessageId:"original",originalTurnId:"interrupted-turn"};
const candidate = {reportTurnId:"manual-turn",reportMessageId:"exact-report",reportDigest:"digest",report:"<img src=x onerror=alert(1)> exact report"};
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => {resolve=a;reject=b});return {promise,resolve,reject}; };
function flowHarness(overrides = {}) {
  let active="owner", state;const sent=[];
  const flow=createManualContinuationFlow(request,{
    activeSession:()=>active,read:async()=>({candidates:[candidate],alreadySent:false}),
    send:async input=>{sent.push(input)},changed:value=>{state=value},...overrides,
  });
  return {flow,sent,get state(){return state},switchSession(value){active=value}};
}
function compile(relative, modules) {
  const source=readFileSync(new URL(relative,import.meta.url),"utf8");
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports={};const require=createRequire(import.meta.url);
  runInNewContext(compiled,{exports,require:id=>id in modules?modules[id]:require(id)});return exports;
}

test("open -> explicit selection -> confirm sends only selected identity and never auto-adopts",async()=>{
  const h=flowHarness();assert.equal(h.sent.length,0);
  await h.flow.open();assert.equal(h.state.selected,undefined);assert.equal(h.sent.length,0);
  await h.flow.confirm();assert.equal(h.sent.length,0);
  h.flow.select(candidate.reportMessageId);assert.equal(h.sent.length,0);
  await h.flow.confirm();assert.equal(h.state.sent,true);assert.equal(h.sent.length,1);
  assert.deepEqual(h.sent[0],{...request,reportTurnId:candidate.reportTurnId,reportMessageId:candidate.reportMessageId,reportDigest:candidate.reportDigest,confirmation:true});
  await h.flow.confirm();assert.equal(h.sent.length,1);
});

test("pending disables duplicate action; errors retain exact selection for explicit retry",async()=>{
  const pending=deferred();let calls=0;
  const h=flowHarness({send:async()=>{calls++;if(calls===1)return pending.promise}});
  await h.flow.open();h.flow.select(candidate.reportMessageId);
  const first=h.flow.confirm();assert.equal(h.state.pending,true);await h.flow.confirm();assert.equal(calls,1);
  pending.reject(new Error("temporary"));await first;assert.equal(h.state.failed,true);assert.equal(h.state.pending,false);
  await h.flow.confirm();assert.equal(calls,2);assert.equal(h.state.sent,true);
});

test("empty candidate list explains nothing to send and cannot confirm",async()=>{
  const h=flowHarness({read:async()=>({candidates:[],alreadySent:false})});await h.flow.open();
  assert.equal(h.state.loaded,true);h.flow.select("arbitrary");await h.flow.confirm();assert.equal(h.sent.length,0);
});

test("late reads and confirmations after session switch or dispose never publish or auto-send",async()=>{
  const read=deferred();const h=flowHarness({read:()=>read.promise});const open=h.flow.open();
  h.switchSession("other");read.resolve({candidates:[candidate],alreadySent:false});await open;
  assert.equal(h.state.loaded,false);await h.flow.confirm();assert.equal(h.sent.length,0);
  const pending=deferred();const h2=flowHarness({send:()=>pending.promise});await h2.flow.open();h2.flow.select(candidate.reportMessageId);
  const confirm=h2.flow.confirm();h2.flow.dispose();pending.resolve({});await confirm;assert.equal(h2.state.sent,false);
});

test("failed reads can explicitly retry; mounting and selecting never send",async()=>{
  let calls=0;const h=flowHarness({read:async()=>{if(++calls===1)throw new Error("offline");return {candidates:[candidate],alreadySent:false}}});
  await h.flow.open();assert.equal(h.state.failed,true);await h.flow.open();assert.equal(h.state.loaded,true);assert.equal(h.state.failed,false);
  assert.equal(h.sent.length,0);
});

function ipcHarness() {
  let viewing="owner", currentHost;const handlers=new Map(),calls=[];let drains=0,changes=0;
  const host={call:async(method,input)=>{calls.push({method,input});return {candidates:[candidate]}}};currentHost=host;
  const {registerManualContinuationIpc}=compile("../electron/main/ipc/manual-continuation-ipc.ts",{"@asterdesk/shared":{IPC}});
  registerManualContinuationIpc({registrar:{
    handle(){throw new Error("must not register internal handler")},
    handleWithEvent(channel,fn){handlers.set(channel,fn)},
    assertMainWindowSender(event){if(event.sender!=="main")throw new Error("wrong caller")},
  },getHost:()=>currentHost,getViewingSessionId:()=>viewing,drain:async()=>{drains++},onChanged:()=>{changes++}});
  return {handlers,calls,host,switchSession(v){viewing=v},get drains(){return drains},get changes(){return changes}};
}
test("IPC event-only boundary binds source from active main renderer, rejects forged source and text",async()=>{
  const h=ipcHarness();const read=h.handlers.get(IPC.invoke.manualContinuationCandidates);
  await assert.rejects(read({sender:"plugin"},request),/wrong caller/);
  await assert.rejects(read({sender:"main"},{...request,sourceSessionId:"forged"}),/unexpected field/);
  await assert.rejects(read({sender:"main"},{...request,content:"arbitrary"}),/unexpected field/);
  h.switchSession("other");await assert.rejects(read({sender:"main"},request),/active session changed/);assert.equal(h.calls.length,0);
  h.switchSession("owner");await read({sender:"main"},request);
  assert.equal(h.calls[0].input.sourceSessionId,"owner");assert.equal(h.calls[0].input.expectedSourceSessionId,undefined);
  assert.equal(h.drains,0);
  const confirm=h.handlers.get(IPC.invoke.manualContinuationConfirm);
  const identity={...request,reportMessageId:candidate.reportMessageId,reportTurnId:candidate.reportTurnId,reportDigest:candidate.reportDigest};
  await assert.rejects(confirm({sender:"main"},{...identity,confirmation:false}),/explicit confirmation/);
  await confirm({sender:"main"},{...identity,confirmation:true});assert.equal(h.drains,1);assert.equal(h.changes,1);
});

test("IPC rejects late candidate response after active session switch",async()=>{
  const h=ipcHarness(),pending=deferred();h.host.call=()=>pending.promise;
  const reading=h.handlers.get(IPC.invoke.manualContinuationCandidates)({sender:"main"},request);
  h.switchSession("other");pending.resolve({candidates:[candidate]});await assert.rejects(reading,/active session changed/);
});

test("dialog renders bounded report as escaped plain text, disclosure and explicit disabled confirmation",async()=>{
  const catalog=(await import("../../../packages/i18n/src/locales/zh-CN/index.ts")).default;
  let state={open:true,pending:false,failed:false,sent:false,loaded:true,candidates:[candidate]};
  const flow={dispose(){},resume(){}};
  const {ManualContinuationAction,continuationReportLabel}=compile("../src/components/ManualContinuationAction.tsx",{
    react:{...React,useState:()=>[state,()=>{}],useMemo:fn=>fn(),useEffect:()=>{}},
    "react-i18next":{useTranslation:()=>({t:key=>key.split(".").reduce((o,k)=>o[k],catalog)})},
    "../lib/api":{api:{}},"../stores/app-store":{useAppStore:{}}, "../lib/blocking-overlay":{useBlockingOverlay(){}}, "./manual-continuation.css":{},
    "../lib/manual-continuation-flow":{createManualContinuationFlow:()=>flow},
  });
  assert.equal(continuationReportLabel("\n\n  Readable summary\nDetails",2),"2. Readable summary");
  assert.equal(continuationReportLabel("\u202eSafe\u2066 label",1),"1. Safe label");
  assert.equal(continuationReportLabel("😀".repeat(71),3),"3. "+"😀".repeat(70)+"…");
  const render=()=>renderToStaticMarkup(React.createElement(ManualContinuationAction,{request}));
  let html=render();assert.match(html,/<dialog/);assert.match(html,/disabled="">交回助手（待验收）/);assert.match(html,/不代表任务验收/);
  state={...state,selected:candidate.reportMessageId};html=render();assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<img/);assert.match(html,/exact report/);
  state={...state,pending:true};assert.match(render(),/disabled="">交回助手（待验收）/);
  state={...state,pending:false,candidates:[],selected:undefined};assert.match(render(),/暂无可发送的已完成报告/);
});