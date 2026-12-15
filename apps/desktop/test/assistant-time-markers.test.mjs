import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { assistantTimeBreaks, assistantTimeLabel } = await import('../src/lib/assistant-time-markers.ts');
const { assistantVisibleParts } = await import('../src/features/chat/transcript/assistant-visible-parts.ts');
const at=(day,h=10,m=0)=>new Date(2026,9,day,h,m).toISOString();
const msg=(id,createdAt,role='user',content='hello')=>({id,createdAt,role,content});
test('inclusive five-minute threshold and hidden tools/thinking',()=>{
 const rows=[msg('a',at(21)),msg('b',at(21,10,4)),msg('tool',at(21,10,7),'tool'),msg('thinking',at(21,10,8),'assistant',''),msg('c',at(21,10,9),'assistant')];
 assert.deepEqual([...assistantTimeBreaks(rows).keys()],['a','c']);
});
test('midnight creates a marker even below five minutes',()=>{
 assert.deepEqual([...assistantTimeBreaks([msg('a',at(20,23,59)),msg('b',at(21,0,1))]).keys()],['a','b']);
});
test('today, yesterday, current calendar week, previous week and previous year',()=>{
 const now=new Date(2026,9,21,18).getTime();
 assert.equal(assistantTimeLabel(at(21,16,59),now),'今天 16:59');
 assert.equal(assistantTimeLabel(at(18,16,59),Date.parse(at(19))),'昨天 16:59');
 assert.equal(assistantTimeLabel('2025-12-31T23:59:59', Date.parse('2026-01-01T00:01:00')), '昨天 23:59');
 assert.equal(assistantTimeLabel(at(19,16,59),now),'星期一 16:59');
 assert.equal(assistantTimeLabel(at(18,16,59),now),'10月18日 16:59');
 assert.equal(assistantTimeLabel(new Date(2025,9,19,16,59).toISOString(),now),'2025年10月19日 16:59');
});
test('historical labels update relative to viewing date',()=>{
 const value=at(21,16,59);
 assert.equal(assistantTimeLabel(value,new Date(2026,9,21,18).getTime()),'今天 16:59');
 assert.equal(assistantTimeLabel(value,new Date(2026,9,22,18).getTime()),'昨天 16:59');
 assert.equal(assistantTimeLabel(value,new Date(2026,9,26,18).getTime()),'10月21日 16:59');
});
test('prepending history recomputes first marker without creating artificial gaps',()=>{
 const tail=[msg('b',at(21,10,4)),msg('c',at(21,11))];
 assert.deepEqual([...assistantTimeBreaks(tail).keys()],['b','c']);
 assert.deepEqual([...assistantTimeBreaks([msg('a',at(21)),...tail]).keys()],['a','c']);
});
test('invalid timestamps do not suppress the next valid marker; attachment-only users count',()=>{
 const rows=[msg('bad','invalid'),{...msg('image',at(21),'user',''),attachments:[{kind:'image'}]},msg('b',at(21,10,4))];
 assert.deepEqual([...assistantTimeBreaks(rows).keys()],['image']);
 assert.equal(assistantTimeLabel('invalid'),'');
});

const dispatch=(id,createdAt,receipt=id)=>({...msg(id,createdAt,'tool',''),toolName:'plugin_pi_session_orchestrator_SessionTask',toolStatus:'success',toolArgs:{action:'send',title:'Test'},toolResult:{details:{accepted:true,messageId:receipt,sessionId:'worker'}}});
test('dispatch-only turns own the time break before later cards and replies',()=>{
 const first=dispatch('tool-1',at(21,13,4)), second=dispatch('tool-2',at(21,13,5));
 const before=[msg('history',at(21,11)),first];
 const after=[...before,second,msg('reply',at(21,13,5),'assistant')];
 assert.deepEqual([...assistantTimeBreaks(before).keys()],['history','tool-1']);
 assert.deepEqual([...assistantTimeBreaks(after).keys()],['history','tool-1']);
 assert.deepEqual([...assistantTimeBreaks(after,new Set(['tool-1'])).keys()],['history','tool-2']);
 assert.deepEqual([...assistantTimeBreaks(after,new Set(['tool-1','tool-2'])).keys()],['history','reply']);
 const cards=assistantVisibleParts([{kind:'activity',items:[{message:first},{message:second}]}]);
 assert.deepEqual(cards.map(p=>p.messageId),['tool-1','tool-2']);
 assert.equal(assistantTimeBreaks(after).get(cards[0].messageId),first.createdAt);
 assert.equal(assistantTimeBreaks(after).get(cards[1].messageId),undefined);
 assert.deepEqual([...assistantTimeBreaks([first,second]).keys()],['tool-1']);
});
test('cards preserve inclusive five-minute and midnight breaks',()=>{
 assert.deepEqual([...assistantTimeBreaks([dispatch('a',at(21)),dispatch('b',at(21,10,4)),dispatch('c',at(21,10,9))]).keys()],['a','c']);
 assert.deepEqual([...assistantTimeBreaks([dispatch('a',at(20,23,59)),dispatch('b',at(21,0,1))]).keys()],['a','b']);
});
test('hidden lookups, failed dispatches and duplicate receipts do not consume breaks',()=>{
 const first=dispatch('a',at(21));
 const hidden=[{...dispatch('status',at(21,10,20)),toolArgs:{action:'status'}},{...dispatch('failed',at(21,10,21)),toolStatus:'error'},{...dispatch('error',at(21,10,22)),error:{message:'failure'}},dispatch('duplicate',at(21,10,23),'a')];
 assert.deepEqual([...assistantTimeBreaks([first,...hidden,dispatch('b',at(21,10,31))]).keys()],['a','b']);
});
