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
 let currentSession='s',sessionSelection=1,activeTurnId=null,timerHandle=null,turnState={active:false,status:'',activity:''};
 const renderTranscript=()=>{},renderComposerControls=()=>{},showToast=()=>{},clearInterval=()=>{},setInterval=()=>1,updateElapsed=()=>{};
 ${section('function envelopeTime(', 'function updateElapsed(')}
 ${section('function startTimer(', 'function trackVisibleTurnBoundary(')}
 return {request:requestCompaction,state:()=>({...turnState}),
  start:(reason='manual',background=false)=>startCompaction({occurredAt:'2026-09-10T00:00:00Z'},{reason,background}),
  end:(reason='manual',ok=true)=>finishCompaction({occurredAt:'2026-09-10T00:01:00Z'},{reason,ok}),
  run:()=>{activeTurnId='active';startTimer(1000)},
  switch:()=>{currentSession='other';sessionSelection++;activeTurnId=null;turnState={active:false,status:'other',activity:''}}};`)(transport);
}
describe("mobile compaction lifecycle", () => {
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
});
