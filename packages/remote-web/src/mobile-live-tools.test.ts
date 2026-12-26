import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client.js";

function harness(mode: "lan" | "relay") {
 const script = mobileClientHtml({appVersion:"test",subprotocol:"racp.v1",mode}).match(/<script>([\s\S]*)<\/script>/)![1];
 const section = (a:string,b:string) => {
  const first=script.indexOf(a),last=script.indexOf(b,first+a.length);
  expect(first).toBeGreaterThanOrEqual(0);expect(last).toBeGreaterThan(first);
  return script.slice(first,last);
 };
 return new Function("const clearPrediction=()=>{},requestPrediction=()=>{};" +
  section("// These shared presentation","const PINNED_SESSIONS_KEY=") +
  "const text=value=>value==null?'':String(value);let currentSession='s',currentSessionMeta=null,activeTurnId='t',timerHandle=null,turnState={active:true,startedAt:1000,endedAt:0,status:'正在工作'},transcript=new Map(),hasMoreHistory=false;let clockNow=0,paints=0;const AsterDeskSidebar={updateTranscriptClock:now=>{clockNow=now}},syncHeaderState=()=>{},clearInterval=()=>{},renderTranscript=()=>paints++,renderComposerControls=()=>{},removeQueuedTurn=()=>{},applyRemoteContextUsage=()=>{},renderContext=()=>{};" +
  section("function messageText(","function formatElapsed(") +
  section("function formatElapsed(","let submittedReading=") +
  section("function envelopeTime(","function rpc(") +
  ";return {notify(kind,event,extra={}){handleSessionEvent({scope:'session',sessionId:'s',turnId:'t',kind,occurredAt:new Date(2000).toISOString(),payload:{event},...extra})},messages:()=>[...transcript.values()],state:()=>turnState,paints:()=>paints,restore(items){transcript=mergeTranscriptHistory([],items.map(normalizeItem),false)},start:()=>startTimer(1000),tick:updateElapsed,clock:()=>clockNow,formatElapsed,applyServerTime};"
 )();
}

