import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { assistantWorkLink, assistantWorkLinks, assistantWorkState, assistantWorkTitle } = await import('../src/lib/assistant-work-links.ts');
const { readSessionCollaboration } = await import('../electron/main/services/session-collaboration.ts');
const receipt={accepted:true,action:'send',messageId:'receipt-1',sessionId:'worker',status:'running'};
const message={role:'tool',toolName:'plugin_pi_session_orchestrator_SessionTask',toolArgs:{action:'send',kind:'task'},toolResult:{content:[{type:'text',text:JSON.stringify(receipt)}],details:receipt,isError:false}};

test('real SessionTask content/details receipt creates one link and survives JSON reload',()=>{
 const link=assistantWorkLink(JSON.parse(JSON.stringify(message)));
 assert.equal(link.messageId,'receipt-1');assert.equal(link.sessionId,'worker');
 assert.deepEqual(assistantWorkLink({...message,toolResult:{content:message.toolResult.content}}),link);
 assert.deepEqual(assistantWorkLink({...message,toolResult:JSON.stringify(message.toolResult)}),link);
 assert.deepEqual(assistantWorkLinks([{kind:'activity',items:[{message},{message}]}]),[link]);
});
test('queries, rejected/denied calls and malformed receipts never become task chips',()=>{
 for(const altered of [{toolArgs:{action:'list'}},{toolResult:{...receipt,accepted:false}},{toolResult:{...receipt,messageId:''}},{toolResult:{isError:true,details:receipt}},{toolStatus:'denied'},{status:'error'},{toolResult:'not JSON'}])assert.equal(assistantWorkLink({...message,...altered}),undefined);
 assert.equal(assistantWorkLink({...message,toolArgs:{action:'spawn',title:'Review'}}).title,'Review');
});
test('only exact durable receipt controls state, never idle or another task completion',()=>{
 assert.equal(assistantWorkState({status:'completed',result:{messageId:'other',status:'completed'},recentExchanges:[]},'receipt-1'),'unknown');
 for(const status of ['queued','running','completed','failed','cancelled','interrupted'])assert.equal(assistantWorkState({result:{messageId:'receipt-1',status},recentExchanges:[]},'receipt-1'),status);
});
test('durable read restores older tasks with one narrow Host lookup, no live worker read',async()=>{
 for(const status of ['queued','running','completed','failed','cancelled','interrupted']){
  const calls=[];
  const host={call:async(method,args)=>{calls.push([method,args]);return {message:{id:'receipt-1',targetSessionId:'worker',targetTitle:'Document check',status,content:'private instructions',result:'private report'}};}};
  const summary=await readSessionCollaboration(host,{call(){throw Error('must not query newest turn');}},'worker','receipt-1');
  assert.equal(assistantWorkState(summary,'receipt-1'),status);
  assert.equal(JSON.stringify(summary).includes('private'),false);
  assert.deepEqual(calls,[['session.collaboration.message',{messageId:'receipt-1'}]]);
 }
});
test('wrong session and deleted receipt fail closed',async()=>{
 await assert.rejects(()=>readSessionCollaboration({call:async()=>({message:{targetSessionId:'other'}})},null,'worker','receipt-1'),/does not belong/);
 await assert.rejects(()=>readSessionCollaboration({call:async()=>({})},null,'worker','receipt-1'),/does not belong/);
});
test('assistant-only task entry, retained tabs and scoped-memory rules remain wired',()=>{
 const root=new URL('../../../',import.meta.url);
 const dialog=readFileSync(new URL('../src/components/AssistantPersonaDialog.tsx',import.meta.url),'utf8');
 assert.equal((dialog.match(/role="tabpanel"/g)||[]).length,2);
 assert.ok(dialog.includes('node.tabIndex !== -1'));assert.ok(dialog.includes('ArrowRight'));
 const prompt=readFileSync(new URL('packages/agent-runtime/src/assistant-prompt.ts',root),'utf8');
 assert.ok(prompt.includes('not incidental keyword matches'));assert.ok(prompt.includes('give one brief acknowledgement before acting'));assert.ok(prompt.includes('rely on the linked task card instead of sending an acknowledgement'));
});


test('reused workers keep independent receipt titles and legacy fallbacks', () => {
 const tool = (messageId, title) => ({toolName:'plugin_pi_session_orchestrator_SessionTask',status:'success',toolArgs:{action:'send',title},toolResult:{details:{accepted:true,sessionId:'worker',messageId,title:'Old worker title'}}});
 const old = assistantWorkLink(tool('old', 'Inspect document'));
 const next = assistantWorkLink(tool('next', 'Prepare confirmation checklist'));
 assert.equal(assistantWorkTitle(old, 'Renamed worker', 'Renamed worker'), 'Inspect document');
 assert.equal(assistantWorkTitle(next, 'Inspect document', 'Inspect document'), 'Prepare confirmation checklist');
 assert.equal(old.sessionId,next.sessionId);
 assert.notEqual(old.messageId,next.messageId);
 const legacy = assistantWorkLink(tool('legacy', undefined));
 assert.equal(assistantWorkTitle(legacy, 'Summary title', 'Session title'), 'Summary title');
 assert.equal(assistantWorkTitle(legacy, undefined, 'Session title'), 'Session title');
 assert.equal(assistantWorkTitle(legacy), '已安排工作');
});
