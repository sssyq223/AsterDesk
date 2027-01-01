import assert from "node:assert/strict";
import test from "node:test";
import { register, createRequire } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { IPC } from "@asterdesk/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createInitialState } = await import("../src/stores/slices/initial-state.ts");
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const summary = { id:"a", title:"A", mode:"agent", source:"desktop", providerId:"p", modelId:"m", updatedAt:"date", messageCount:2 };
const rows = [{id:"reply",role:"assistant",content:"answer",status:"complete",createdAt:"date"}];
const status = {sessionId:"a",modelId:"m",isRunning:false,contextTokens:42,contextWindow:100,contextGeneration:0,contextImageCount:2};
function fixture({warm=false,cached=false,missingSummary=false}={}) {
  const page=deferred(), context=deferred(), calls=[], frames=[];
  let state={...createInitialState(),sessions:missingSummary?[]:[summary],restorePendingPlan:async()=>{},acknowledgeSessionOutcome:async()=>{},
    ...(cached ? {agentStatuses:{a:status}} : {})};
  const access={get:()=>state,set:update=>{state={...state,...(typeof update==="function"?update(state):update)};frames.push(state);}};
  const runtime=createSessionRuntime(access);
  if(warm) runtime.cacheSessionTranscript("a",rows,{messageStart:0,hasMoreBefore:false});
  const slice=createSessionSlice({...access,runtime,decorateSessions:sessions=>sessions,rememberSessionCompactions:(id,detail)=>{
    if(detail?.compactions) access.set({sessionCompactions:{[id]:detail.compactions}});
  }});
  globalThis.window={piDesktop:{invoke:async(channel)=>{
    calls.push(channel);
    if(channel===IPC.invoke.agentGetStatus) return {ok:true,data:await context.promise};
    if(channel===IPC.invoke.sessionGet) return {ok:true,data:await page.promise};
    if(channel===IPC.invoke.assistantSnapshot) return {ok:true,data:{sessions:[]}};
    throw Error(`Unexpected IPC ${channel}`);
  }}};
  return {...access,runtime,slice,page,context,calls,frames,finish:(extra={})=>page.resolve({session:{...summary,messages:rows,...extra}})};
}
test("dead reference preserves the previous session and reports the missing target",async()=>{
  const f=fixture();
  f.set({activeSessionId:"previous",messages:rows});
  const pending=f.slice.selectSession("a",{skipModelPin:true,requireExisting:true});
  assert.equal(f.get().activeSessionId,"previous");
  f.page.resolve({session:null});
  await assert.rejects(pending);
  assert.equal(f.get().activeSessionId,"previous");
  assert.equal(f.get().messages,rows);
});

test("a stale reference read cannot navigate over a newer user action",async()=>{
  const f=fixture();
  f.set({activeSessionId:"previous"});
  const pending=f.slice.selectSession("a",{skipModelPin:true,requireExisting:true});
  f.runtime.beginNavigationIntent();
  f.set({activeSessionId:"newer"});
  f.finish(); await pending;
  assert.equal(f.get().activeSessionId,"newer");
});

test("a live reference opens the target through the ordinary session service",async()=>{
  const f=fixture();
  const pending=f.slice.selectSession("a",{skipModelPin:true,requireExisting:true});
  f.finish(); await pending;
  assert.equal(f.get().activeSessionId,"a");
  assert.equal(f.get().messages[0].content,"answer");
});