describe.each(["lan","relay"] as const)("%s live tools",mode=>{
 it("updates the same row from start through progress to completion",()=>{
  const h=harness(mode);
  h.notify("item.started",{type:"tool_start",toolCallId:"read",toolName:"Read",args:{path:"src/live.ts"}});
  expect(h.messages()).toHaveLength(1);
  expect(h.messages()[0]).toMatchObject({id:"read",toolName:"Read",toolStatus:"running",status:"streaming",toolArgs:{path:"src/live.ts"}});
  h.notify("tool.progress",{type:"tool_update",toolCallId:"read",partialResult:"partial"});
  expect(h.messages()[0]).toMatchObject({toolStatus:"running",status:"streaming",toolResult:"partial"});
  h.notify("item.completed",{type:"tool_end",toolCallId:"read",result:"done"});
  expect(h.messages()).toHaveLength(1);
  expect(h.messages()[0]).toMatchObject({toolStatus:"success",status:"complete",toolResult:"done"});
  h.notify("item.started",{type:"tool_start",toolCallId:"bash",toolName:"Bash",args:{command:"pnpm test"}});
  expect(h.messages().map((m:any)=>m.id)).toEqual(["read","bash"]);
  expect(h.messages()[1].toolStatus).toBe("running");
  expect(h.paints()).toBe(4);
 });
 it("restores a running snapshot and keeps it running through history merge and progress",()=>{
  const h=harness(mode);
  h.restore([{id:"tool",itemType:"tool",status:"streaming",turnId:"t",createdAt:new Date(1000).toISOString(),content:{toolCallId:"tool",toolName:"Read",args:{path:"snapshot.ts"}}}]);
  expect(h.messages()[0]).toMatchObject({toolStatus:"running",status:"streaming",turnId:"t",toolName:"Read"});
  h.notify("tool.progress",{type:"tool_update",toolCallId:"tool",partialResult:"more"});
  expect(h.messages()).toHaveLength(1);expect(h.messages()[0].toolArgs).toEqual({path:"snapshot.ts"});
  h.notify("item.completed",{type:"tool_end",toolCallId:"tool",result:"error",isError:true});
  expect(h.messages()[0]).toMatchObject({toolStatus:"error",status:"complete",isError:true});
 });
 it("keeps the active elapsed clock moving past an item boundary without repainting the transcript",()=>{
  const h=harness(mode),realNow=Date.now;
  try {
   Date.now=()=>5000;h.start();
   h.notify("item.completed",{type:"tool_end",toolCallId:"tool",result:"done"});
   expect(h.state().visibleEndedAt).toBe(2000);
   const paints=h.paints();h.tick();expect(h.clock()).toBe(5000);
   Date.now=()=>6000;h.tick();expect(h.clock()).toBe(6000);expect(h.paints()).toBe(paints);
   h.notify("turn.completed",undefined);expect(h.state()).toMatchObject({active:false,endedAt:2000});
   Date.now=()=>9000;h.tick();expect(h.clock()).toBe(9000);expect(h.state().endedAt).toBe(2000);
  } finally {Date.now=realNow;}
 });
 it("does not reuse a completed output boundary for foreground compaction",()=>{
  const h=harness(mode);
  h.notify('item.completed',{type:'message_end',message:{id:'answer',role:'assistant',content:'Before compaction'}});
  expect(h.state().visibleEndedAt).toBe(2000);
  h.notify('item.started',{type:'compaction_start',reason:'manual',progress:{id:'compact',throughMessageId:'answer'}},{occurredAt:new Date(3000).toISOString()});
  expect(h.state()).toMatchObject({active:true,startedAt:1000,visibleEndedAt:0,activity:'compaction',compactionStartedAt:3000});
  h.notify('item.completed',{type:'compaction_end',reason:'manual',ok:true,mark:{id:'compact',throughMessageId:'answer'}},{occurredAt:new Date(14000).toISOString()});
  expect(h.state()).toMatchObject({active:false,endedAt:14000});
 });
 it("keeps the full elapsed interval when compaction is recovered from status",()=>{
  const h=harness(mode);
  h.notify('item.completed',{type:'tool_end',toolCallId:'tool',result:'done'});
  h.notify('item.delta',{type:'status',status:{compactionProgress:{id:'compact',throughMessageId:'tool',phase:'running',attempt:1}}});
  expect(h.state().visibleEndedAt).toBe(0);
  h.notify('turn.interrupted',undefined,{occurredAt:new Date(26000).toISOString()});
  expect(h.state()).toMatchObject({active:false,startedAt:1000,endedAt:26000});
 });
 it("keeps envelope attribution on live child tools, progress and recovered terminal rows",()=>{
  const h=harness(mode),child={parentToolCallId:'parent-task',agentName:'explorer'};
  h.notify('item.started',{type:'tool_start',toolCallId:'child-tool',toolName:'Read',args:{path:'src/child.ts'}},child);
  h.notify('tool.progress',{type:'tool_update',toolCallId:'child-tool',partialResult:'partial'},child);
  h.notify('item.completed',{type:'tool_end',toolCallId:'child-tool',result:'done'},child);
  expect(h.messages()[0]).toMatchObject({...child,toolStatus:'success',toolName:'Read'});
  expect(h.state().visibleEndedAt).toBeFalsy();
  h.notify('item.completed',{type:'tool_end',toolCallId:'recovered-child',result:'restored'},child);
  expect(h.messages()[1]).toMatchObject({...child,toolStatus:'success'});
 });
 it("does not settle the active clock for another session or an old turn",()=>{
  const h=harness(mode);
  h.notify("turn.completed",undefined,{sessionId:"other"});
  h.notify("turn.completed",undefined,{turnId:"old"});
  expect(h.state().active).toBe(true);
 });
 it("calibrates a continuing turn clock to the server start time",()=>{
  const h=harness(mode);
  h.start();
  expect(h.state().startedAt).toBe(1000);
  h.notify("turn.started",undefined,{occurredAt:new Date(6000).toISOString()});
  expect(h.state()).toMatchObject({active:true,startedAt:6000});
  h.notify("turn.started",undefined,{occurredAt:new Date(6000).toISOString()});
  expect(h.state()).toMatchObject({active:true,startedAt:6000});
 });
 it("uses the server clock offset for elapsed ticks",()=>{
  const h=harness(mode),realNow=Date.now;
  try {
   Date.now=()=>4000;
   h.applyServerTime({serverTime:new Date(10000).toISOString()},4000,4000);
   Date.now=()=>5000;h.tick();expect(h.clock()).toBe(11000);
   h.applyServerTime({serverTime:new Date(12000).toISOString()},5000,5000);
   Date.now=()=>6000;h.tick();expect(h.clock()).toBe(13000);
   h.applyServerTime({},6000,6000);Date.now=()=>7000;h.tick();expect(h.clock()).toBe(14000);
  } finally {Date.now=realNow;}
 });
 it("formats long durations with hours and days like the desktop transcript",()=>{
  const h=harness(mode);
  expect(h.formatElapsed(67000)).toBe('1分7秒');
  expect(h.formatElapsed(3673000)).toBe('1小时1分13秒');
  expect(h.formatElapsed(3661000)).toBe('1小时1分1秒');
  expect(h.formatElapsed(90061000)).toBe('1天1小时1分1秒');
 });
});
