import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client.js";

function harness(mode: 'lan' | 'relay') {
 const script=mobileClientHtml({appVersion:'test',subprotocol:'racp',mode}).match(/<script>([\s\S]*)<\/script>/)![1];
 const section=(a:string,b:string)=>{const first=script.indexOf(a),last=script.indexOf(b,first+a.length);expect(first).toBeGreaterThanOrEqual(0);expect(last).toBeGreaterThan(first);return script.slice(first,last)};
 return new Function("const clearPrediction=()=>{},requestPrediction=()=>{};" +section('const providerReconnectState=','const applyMessageUpdate=')+
  "let currentSession='s',currentSessionMeta=null,activeTurnId='t',timerHandle=null,turnState={active:true,startedAt:1,visibleEndedAt:10,status:'正在工作'};let paints=0;const transcript=new Map();const clearInterval=()=>{},renderTranscript=()=>paints++,renderComposerControls=()=>{},removeQueuedTurn=()=>{},applyRemoteContextUsage=()=>{},renderContext=()=>{},trackVisibleTurnBoundary=()=>{},applyMessageEvent=()=>{},envelopeTime=e=>Date.parse(e.occurredAt);"+
  section('function finishTimer(', 'function startCompaction(')+section('function applyProviderReconnect(', 'function rpc(')+
  ';return {handle:handleSessionEvent,state:()=>turnState,paints:()=>paints};')();
}
const event=(payload:any,extra:any={})=>({scope:'session',sessionId:'s',turnId:'t',kind:'turn.activity',occurredAt:new Date(2000).toISOString(),payload:{event:payload},...extra});
const status=(activity?:any)=>({type:'status',status:{isRunning:true,activity}});
for(const mode of ['lan','relay'] as const) describe(mode+' provider reconnect',()=>{
 it('projects retry/backoff and retry request phases, then clears ordinary waiting',()=>{
  const h=harness(mode);h.handle(event(status({phase:'retrying',attempt:1,since:1000})));
  expect(h.state().providerReconnect).toEqual({attempt:1,since:1000});expect(h.state().visibleEndedAt).toBe(0);
  h.handle(event(status({phase:'waiting-model',retryAttempt:2,since:1500})));
  expect(h.state().providerReconnect).toEqual({attempt:2,since:1500});
  h.handle(event(status({phase:'waiting-model',since:1900})));expect(h.state().providerReconnect).toBeUndefined();expect(h.paints()).toBe(3);
 });
 it('ignores child, different session and stale turn status',()=>{
  const h=harness(mode);h.handle(event(status({phase:'retrying',attempt:1,since:1000})));
  for(const extra of [{parentToolCallId:'delegate'},{sessionId:'other'},{turnId:'old'}])h.handle(event(status(),extra));
  expect(h.state().providerReconnect).toEqual({attempt:1,since:1000});
 });
 it('keeps the reconnect through empty identities, tools and older output; fresh deltas clear it',()=>{
  const h=harness(mode);h.handle(event(status({phase:'retrying',attempt:1,since:1000})));
  h.handle(event({type:'message_start',message:{role:'assistant',content:''}},{kind:'item.started'}));
  h.handle(event({type:'tool_end',toolCallId:'tool'},{kind:'item.completed'}));
  h.handle(event({type:'message_update',message:{role:'assistant',content:''},deltaText:'old'},{kind:'item.delta',occurredAt:new Date(500).toISOString()}));
  expect(h.state().providerReconnect).toBeDefined();
  h.handle(event({type:'message_update',message:{role:'assistant',content:''},deltaThinking:'resumed'},{kind:'item.delta'}));
  expect(h.state().providerReconnect).toBeUndefined();
 });
 it('clears terminal state and cannot resurrect it from a delayed retry',()=>{
  const h=harness(mode);h.handle(event(status({phase:'retrying',attempt:1,since:1000})));
  h.handle(event(undefined,{kind:'turn.completed'}));expect(h.state().providerReconnect).toBeUndefined();expect(h.state().status).toBe('已完成');
  h.handle(event(status({phase:'retrying',attempt:2,since:2000})));expect(h.state().providerReconnect).toBeUndefined();
 });
});

for(const mode of ['lan','relay'] as const) describe(mode+' ordinary provider waiting',()=>{
 it('keeps waiting through empty, child, old-turn and older content; fresh thinking clears it',()=>{
  const h=harness(mode);h.handle(event(status({phase:'waiting-model',since:1000})));
  expect(h.state().providerWaiting).toEqual({since:1000});expect(h.state().visibleEndedAt).toBe(0);
  for(const extra of [{parentToolCallId:'delegate'},{sessionId:'other'},{turnId:'old'}])h.handle(event(status(),extra));
  h.handle(event({type:'message_start',message:{role:'assistant',content:''}},{kind:'item.started'}));
  h.handle(event({type:'message_update',message:{role:'assistant',content:''},deltaText:'old'},{kind:'item.delta',occurredAt:new Date(500).toISOString()}));
  expect(h.state().providerWaiting).toEqual({since:1000});
  h.handle(event({type:'message_update',message:{role:'assistant',content:''},deltaThinking:'fresh'},{kind:'item.delta',parentToolCallId:'delegate'}));
  expect(h.state().providerWaiting).toEqual({since:1000});
  h.handle(event({type:'message_update',message:{role:'assistant',content:''},deltaThinking:'fresh'},{kind:'item.delta'}));
  expect(h.state().providerWaiting).toBeUndefined();
 });
 it('separates ordinary waiting from retry requests and clears terminal or stopped status',()=>{
  const h=harness(mode);h.handle(event(status({phase:'waiting-model',since:1000})));
  h.handle(event(status({phase:'waiting-model',retryAttempt:2,since:1500})));
  expect(h.state().providerWaiting).toBeUndefined();expect(h.state().providerReconnect).toEqual({attempt:2,since:1500});
  h.handle(event(status({phase:'waiting-model',since:1600})));
  expect(h.state().providerReconnect).toBeUndefined();expect(h.state().providerWaiting).toEqual({since:1600});
  h.handle(event({type:'status',status:{isRunning:false}}));expect(h.state().providerWaiting).toBeUndefined();
  h.handle(event(status({phase:'waiting-model',since:1700})));
  h.handle(event(undefined,{kind:'turn.completed'}));expect(h.state().providerWaiting).toBeUndefined();
  h.handle(event(status({phase:'waiting-model',since:1900})));expect(h.state().providerWaiting).toBeUndefined();
 });
});