test("cold selection starts page and context together; ready context publishes atomically with rows",async()=>{
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  assert.ok(f.calls.includes(IPC.invoke.agentGetStatus)); assert.ok(f.calls.includes(IPC.invoke.sessionGet));
  f.context.resolve({status}); await tick();
  assert.equal(f.get().agentStatuses.a,undefined);
  f.finish(); await pending;
  const first=f.frames.find(s=>s.messages.length);
  assert.equal(first.agentStatuses.a,status); assert.equal(first.agentStatuses.a.contextImageCount,2);
});
test("page wins without waiting for context; late estimate updates the same projection",async()=>{
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish(); await pending;
  assert.equal(f.get().messages[0].id,"reply"); assert.equal(f.get().agentStatuses.a,undefined);
  f.context.resolve({status}); await tick(); assert.equal(f.get().agentStatuses.a,status);
});
for(const warm of [false,true]) test(`cached authority survives the first ${warm?"warm":"cold"} page`,async()=>{
  const f=fixture({warm,cached:true}), pending=f.slice.selectSession("a",{skipModelPin:true});
  assert.equal(f.get().agentStatuses.a,status);
  if(warm) assert.equal(f.get().messages[0].id,"reply");
  f.finish(); await pending;
  assert.equal(f.frames.find(s=>s.messages.length).agentStatuses.a,status);
  f.context.resolve({status}); await tick();
});
for(const when of ["before-page","after-page"]) for(const change of ["navigation","model","provider","source","thinking","summary","currentTurn","compaction","live","prompt"]) test(`${change} invalidates old entry context ${when}`,async()=>{
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  if(when==="after-page"){f.finish();await pending;}
  if(change==="navigation") {f.runtime.beginNavigationIntent(); f.set({activeSessionId:"b"});}
  if(change==="model"||change==="provider") f.set({sessions:[{...summary,[change==="model"?"modelId":"providerId"]:"other"}]});
  if(change==="source") f.set({sessions:[{...summary,source:"pi-native"}]});
  if(change==="thinking") f.set({sessions:[{...summary,thinkingLevel:"high"}]});
  if(change==="summary") f.set({sessions:[{...summary,updatedAt:"new-date",messageCount:3}]});
  if(change==="currentTurn") f.set({agentStatuses:{a:{...status,currentTurnId:"new-turn"}}});
  if(change==="compaction") f.set({sessionCompactions:{a:[{id:"cp",generation:1}]}});
  if(change==="live") f.set({agentStatuses:{a:{...status,isRunning:true,contextTokens:80}}});
  if(change==="prompt") f.set({messages:[...f.get().messages,{id:"new",role:"user",content:"new prompt"}]});
  f.context.resolve({status}); await tick();
  if(when==="before-page"){f.finish();await pending;}
  assert.notEqual(f.get().agentStatuses.a,status);
  if(change==="live") assert.equal(f.get().agentStatuses.a.contextTokens,80);
});
test("durable compaction discovered with the page rejects prepared old generation",async()=>{
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  f.context.resolve({status}); await tick();f.finish({compactions:[{id:"cp",generation:1}]});await pending;
  assert.equal(f.get().agentStatuses.a,undefined);
});
for(const bad of [{sessionId:"b"},{modelId:"other"},{contextTokens:undefined},{isRunning:true}]) test(`invalid authority is not published: ${JSON.stringify(bad)}`,async()=>{
  const f=fixture(),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.context.resolve({status:{...status,...bad}});await tick();f.finish();await pending;
  assert.equal(f.get().agentStatuses.a,undefined);
});
test("context rejection is handled and never blocks the transcript",async()=>{
  const f=fixture(),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.context.reject(Error("unavailable"));await tick();f.finish();await pending;
  assert.equal(f.get().messages[0].id,"reply");assert.equal(f.get().agentStatuses.a,undefined);
});

test("missing list summary defers status until verified detail, without blocking rows",async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  assert.ok(!f.calls.includes(IPC.invoke.agentGetStatus));
  f.finish();await pending;
  assert.ok(f.calls.includes(IPC.invoke.agentGetStatus));
  assert.equal(f.get().messages[0].id,"reply");
  f.context.resolve({status});await tick();assert.equal(f.get().agentStatuses.a,status);
});
for(const change of ["modelId","source","thinkingLevel","updatedAt"]) test(`list hydration with changed ${change} rejects detail-based context`,async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish();await pending;
  f.set({sessions:[{...summary,[change]:change==="source"?"pi-native":"changed"}]});
  f.context.resolve({status});await tick();assert.equal(f.get().agentStatuses.a,undefined);
});
test("equivalent list hydration does not invalidate detail-based context",async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish();await pending;f.set({sessions:[{...summary,title:"renamed"}]});
  f.context.resolve({status});await tick();assert.equal(f.get().agentStatuses.a,status);
});
test("warm pane without cached context accepts a fresh entry estimate",async()=>{
  const f=fixture({warm:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  assert.equal(f.get().messages[0].id,"reply");
  f.context.resolve({status});await tick();f.finish();await pending;
  assert.equal(f.get().agentStatuses.a,status);
});
for(const change of ["navigation","prompt","currentTurn"]) test(`missing summary read cannot cross ${change}`,async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish();await pending;
  if(change==="navigation") {f.runtime.beginNavigationIntent();f.set({activeSessionId:"b"});}
  if(change==="prompt") f.set({messages:[...rows,{id:"new",role:"user"}]});
  if(change==="currentTurn") f.set({agentStatuses:{a:{sessionId:"a",currentTurnId:"new",isRunning:false}}});
  f.context.resolve({status});await tick();assert.notEqual(f.get().agentStatuses.a,status);
});
test("missing summary cannot start status from another session detail",async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish({id:"b"});await pending;assert.ok(!f.calls.includes(IPC.invoke.agentGetStatus));
});

