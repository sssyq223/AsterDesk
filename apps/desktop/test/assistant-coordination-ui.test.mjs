import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { assistantVisibleParts, assistantToolFailure } = await import('../src/features/chat/transcript/assistant-visible-parts.ts');
const { visibleRecentExchanges } = await import('../src/features/sessions/session-collaboration-view.ts');
const mismatch = "PERMISSION_DENIED: target permission mode exceeds the sending session's authorization";
const reply = (id, content = id) => ({ kind:'message', message:{id,role:'assistant',content} });
const activity = (...messages) => ({kind:'activity',items:messages.map(message=>({message}))});
const receipt = (id='receipt-1',sessionId='worker') => ({id:'tool-'+id,role:'tool',toolName:'plugin_pi_session_orchestrator_SessionTask',toolStatus:'success',toolArgs:{action:'spawn',title:'Document check'},toolResult:{details:{accepted:true,messageId:id,sessionId}}});
const ids = parts => assistantVisibleParts(parts).map(p=>p.kind==='work-link'?'work:'+p.link.messageId:p.kind==='message'?p.message.id:p.id);

test('permission mismatch is explained from persisted, details and content envelopes without raw payloads',()=>{
 for (const message of [
  {error:{message:mismatch}},
  {toolResult:{isError:true,details:{error:mismatch}}},
  {toolResult:{content:[{type:'text',text:JSON.stringify({error:mismatch})}]}},
  {content:JSON.stringify({content:[{type:'text',text:JSON.stringify({error:mismatch})}]})},
  {toolResult:JSON.stringify({details:{error:{message:mismatch}}})},
 ]) {
  const text=assistantToolFailure(message);
  assert.match(text,/目标会话的权限高于助理/);
  assert.match(text,/已阻止这次转交/);
  assert.doesNotMatch(text,/PERMISSION_DENIED|details|助理会说明/);
 }
 assert.doesNotMatch(assistantToolFailure({error:{message:'private-token-secret'}}),/private-token-secret/);
 assert.doesNotMatch(assistantToolFailure({content:'{bad json'}),/\{bad/);
});

test('failed reuse stays before successful spawn and appended replies cannot relocate the receipt',()=>{
 const failed={id:'failed-send',role:'tool',toolStatus:'error',toolResult:{isError:true,details:{error:mismatch}}};
 const start=[reply('ack'),activity(failed,receipt()),reply('dispatched')];
 assert.deepEqual(ids(start),['ack','failed-send','work:receipt-1','dispatched']);
 const later=[...start,reply('progress'),activity(receipt()),reply('result')];
 assert.deepEqual(ids(later),['ack','failed-send','work:receipt-1','dispatched','progress','result']);
 assert.deepEqual(ids(JSON.parse(JSON.stringify(later))),ids(later));
 assert.match(assistantVisibleParts(later)[1].text,/已阻止这次转交/);
});

test('distinct receipts for the same worker keep their own anchors; failed receipts never become chips',()=>{
 const parts=[activity(receipt()),reply('between'),activity(receipt('receipt-2'),{...receipt('receipt-failed'),toolStatus:'denied'}),reply('end')];
 assert.deepEqual(ids(parts),['work:receipt-1','between','work:receipt-2','tool-receipt-failed','end']);
 assert.equal(assistantVisibleParts(parts).filter(p=>p.kind==='work-link').length,2);
});

test('sidebar excludes current receipt and deduplicates before limiting without mutating Host history',()=>{
 const rows=['current','current','a','a','b','c'].map(messageId=>({messageId,preview:'identical text',direction:'incoming'}));
 const summary={currentTask:{messageId:'current'},recentExchanges:rows};
 const original=structuredClone(summary);
 assert.deepEqual(visibleRecentExchanges(summary).map(x=>x.messageId),['a','b']);
 assert.deepEqual(summary,original);
 assert.deepEqual(visibleRecentExchanges({...summary,currentTask:{messageId:'a'}}).map(x=>x.messageId),['current','b']);
 assert.deepEqual(visibleRecentExchanges({recentExchanges:rows}).map(x=>x.messageId),['current','a']);
 assert.deepEqual(visibleRecentExchanges({currentTask:{messageId:'current'},recentExchanges:[rows[0]]}),[]);
 assert.deepEqual(visibleRecentExchanges(undefined),[]);
});

test('production renderers consume chronological links and filtered recent exchanges',()=>{
 const turn=readFileSync(new URL('../src/features/chat/transcript/AssistantTurn.tsx',import.meta.url),'utf8');
 assert.match(turn,/part\.kind === "work-link"/);
 assert.match(turn,/key=\{`work:\$\{part\.link\.messageId\}`\}/);
 assert.match(turn, /AssistantTimeMarker messageId=\{part\.messageId\}/);
 assert.doesNotMatch(turn,/assistantWorkLinks\(entry\.parts\)/);
 const hover=readFileSync(new URL('../src/features/sessions/SessionHoverCard.tsx',import.meta.url),'utf8');
 assert.match(hover,/recentExchanges\.length \?/);
 assert.match(hover,/recentExchanges\.map/);
 assert.doesNotMatch(hover,/summary\.recentExchanges\.slice/);
});

test('paused business outcome does not falsify execution status', async()=>{
 const {assistantWorkState}=await import('../src/lib/assistant-work-links.ts');
 const result={messageId:'task',status:'completed',taskOutcome:{state:'paused'}};
 assert.equal(assistantWorkState({result,recentExchanges:[]},'task'),'paused');
 for(const status of ['running','cancelled','failed','interrupted']) assert.equal(assistantWorkState({result:{...result,status},recentExchanges:[]},'task'),status);
 assert.equal(assistantWorkState({result:{messageId:'next',status:'running'},recentExchanges:[result]},'task'),'paused');
 assert.equal(assistantWorkState({result:{messageId:'task',status:'completed',text:'paused'},recentExchanges:[]},'task'),'completed');
});
