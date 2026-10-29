import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {conversationWindow}=await import('../../../packages/agent-runtime/src/conversation-window.ts');
const {createTranscriptReadingRuntime}=await import('../src/stores/runtime/transcript-reading-runtime.ts');
const {TRANSCRIPT_CONVERSATION_PAGE_SIZE}=await import('../src/lib/transcript-reading.ts');
const rows=Array.from({length:23},(_,i)=>[
 {id:`u${i}`,role:'user'}, {id:`a${i}`,role:'assistant'},
 {id:`g${i}`,role:'user',steering:true}, {id:`t${i}`,role:'tool'},
 {id:`n${i}`,role:'user',parentToolCallId:`t${i}`}, {id:`z${i}`,role:'assistant'},
]).flat();
test('pages contain ten full conversations including guidance and nested tools',()=>{
 assert.equal(TRANSCRIPT_CONVERSATION_PAGE_SIZE,10);
 let before=rows.length,all=[];
 for(const expected of [13,3,0]){
  const {start,end}=conversationWindow(rows,before,10);
  assert.equal(rows[start].id,`u${expected}`);all=[...rows.slice(start,end),...all];before=start;
 }
 assert.deepEqual(all,rows);
});
test('long groups, duplicate request IDs and unmarked same-turn guidance remain intact',()=>{
 const long=[{id:'u',role:'user',turnId:'t'},...Array.from({length:1200},(_,i)=>({id:`tool${i}`,role:'tool'})),{id:'g',role:'user',turnId:'t'},{id:'u',role:'user',turnId:'t'}];
 assert.deepEqual(conversationWindow(long,undefined,1),{start:0,end:long.length});
 assert.deepEqual(conversationWindow([],undefined,10),{start:0,end:0});
 assert.deepEqual(conversationWindow(rows,0,10),{start:0,end:0});
 // A cursor inside a group is rounded to a boundary, never half a reply.
 const window=conversationWindow(rows,9,1);assert.equal(window.start,6);assert.equal(window.end,12);
});
test('ordinary history requests groups, coalesces requests and preserves live tail',async()=>{
 const calls=[];let resolve;
 let state={activeSessionId:'s',messages:rows.slice(13*6),sessionHistory:{s:{messageStart:13*6,hasMoreBefore:true}},transcriptViews:{},retainedSessionIds:['s'],retainedTranscripts:{},runningSessions:{},showToast:()=>{}};
 const runtime=createTranscriptReadingRuntime({get:()=>state,set:u=>{state={...state,...(typeof u==='function'?u(state):u)};}},async(id,options)=>{calls.push(options);return new Promise(r=>{resolve=r;});});
 const live=state.messages;
 const pending=runtime.actions.loadTranscriptPage('s','before');
 await runtime.actions.loadTranscriptPage('s','before');assert.equal(calls.length,1);
 assert.deepEqual(calls[0],{messageBefore:78,conversationLimit:10,contentLimit:65536,toolContentLimit:4096,historyByteBudget:524288,historyRecordBudget:256});
 resolve({session:{messages:rows.slice(18,78),messageStart:18,messageEnd:78,hasMoreBefore:true,hasMoreAfter:true}});await pending;
 assert.equal(state.messages,live);assert.equal(state.transcriptViews.s.messages.length,120);
 assert.equal(state.transcriptViews.s.messageStart,18);
});
test('session selection and hover prefetch are bounded by the same group count',()=>{
 const s=readFileSync(new URL('../src/stores/slices/session-slice.ts',import.meta.url),'utf8');
 assert.equal((s.match(/conversationLimit: TRANSCRIPT_CONVERSATION_PAGE_SIZE/g)||[]).length,2);
 const ipc=readFileSync(new URL('../electron/main/ipc/session-ipc.ts',import.meta.url),'utf8');
 assert.match(ipc,/conversationLimit: request.conversationLimit/);
 const scroll=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
 assert.match(scroll,/historyLoadRef.current \|\| !onLoadOlder/);
 assert.match(scroll,/restoreHistoryAnchor\(el, historyAnchorRef.current\)/);
});
