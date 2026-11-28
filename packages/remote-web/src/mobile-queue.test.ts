import { describe, expect, it } from "vitest";
import { mobileClientHtml } from "./mobile-client";
import { groupHistoryTurns } from "../browser/history";
const source = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1" }).match(/<script>([\s\S]*)<\/script>/)![1];
function section(start: string, end: string) {
 const first = source.indexOf(start), last = source.indexOf(end, first);
 if (first < 0 || last <= first) throw Error(`Missing script section: ${start}`);
 return source.slice(first, last);
}
const normalizers = section("function messageText(", "function formatElapsed(");
function queueHarness(transport: (method: string, params: any) => Promise<any>) {
 return new Function("call", `const text=v=>String(v??'');${normalizers};
 let currentSession='s',activeTurnId='active',queueBusy=false,queuedTurns=[{id:'q',status:'queued'}];
 let transcript=new Map([['q-message',normalizeMessage({id:'q-message',role:'user',content:'Queued question',turnId:'q',status:'queued'})]]);
 const placements=[];const beginSubmittedReading=(...args)=>placements.push(args);
 const renderQueue=()=>{},renderTranscript=()=>{},showToast=()=>{};
 ${section('const submittedPrompts=', 'function queuedTurnCopy(')}
 ${section('async function sendQueuedTurnNow(', 'let queueBusy=')}
 return {send:()=>sendQueuedTurnNow({id:'q'}),cancel:()=>cancelQueuedTurn({id:'q'}),switch:()=>{currentSession='other';transcript.clear()},state:()=>({queueBusy,queuedTurns,placements,messages:[...transcript.values()].filter(visibleMessage)})};`)(transport);
}
describe("mobile queue delivery", () => {
 it("keeps pending queue records out of the transcript and prevents duplicate send", async () => {
  let resolve!: (value: any) => void; const calls: any[] = [];
  const api = queueHarness(async (method, params) => { calls.push([method, params]); return new Promise(done => resolve = done); });
  expect(api.state().messages).toEqual([]); const pending = api.send(); await api.send();
  expect(calls).toEqual([["turn/send-now", { turnId: "q", expectedTurnId: "active" }]]);
  resolve({ turn: { id: "q", status: "completed", delivery: "steered" } }); await pending;
  expect(api.state().queuedTurns).toEqual([]);
  expect(api.state().messages).toMatchObject([{ id: "q-message", steering: true, turnId: "active", status: "sent" }]);
  expect(api.state().placements).toEqual([['q-message', true]]);
  expect(api.state().queueBusy).toBe(false);
 });
 it("retains queued receipts and ignores receipts after switching sessions", async () => {
  const api = queueHarness(async () => ({ turn: { id: "q", status: "queued", delivery: "queued" } }));
  await api.send(); expect(api.state().messages).toEqual([]); expect(api.state().queuedTurns).toHaveLength(1);
  expect(api.state().placements).toEqual([]);
  let resolve!: (value: any) => void;
  const late = queueHarness(async () => new Promise(done => resolve = done)); const pending = late.send(); late.switch();
  resolve({ turn: { id: "q", status: "completed", delivery: "steered" } }); await pending;
  expect(late.state().messages).toEqual([]);
 });
 it("cancels a queued input without making its hidden bubble visible", async () => {
  const calls: any[] = [];
  const api = queueHarness(async (...args) => { calls.push(args); return {}; });
  await api.cancel(); expect(calls).toEqual([["turn/cancel", { turnId: "q" }]]);
  expect(api.state().queuedTurns).toEqual([]); expect(api.state().messages).toEqual([]);
 });
 it("does not create an empty turn or reassign current responses to queued input", () => {
  const group = new Function('AsterDeskSidebar', 'historyTurns', `${section('function groupTranscriptTurns(', 'function turnProcessMetrics(')};return groupTranscriptTurns;`)({ groupHistoryTurns }, new Map());
  const request = { id: 'request', role: 'user' }, queued = { id: 'q', role: 'user', status: 'queued' }, response = { id: 'response', role: 'assistant' };
  expect(group([request, queued, response])).toMatchObject([{ request, responses: [response] }]);
 });
 it("does not mistake a queued user item for the start of the historical turn", async () => {
  const calls: any[] = [];
  const complete = new Function("call", `const text=v=>String(v??'');${normalizers};${section('async function completeHistoryTurn(', 'async function loadOlderHistory(')}return completeHistoryTurn;`)(async (method: string, params: any) => {
   calls.push([method, params]); return { items: [{ id: 'original', itemType: 'message', content: { role: 'user', content: 'Original question' } }], hasMore: false };
  });
  const history = await complete({ items: [{ id: 'queued', itemType: 'message', content: { role: 'user', content: 'Queued question', status: 'queued' } }], hasMore: true }, 's', () => true);
  expect(calls).toHaveLength(0); expect(history.items[0].id).toBe('queued');
  expect(groupHistoryTurns(history.items.map((item: any) => ({ id: item.id, ...item.content })))).toEqual([]);
 });
});