// Same dependency-aware hook/effect and JSX harness used by context-usage-snapshot.
// Execute production hook + inspector, not a reimplementation of their decisions.
const snapshot = await import("../src/lib/context-usage-snapshot.ts");
const usage = await import("../src/lib/context-usage.ts");
const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
const require = createRequire(import.meta.url);
function compile(path) {
  return ts.transpileModule(readFileSync(new URL(path,import.meta.url),"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
}
function hookHarness() {
  const slots=[],effects=[],requests=[],storage={getItem:()=>null,setItem:()=>{}};
  const window=new EventTarget(),document=new EventTarget();document.visibilityState="visible";
  let cursor=0;
  const same=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
  const react={
    useState(initial){const i=cursor++;slots[i]??={value:initial};return [slots[i].value,v=>{slots[i].value=typeof v==="function"?v(slots[i].value):v;}];},
    useRef(initial){const i=cursor++;return slots[i]??(slots[i]={current:initial});},
    useMemo(fn,deps){const i=cursor++;if(!same(slots[i]?.deps,deps))slots[i]={deps,value:fn()};return slots[i].value;},
    useEffect(fn,deps){const i=cursor++;if(!same(slots[i]?.deps,deps))effects.push(()=>{slots[i]?.cleanup?.();slots[i]={deps,cleanup:fn()};});},
  };
  const exports={};
  new Function("require","exports","window","document",compile("../src/hooks/useContextUsageSnapshot.ts"))(name=>{
    if(name==="react")return react;
    if(name==="../lib/api")return {api:{getStatus:()=>{const d=deferred();requests.push(d);return d.promise;},onHostStatus:()=>()=>{}}};
    if(name==="../lib/context-usage-snapshot")return {...snapshot,readContextEstimate:k=>snapshot.readContextEstimate(k,storage),writeContextEstimate:(k,v)=>snapshot.writeContextEstimate(k,v,storage)};
    throw Error(name);
  },exports,window,document);
  return {requests,render(state){cursor=0;const id=state.activeSessionId;
    return exports.useContextUsageSnapshot(state.sessions.find(s=>s.id===id),state.messages,state.sessionCompactions[id]?.at(-1),100,state.agentStatuses[id],
      !!id&&(state.selectingSessionId!==id||state.sessionHistory[id]?.contentLimited===true),!!state.runningSessions[id],state.sessionHistory[id]?.messageStart);
  },effects(){effects.splice(0).forEach(fn=>fn());},dispose(){slots.forEach(s=>s?.cleanup?.());}};
}
function percentage(context,state) {
  const exports={};
  new Function("require","exports","document",compile("../src/components/ContextUsageInspector.tsx"))(name=>{
    if(name==="react/jsx-runtime")return require(name);
    if(name==="react-dom")return {createPortal:node=>node};
    if(name==="react")return {useId:()=>"",useRef:()=>({current:null}),useState:v=>[v,()=>{}],useCallback:f=>f,useEffect:()=>{},useLayoutEffect:()=>{}};
    if(name==="react-i18next")return {useTranslation:()=>({t:key=>key==="chat.usageThroughputUnavailable"?"—":key})};
    if(name==="../stores/app-store")return {useAppStore:fn=>fn({...state,settings:{contextUsageDisplay:"used"}})};
    if(name==="../lib/context-usage")return usage;
    if(name==="@asterdesk/shared")return {formatCompactTokenCount:String};
    if(name==="./ui")return {TooltipButton:"button"};
    return {};
  },exports,{body:{}});
  const props=latestTurnContextInspector(state.messages,{},[],state.sessionCompactions.a,context);
  const shell=exports.ContextUsageInspector(props),tree=shell.type(shell.props);
  const nodes=node=>node&&typeof node==="object"?[node,...[].concat(node.props?.children??[]).flatMap(nodes)]:[];
  return nodes(tree).find(n=>n.props?.className==="context-inspector-ring-value")?.props.children;
}
test("production hook + inspector: context-first page paints 42%, effects and stale hook reply cannot clear it",async()=>{
  const f=fixture(),h=hookHarness(),pending=f.slice.selectSession("a",{skipModelPin:true});
  assert.equal(h.render(f.get()),undefined);h.effects();
  assert.equal(h.requests.length,1);
  f.context.resolve({status});await tick();f.finish();await pending;
  const first=f.frames.find(s=>s.messages.length);
  assert.equal(percentage(h.render(first),first),"42%","first loaded page before effects");
  h.effects();assert.equal(percentage(h.render(f.get()),f.get()),"42%","after effects");
  h.effects();h.requests[0].resolve({status:{...status,contextTokens:1,contextImageCount:0}});await tick();
  assert.equal(percentage(h.render(f.get()),f.get()),"42%","obsolete hook read after cleanup");
  assert.equal(h.render(f.get()).contextImageCount,2);h.effects();h.dispose();
});

test("missing summary reaches production inspector without waiting for list hydration",async()=>{
  const f=fixture({missingSummary:true}),h=hookHarness(),pending=f.slice.selectSession("a",{skipModelPin:true});
  f.finish({navigationParent:{content:"private-base64"},compaction:{retainedTail:["private-base64"]}});
  await pending;
  assert.equal(f.get().sessions.length,1);
  assert.equal(f.get().sessions[0].id,"a");
  for(const key of ["messages","navigationParent","compaction","compactions","messageStart"]) assert.ok(!(key in f.get().sessions[0]),key);
  assert.ok(!JSON.stringify(f.get().sessions).includes("private-base64"));
  h.render(f.get());h.effects();
  f.context.resolve({status});await tick();
  assert.equal(percentage(h.render(f.get()),f.get()),"42%");
  h.effects();assert.equal(percentage(h.render(f.get()),f.get()),"42%");h.effects();h.dispose();
});
test("detail summary never overwrites a concurrent source/model list update",async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  const newer={...summary,source:"remote",modelId:"new-model"},other={...summary,id:"b"};
  f.set({sessions:[other,newer]});f.finish();await pending;
  assert.deepEqual(f.get().sessions,[other,newer]);
  f.context.resolve({status});await tick();assert.equal(f.get().agentStatuses.a,undefined);
});
for(const change of ["navigation","live"]) test(`missing summary publication respects ${change}`,async()=>{
  const f=fixture({missingSummary:true}),pending=f.slice.selectSession("a",{skipModelPin:true});
  if(change==="navigation")f.runtime.beginNavigationIntent();
  else f.set({runningSessions:{a:true}});
  f.finish();await pending;assert.deepEqual(f.get().sessions,[]);
  f.context.resolve({status});await tick();assert.equal(f.get().agentStatuses.a,undefined);
});

for (const when of ["before-page", "after-page"]) test(`settled turn hydrates prepared reader independently of estimates ${when}`, async () => {
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  const progress={version:1,id:"draft",throughMessageId:"reply",phase:"prepared",attempt:1};
  if(when==="after-page"){f.finish({compactions:[{...progress,generation:0,summaryTokens:0,summarized:false}]});await pending;}
  f.context.resolve({status:{...status,currentTurnId:"settled-turn",compactionProgress:{...progress,preview:{summary:"Live draft reader"}}}});await tick();
  if(when==="before-page"){f.finish({compactions:[{...progress,generation:0,summaryTokens:0,summarized:false}]});await pending;}
  assert.equal(f.get().sessionCompactions.a[0].preview?.summary,"Live draft reader");
  assert.equal(f.get().agentStatuses.a,undefined,"progress must not admit old conversational or context state");
  assert.equal(f.get().runningSessions.a,undefined);
});
for (const terminal of ["interrupted",undefined]) test(`session entry preview cannot replace ${terminal??"installed"} receipt`,async()=>{
  const f=fixture(), pending=f.slice.selectSession("a",{skipModelPin:true});
  const mark={id:"draft",throughMessageId:"reply",phase:terminal,attempt:1,generation:1,summaryTokens:1,summarized:true};
  f.finish({compactions:[mark]});await pending;
  f.context.resolve({status:{...status,currentTurnId:"settled",compactionProgress:{version:1,id:"draft",throughMessageId:"reply",phase:"prepared",attempt:1,preview:{summary:"Obsolete draft"}}}});await tick();
  assert.equal(f.get().sessionCompactions.a[0],mark);
});
