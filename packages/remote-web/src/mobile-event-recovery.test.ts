import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileClientHtml } from "./mobile-client";
import { groupHistoryTurns } from "../browser/history";
import { harness, OWNER_TOKEN } from "../../racp/src/test-harness";
const source=mobileClientHtml({appVersion:"test",subprotocol:"racp.v1"}).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start:string,end:string){const a=source.indexOf(start),b=source.indexOf(end,a+start.length);if(a<0||b<0)throw Error(start);return source.slice(a,b)}
function deliveryHarness(failures=0, ack?: (params: Record<string, unknown>) => Promise<unknown>, failureCode?: number){
 const calls:any[]=[],handled:any[]=[],recover=vi.fn();
 const api=new Function("calls","handled","recover","failures","ack","failureCode",`
 let ws={readyState:1},currentSession=null,currentSubscription='session-sub',hostSubscription='host-sub';const WebSocket={OPEN:1};
 const rpc=async(socket,method,params)=>{calls.push({method,params});if(method==='events/ack'&&failures-->0)throw Object.assign(Error('ack unavailable'),{code:failureCode});return ack?ack(params):{}},subscribeHost=async()=>{calls.push({method:'host-resubscribe'})};
 const reconcileSelectedSession=recover,handleSessionEvent=event=>handled.push(event);
 ${section('const recentHistory=','function handleSessionEvent(')}
 const cache=new Map([['s',{}],['other',{}]]);recentHistory.set(ws,cache);
 return {cache,socket:ws,track:(id,scope,sessionId)=>trackEventSubscription(ws,id,scope,sessionId),receive:message=>receiveEventNotification(ws,message),subscriptions:eventDelivery.subscriptions};
 `)(calls,handled,recover,failures,ack,failureCode);
 return {...api,calls,handled,recover};
}
function recoveryHarness(transport:(method:string,params:any)=>Promise<any>){
 return new Function("transport","AsterDeskSidebar",`
 const text=value=>String(value??''),messageText=value=>typeof value==='string'?value:value?.text||value?.content||'',isInternalMessage=()=>false,sessionMessageDisplayText=()=>'',isUserQueuedPrompt=()=>false;
 let ws={readyState:1,close:()=>{}},currentSession='s',sessionSelection=1,currentView='chat',sessionLoad=null,currentSubscription='old-sub',currentSessionMeta={id:'s'},remoteContextUsage=null,oldestItemId=null,hasMoreHistory=false,queuedTurns=[],pendingInteractions=[],activeTurnId='old-turn',turnState={active:true,startedAt:1,status:'正在工作',activity:'turn'},timerHandle=null;
 let historyCursor=null,historyTurns=new Map();
 let transcript=new Map([['old-tool',{id:'old-tool',role:'tool',turnId:'old-turn',status:'streaming',toolStatus:'running',text:'old'}]]);
 const document={hidden:false},WebSocket={OPEN:1},applyRemoteContextUsage=()=>{},enqueueInteraction=()=>{},renderTranscript=()=>{},renderComposerControls=()=>{},renderQueue=()=>{},renderInteractions=()=>{};
 const rpc=(socket,method,params)=>transport(method,params),trackEventSubscription=()=>{},eventDelivery={subscriptions:new Map()};
 const envelopeTime=envelope=>Date.parse(envelope?.occurredAt)||Date.now();
 ${section('function recordCompaction(', 'function startCompaction(')}
 const startTimer=(startedAt,status,activity)=>{turnState={active:true,startedAt,status,activity}};
 ${section('function normalizeMessage(','function formatElapsed(')}
 ${section('const selectedSessionSync=','const eventDelivery=')}
 ${section('function applyHistoryTurns(', 'async function completeHistoryTurn(')}
 ${section('const submittedPrompts=','function updateQueuedTurn(')}
 ${section('function groupTranscriptTurns(', 'function turnProcessMetrics(')}
 ${section('const applyMessageUpdate=', 'const chatView=')}
 ${section('function applyMessageEvent(', 'function applyProviderReconnect(')}
 ${section('const countTurnProcessSteps=', 'const providerReconnectState=')}
 ${section('function turnProcessMetrics(', 'let transcriptScrollSignature=')}
 ${section('function mobileGroupMetrics(', 'function assistantChatAccess(')}
 ${section('function reconcileHistoryCoverage(','function projectLabelFor(')}
 const groups=()=>groupTranscriptTurns([...transcript.values()]).map(group=>({
  turnId:group.turnId,history:group.history?.steps,steps:mobileGroupMetrics(group,true).steps,
 }));
 return {groups,applyMessageEvent,sync:force=>reconcileSelectedSession(force),page:applyHistoryTurns,state:()=>({transcript,turnState,activeTurnId,currentSubscription,queuedTurns,historyTurns}),seed:messages=>{transcript=new Map(messages.map(message=>[message.id,message]))},upsert:upsertMessage,event:()=>{selectedSessionSync.revision++;transcript.set('live',{id:'live',role:'assistant',text:'new event'})},switchSession:()=>{currentSession='other';sessionSelection++},hide:()=>document.hidden=true};
 `)(transport,{groupHistoryTurns});
}
afterEach(()=>vi.useRealTimers());
describe('mobile event delivery recovery',()=>{
 it('resumes one streaming reply after the snapshot cursor without restarting the turn clock',async()=>{
  const startedAt='2026-01-01T00:00:00.000Z';
  const reply={id:'reply',role:'assistant',thinking:'Checking',status:'streaming',createdAt:'2026-01-01T00:00:02.000Z'};
  const snapshot={cursor:'first',activeTurn:{id:'live',historyTurnId:'history',status:'running',startedAt},
   historyTurns:[{turnId:'history',steps:23,partialBefore:true,partialAfter:false}],hasMoreHistory:true,
   items:[{id:'last',itemType:'tool',turnId:'history',createdAt:'2026-01-01T00:00:01.000Z',content:{toolName:'Read'}}],
   activeItems:[{id:reply.id,itemType:'message',turnId:'live',status:'streaming',createdAt:reply.createdAt,content:{...reply,content:''}}]};
  const cursors:string[]=[];
  const api=recoveryHarness(async(method,params)=>{
   if(method==='session/attach')return {session:{id:'s',status:'running'},snapshot};
   if(method==='events/subscribe'){cursors.push(params.after);return {subscriptionId:`sub-${cursors.length}`}}
   return {};
  });
  const delta=(deltaText:string)=>api.applyMessageEvent({type:'message_update',stream:'delta',message:reply,deltaText},'streaming',{turnId:'live'});
  api.seed([]);
  await api.sync(true);
  expect(api.state().turnState.startedAt).toBe(Date.parse(startedAt));
  expect(api.groups()).toMatchObject([{history:23,steps:24}]);
  delta('Before');
  expect(api.state().transcript.get('reply').text).toBe('Before');
  // The final answer is not a process step once its first text arrives.
  expect(api.groups()).toMatchObject([{history:23,steps:23}]);
  snapshot.cursor='recovered';
  snapshot.activeItems[0].content.content='Before + missed';
  await api.sync(true);
  expect(cursors).toEqual(['first','recovered']);
  expect(api.state().turnState.startedAt).toBe(Date.parse(startedAt));
  expect(api.state().transcript.get('reply').text).toBe('Before + missed');
  expect(api.groups()).toMatchObject([{history:23,steps:23}]);
  delta(' + after');
  expect(Array.from<{role:string}>(api.state().transcript.values()).filter(row=>row.role==='assistant')).toMatchObject([
   {id:'reply',text:'Before + missed + after',turnId:'live'},
  ]);
  api.applyMessageEvent({type:'tool_start',toolCallId:'next',toolName:'Read',args:{}},'running',{turnId:'live'});
  expect(api.groups()).toMatchObject([{history:23,steps:25}]);
 });
 it('sends mobile acknowledgements through the real server validator',async()=>{
  const server=await harness();const {client}=await server.connect(OWNER_TOKEN);
  try{
   const subscription=await client.request<{subscriptionId:string}>('events/subscribe',{scope:'session',sessionId:'s1'});
   const ack=vi.spyOn(server.host,'ack');
   const api=deliveryHarness(0,params=>client.request('events/ack',params));
   api.track(subscription.subscriptionId,'session','s');
   api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'ep',sequence:1}});
   api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'ep',sequence:2}});
   await vi.waitFor(()=>expect(ack).toHaveBeenCalledWith(subscription.subscriptionId,2));
  }finally{client.close()}
 });
 it('does not retry deterministic parameter failures',async()=>{
  vi.useFakeTimers();const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  try{
   const api=deliveryHarness(1,undefined,-32602);api.track('session-sub','session','s');
   api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'ep',sequence:1}});
   await vi.advanceTimersByTimeAsync(1000);
   api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'ep',sequence:2}});
   await vi.advanceTimersByTimeAsync(1000);
   expect(api.calls.filter(call=>call.method==='events/ack')).toHaveLength(1);
   expect(warn).toHaveBeenCalled();
  }finally{warn.mockRestore()}
 });
 it.each(['session.activity','session.changed','item.delta','turn.started','turn.completed'])('keeps previews during %s',kind=>{
  const api=deliveryHarness();
  api.receive({method:'session/event',params:{scope:kind.startsWith('session.')?'host':'session',sessionId:'s',kind}});
  expect([...api.cache.keys()]).toEqual(['s','other']);
  expect(api.handled).toHaveLength(1);
 });
 it.each(['session.archived','session.deleted','session.created'])('discards only the affected preview on %s',kind=>{
  const api=deliveryHarness();
  api.receive({method:'session/event',params:{scope:'session',sessionId:'s',kind}});
  expect([...api.cache.keys()]).toEqual(['other']);
 });
 it('acknowledges over 1000 durable events in batches for both streams',async()=>{
  vi.useFakeTimers();const api=deliveryHarness();api.track('session-sub','session','s');api.track('host-sub','host');
  let outstanding=0,maximum=0,sequence=0;
  for(let n=0;n<2500;n++){
   sequence++;outstanding++;maximum=Math.max(maximum,outstanding);
   api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'ep',sequence}});
   await vi.advanceTimersByTimeAsync(2);
   const last=api.calls.filter(call=>call.method==='events/ack'&&call.params.subscriptionId==='session-sub').at(-1);
   if(last)outstanding=sequence-last.params.sequence;
  }
  api.receive({method:'session/event',params:{scope:'host',epoch:'host',sequence:10}});await vi.advanceTimersByTimeAsync(100);
  expect(maximum).toBeLessThan(1000);expect(api.handled).toHaveLength(2501);
  expect(api.calls).toContainEqual({method:'events/ack',params:{subscriptionId:'session-sub',sequence:2500}});
  expect(api.calls).toContainEqual({method:'events/ack',params:{subscriptionId:'host-sub',sequence:10}});
  expect(api.calls.length).toBeLessThan(100);
 });
 it('acks replay delivered before the subscribe response and ignores transient events',async()=>{
  vi.useFakeTimers();const api=deliveryHarness();api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'e',sequence:3}});
  api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'e',transientSequence:4}});
  api.track('session-sub','session','s');await vi.advanceTimersByTimeAsync(100);
  expect(api.calls.filter(call=>call.method==='events/ack')).toEqual([{method:'events/ack',params:{subscriptionId:'session-sub',sequence:3}}]);
 });
 it('retries a failed ack without waiting for another event',async()=>{
  vi.useFakeTimers();const api=deliveryHarness(1);api.track('session-sub','session','s');
  api.receive({method:'session/event',params:{scope:'session',sessionId:'s',epoch:'e',sequence:1}});
  await vi.advanceTimersByTimeAsync(300);
  expect(api.calls.filter(call=>call.method==='events/ack')).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1000);expect(api.calls.filter(call=>call.method==='events/ack')).toHaveLength(2);
 });
 it('recovers closed subscriptions and resync notifications',()=>{
  const api=deliveryHarness();api.track('session-sub','session','s');api.track('host-sub','host');
  api.receive({method:'events/closed',params:{subscriptionId:'session-sub',reason:'overflow'}});
  api.receive({method:'events/closed',params:{subscriptionId:'host-sub',reason:'overflow'}});
  api.receive({method:'session/event',params:{kind:'resync.required',scope:'session',sessionId:'s'}});
  expect(api.recover).toHaveBeenCalledTimes(2);expect(api.calls).toContainEqual({method:'host-resubscribe'});
 });
 it('replaces a stuck old turn with the actual new turn and completed tool from snapshot',async()=>{
  const calls:string[]=[],startedAt='2026-11-24T15:00:00Z';
  const api=recoveryHarness(async method=>{calls.push(method);return method==='session/attach'?{session:{id:'s',status:'running'},snapshot:{cursor:{epoch:'e',sequence:20},activeTurn:{id:'new-turn',status:'running',startedAt},items:[{id:'old-tool',itemType:'tool',turnId:'old-turn',status:'completed',content:{role:'tool',text:'done',toolStatus:'success'}},{id:'new-user',itemType:'user_message',turnId:'new-turn',content:{role:'user',text:'new'}}]}}:{subscriptionId:'new-sub'}});
  await api.sync(true);const state=api.state();expect(state.activeTurnId).toBe('new-turn');expect(state.turnState.startedAt).toBe(Date.parse(startedAt));expect(state.transcript.get('old-tool').toolStatus).toBe('success');expect(state.transcript.has('new-user')).toBe(true);
  expect(calls).toEqual(['session/attach','events/subscribe','events/unsubscribe']);
 });
 it('keeps the live alias and accounts only for the prefix covered by a recovered tail',async()=>{
  const at=(second:number)=>new Date(second*1000).toISOString();
  const snapshot={activeTurn:{id:'live',historyTurnId:'history',status:'running',startedAt:at(1)},
   historyTurns:[{turnId:'history',steps:12,partialBefore:true,partialAfter:false}],hasMoreHistory:true,
   items:[{id:'tail',itemType:'tool',turnId:'history',createdAt:at(4),content:{toolName:'Read'}}],
   activeItems:[{id:'running',turnId:'live',itemType:'tool',status:'streaming',createdAt:at(3),content:{toolName:'Read'}}]};
  const api=recoveryHarness(async method=>method==='session/attach'?{session:{id:'s',status:'running'},snapshot}:{subscriptionId:'new-sub'});
  api.seed([{id:'retained',turnId:'live',role:'tool',createdAt:at(2)},{id:'next',turnId:'live',role:'tool',createdAt:at(5)}]);
  await api.sync(true);
  const {transcript}=api.state();
  expect(transcript.get('retained')).toMatchObject({turnId:'live',historyTurnId:'history'});
  expect(transcript.get('running')).toMatchObject({turnId:'live',toolStatus:'running'});
  expect(transcript.get('running').historyTurnId).toBeUndefined();
  expect(transcript.get('next').historyTurnId).toBeUndefined();
 });
 it('recovers a desktop queue while keeping the active turn running',async()=>{
  const queued={id:'queued',status:'queued',queuedInput:{text:'改完提交推送一版'}};
  const api=recoveryHarness(async method=>method==='session/attach'?{session:{id:'s',status:'running'},snapshot:{activeTurn:{id:'active',status:'running',startedAt:'2026-11-25T00:00:00Z'},queuedTurns:[queued],items:[]}}:{subscriptionId:'new-sub'});
  await api.sync(true);expect(api.state().queuedTurns).toEqual([queued]);expect(api.state().turnState.active).toBe(true);expect(api.state().activeTurnId).toBe('active');
 });
 it('keeps guides and subsequent tools in one turn through repeated foreground snapshots',async()=>{
  const request={id:'request',role:'user',text:'start',turnId:'live-turn'},guide={id:'guide',role:'user',text:'leave the conversation page unchanged',steering:true,turnId:'live-turn'};
  const persisted=[request,{id:'reply',role:'assistant',text:'understood',turnId:'live-turn'},guide].map(message=>({id:message.id,itemType:'message',turnId:'history-turn',content:{...message,turnId:'history-turn',steering:undefined}}));
  const api=recoveryHarness(async method=>method==='session/attach'?{session:{id:'s',status:'running'},snapshot:{activeTurn:{id:'live-turn',status:'running',startedAt:'2026-11-25T00:00:00Z'},items:persisted,historyTurns:[{turnId:'history-turn',request:persisted[0].content,partialBefore:false,partialAfter:true}]}}:{subscriptionId:'new-sub'});
  api.seed([request,{id:'reply',role:'assistant',text:'understood',turnId:'live-turn'},guide]);
  for(let cycle=0;cycle<3;cycle++){
   await api.sync(true);
   api.upsert({id:'tool-'+cycle,role:'tool',text:'read',toolCallId:'tool-'+cycle,turnId:'live-turn'});
   const state=api.state(),groups=groupHistoryTurns([...state.transcript.values()],[...state.historyTurns.values()]);
   expect(groups).toHaveLength(1);
   expect(groups[0].request?.id).toBe('request');
   expect(groups[0].responses.map(message=>message.id)).toContain('guide');
   expect(state.transcript.get('guide').steering).toBe(true);
   expect(groups[0].responses.filter(message=>message.role==='tool')).toHaveLength(cycle+1);
  }
 });
 it('uses the explicit history identity on first attach and keeps unmarked in-turn users',async()=>{
  const request={id:'request',role:'user',turnId:'history-turn',text:'start'},guide={id:'guide',role:'user',turnId:'history-turn',text:'leave the conversation unchanged'};
  const api=recoveryHarness(async method=>method==='session/attach'?{session:{id:'s',status:'running'},snapshot:{activeTurn:{id:'live-turn',historyTurnId:'history-turn',status:'running'},items:[request,guide].map(content=>({id:content.id,itemType:'message',turnId:content.turnId,content})),activeItems:[{id:'tool',itemType:'toolCall',turnId:'live-turn',content:{id:'tool',role:'tool',turnId:'live-turn',toolCallId:'tool'}}],historyTurns:[{turnId:'history-turn',request,partialBefore:false,partialAfter:true}]}}:{subscriptionId:'new-sub'});
  api.seed([]);
  await api.sync(true);
  api.page({historyTurns:[{turnId:'history-turn',request,partialBefore:false,partialAfter:false}]});
  expect(api.state().historyTurns.get('history-turn').liveTurnId).toBe('live-turn');
  const state=api.state(),groups=groupHistoryTurns([...state.transcript.values()],[...state.historyTurns.values()]);
  expect(groups).toHaveLength(1);
  expect(groups[0].request?.id).toBe('request');
  expect(groups[0].responses.map(message=>message.id)).toEqual(['guide','tool']);
 });
 it('stops stale timers when desktop is already idle',async()=>{
  const api=recoveryHarness(async method=>method==='session/attach'?{session:{id:'s',status:'idle'},snapshot:{items:[]}}:{subscriptionId:'new-sub'});await api.sync(true);
  expect(api.state().turnState).toMatchObject({active:false,startedAt:0,status:'已完成'});expect(api.state().activeTurnId).toBeNull();
 });
 it('discards a snapshot overtaken by live events and deduplicates concurrent probes',async()=>{
  let resolve!:(value:any)=>void;const pending=new Promise(done=>resolve=done),transport=vi.fn(()=>pending);const api=recoveryHarness(transport);
  const first=api.sync(true),second=api.sync(true);expect(transport).toHaveBeenCalledTimes(1);api.event();resolve({session:{id:'s',status:'idle'},snapshot:{items:[]}});await Promise.all([first,second]);
  expect(api.state().transcript.has('live')).toBe(true);expect(api.state().activeTurnId).toBe('old-turn');
 });
 it('does not apply a delayed snapshot to another session',async()=>{
  let resolve!:(value:any)=>void;const api=recoveryHarness(()=>new Promise(done=>resolve=done));const pending=api.sync(true);api.switchSession();resolve({session:{id:'s',status:'idle'},snapshot:{items:[]}});await pending;expect(api.state().activeTurnId).toBe('old-turn');
 });
 it('deduplicates repeated session eventIds and applies catch-up snapshot updates cleanly',()=>{
  const client=deliveryHarness();
  client.receive({method:'session/event',params:{scope:'session',sessionId:'s',eventId:'evt-1',kind:'item.delta',payload:{event:{type:'message_update',stream:'delta',message:{id:'m1',role:'assistant'},deltaText:'A'}}}});
  client.receive({method:'session/event',params:{scope:'session',sessionId:'s',eventId:'evt-1',kind:'item.delta',payload:{event:{type:'message_update',stream:'delta',message:{id:'m1',role:'assistant'},deltaText:'A'}}}});
  client.receive({method:'session/event',params:{scope:'session',sessionId:'s',eventId:'evt-2',kind:'item.delta',payload:{event:{type:'message_update',stream:'delta',message:{id:'m1',role:'assistant'},deltaText:'B'}}}});
  expect(client.handled.map((e:any)=>e.eventId)).toEqual(['evt-1','evt-2']);
 });
});
