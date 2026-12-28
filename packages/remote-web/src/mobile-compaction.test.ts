import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
 const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
 if (first < 0 || last < first) throw Error(`Missing script section ${start}`);
 return source.slice(first, last);
}
function harness(transport: (...args: any[]) => Promise<any>) {
 return new Function("call", `
 let currentSession='s',currentSessionMeta=null,sessionSelection=1,activeTurnId=null,timerHandle=null,turnState={active:false,status:'',activity:''};
 let transcript=new Map();const visibleMessage=(message)=>message&&message.status!=='queued';
 const renderTranscript=()=>{},renderComposerControls=()=>{},showToast=()=>{},clearInterval=()=>{},setInterval=()=>1,updateElapsed=()=>{};
 ${section('function envelopeTime(', 'function updateElapsed(')}
 ${section('function startTimer(', 'function trackVisibleTurnBoundary(')}
 return {request:requestCompaction,sync:(status)=>syncCompactionProgress(status,{turnId:activeTurnId}),state:()=>({...turnState}),
  start:(reason='manual',background=false,progress=undefined)=>startCompaction({occurredAt:'2026-09-10T00:00:00Z',turnId:activeTurnId},{reason,background,progress}),
  end:(reason='manual',ok=true,mark=undefined,background=false)=>finishCompaction({occurredAt:'2026-09-10T00:01:00Z',turnId:activeTurnId},{reason,ok,mark,background}),
  append:(message)=>transcript.set(message.id,message),rows:()=>positionCompactionMessages([...transcript.values()]),
  run:()=>{activeTurnId='active';startTimer(1000)},
  switch:()=>{currentSession='other';sessionSelection++;activeTurnId=null;turnState={active:false,status:'other',activity:''}}};`)(transport);
}
describe("mobile compaction lifecycle", () => {
 it("restores a missed compaction start from status without resetting the main turn timer", () => {
  const api=harness(async()=>({}));api.run();
  api.append({id:'boundary',role:'assistant',turnId:'active',text:'before'});
  api.sync({compactionProgress:{id:'recovered',throughMessageId:'boundary',phase:'running',attempt:1}});
  expect(api.state()).toMatchObject({active:true,startedAt:1000,activity:'compaction',status:'正在压缩上下文…'});
  expect(api.rows().filter(row=>row.role==='compaction')).toMatchObject([{id:'compaction-recovered',status:'streaming',throughMessageId:'boundary'}]);
  api.start('threshold',false,{id:'recovered',throughMessageId:'boundary',phase:'running'});
  expect(api.rows().filter(row=>row.role==='compaction')).toHaveLength(1);
  api.end('threshold',true,{id:'recovered',throughMessageId:'boundary',summary:'done'});
  api.sync({compactionProgress:{id:'recovered',throughMessageId:'boundary',phase:'running'}});
  expect(api.rows().filter(row=>row.role==='compaction')).toMatchObject([{status:'complete',text:'上下文压缩完成'}]);
 });
 it.each(['failed','interrupted'])("restores terminal %s compaction progress", phase => {
  const api=harness(async()=>({}));api.run();
  api.sync({compactionProgress:{id:'c',throughMessageId:'boundary',phase:'running'}});
  api.sync({compactionProgress:{id:'c',throughMessageId:'boundary',phase}});
  expect(api.rows()).toMatchObject([{role:'compaction',status:'complete',text:phase==='failed'?'上下文压缩失败':'上下文压缩已中断'}]);
  expect(api.state()).toMatchObject({active:true,activity:'',startedAt:1000});
 });
 it("does not restart compaction when completion precedes the RPC receipt", async () => {
  let resolve!: (value: any) => void; const calls: any[] = [];
  const api = harness(async (...args) => { calls.push(args); return new Promise(done => resolve = done); });
  const pending = api.request(); expect(api.state()).toMatchObject({ active: true, activity: 'compaction' });
  await api.request(); expect(calls).toEqual([['session/compact', { sessionId: 's' }]]);
  api.start(); api.end(); const completed = api.state();
  resolve({ accepted: true }); await pending;
  expect(api.state()).toEqual(completed); expect(api.state()).toMatchObject({ active: false, status: '上下文压缩完成' });
 });
 it("keeps an early accepted receipt running only until the end event", async () => {
  const api = harness(async () => ({ accepted: true })); await api.request();
  expect(api.state().active).toBe(true); api.start(); api.end(); expect(api.state().active).toBe(false);
 });
 it("settles rejected and failed requests without leaving the stop button active", async () => {
  const rejected = harness(async () => ({ accepted: false })); await rejected.request();
  expect(rejected.state()).toMatchObject({ active: false, status: '暂时无法压缩' });
  const failed = harness(async () => { throw Error('failed'); }); await failed.request();
  expect(failed.state()).toMatchObject({ active: false, status: '上下文压缩失败' });
 });
 it("does not let late success or failure affect another session", async () => {
  for (const failure of [false, true]) {
   let settle!: () => void;
   const api = harness(async () => new Promise((resolve, reject) => settle = () => failure ? reject(Error('late')) : resolve({ accepted: true })));
   const pending = api.request(); api.switch(); settle(); await pending;
   expect(api.state()).toMatchObject({ active: false, status: 'other' });
  }
 });
 it("resumes the active turn after automatic compaction and ignores background preparation", () => {
  const api = harness(async () => ({})); api.run(); const working = api.state();
  api.start('threshold', true); expect(api.state()).toEqual(working);
  api.start('threshold'); expect(api.state().activity).toBe('compaction');
  api.end('threshold'); expect(api.state()).toMatchObject({ active: true, activity: 'turn', status: '正在工作', startedAt: 1000 });
 });
 it("keeps the start boundary after later replies and completion with a different checkpoint id", () => {
  const api=harness(async()=>({}));api.run();api.append({id:'a',role:'assistant',text:'before'});
  api.start('threshold',false,{id:'attempt',throughMessageId:'a'});api.append({id:'b',role:'tool',text:'after'});
  expect(api.rows().map(row=>row.id)).toEqual(['a','compaction-attempt','b']);
  api.end('threshold',true,{id:'checkpoint',throughMessageId:'a'});
  expect(api.rows().map(row=>row.id)).toEqual(['a','compaction-checkpoint','b']);
  expect(api.rows()[1]).toMatchObject({status:'complete',text:'上下文压缩完成'});
 });
 it("uses the actual start position without progress and retains repeated compactions in order", () => {
  const api=harness(async()=>({}));api.append({id:'a',role:'assistant',text:'before'});api.start();
  api.append({id:'b',role:'assistant',text:'after'});api.end('manual',true,{id:'one'});
  api.start('manual',false,{id:'two',throughMessageId:'a'});api.end('manual',true,{id:'two'});
  expect(api.rows().map(row=>row.id)).toEqual(['a','compaction-one','compaction-two','b']);
 });
 it("deduplicates repeated start/end events and adopts server progress for the pending request", async () => {
  const api=harness(async()=>({accepted:true}));api.append({id:'a',role:'assistant',text:'before'});await api.request();
  api.start('manual',false,{id:'attempt',throughMessageId:'a'});api.start('manual',false,{id:'attempt',throughMessageId:'a'});
  api.end('manual',true,{id:'done',throughMessageId:'a'});api.end('manual',true,{id:'done',throughMessageId:'a'});
  expect(api.rows().filter(row=>row.role==='compaction')).toHaveLength(1);
  expect(api.rows()[1]).toMatchObject({status:'complete',throughMessageId:'a'});
 });
 it("settles the timeline record on rejected and failed requests", async () => {
  for(const call of [async()=>({accepted:false}),async()=>{throw Error('failed')}]){
   const api=harness(call);await api.request();expect(api.rows()).toHaveLength(1);
   expect(api.rows()[0]).toMatchObject({status:'complete',text:'上下文压缩失败'});
  }
 });
 it("keeps a compaction before the first message and ignores background completion", () => {
  const api=harness(async()=>({}));api.start();api.append({id:'a',role:'assistant',text:'after'});
  const before=api.rows();api.end('threshold',true,undefined,true);expect(api.rows()).toEqual(before);
  api.end('manual',true,{id:'empty-done'});expect(api.rows()[0].role).toBe('compaction');expect(api.rows()[1].id).toBe('a');
 });
 it("ignores stale failed compaction status from an earlier attempt without relabeling manual compaction as working", async () => {
  let resolve!: (value: any) => void;
  const api = harness(async () => new Promise(done => resolve = done));
  api.append({ id: 'a', role: 'assistant', text: 'before' });
  const pending = api.request();
  expect(api.state()).toMatchObject({ active: true, activity: 'compaction', status: '正在压缩上下文…', standaloneCompaction: true });
  // Stale status carrying a previous failed attempt's compactionProgress arrives before the new compaction_start.
  api.sync({ compactionProgress: { id: 'old-failed', throughMessageId: 'a', phase: 'failed', attempt: 1 } });
  expect(api.state()).toMatchObject({ active: true, activity: 'compaction', status: '正在压缩上下文…', standaloneCompaction: true });
  // Once the new compaction_start attaches its progress id, a matching failure settles cleanly instead of showing 正在工作.
  api.start('manual', false, { id: 'new-run', throughMessageId: 'a', phase: 'running' });
  api.sync({ compactionProgress: { id: 'old-failed', throughMessageId: 'a', phase: 'failed', attempt: 1 } });
  expect(api.state()).toMatchObject({ active: true, activity: 'compaction', status: '正在压缩上下文…' });
  api.sync({ compactionProgress: { id: 'new-run', throughMessageId: 'a', phase: 'failed', attempt: 1 } });
  expect(api.state()).toMatchObject({ active: false, activity: 'compaction', status: '上下文压缩失败' });
  resolve({ accepted: true }); await pending;
 });
});
