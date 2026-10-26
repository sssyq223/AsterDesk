import test from 'node:test';
import assert from 'node:assert/strict';
import { assistantTimeBreaks, assistantTimeLabel } from '../src/lib/assistant-time-markers.ts';
const at=(day,h=10,m=0)=>new Date(2026,9,day,h,m).toISOString();
const msg=(id,createdAt,role='user',content='hello')=>({id,createdAt,role,content});
test('strict half-hour threshold and hidden tools/thinking',()=>{
 const rows=[msg('a',at(21)),msg('b',at(21,10,30)),msg('tool',at(21,10,55),'tool'),msg('thinking',at(21,10,59),'assistant',''),msg('c',at(21,11,1),'assistant')];
 assert.deepEqual([...assistantTimeBreaks(rows).keys()],['a','c']);
});
test('midnight creates a marker even below half an hour',()=>{
 assert.deepEqual([...assistantTimeBreaks([msg('a',at(20,23,59)),msg('b',at(21,0,1))]).keys()],['a','b']);
});
test('today, current calendar week, previous week and previous year',()=>{
 const now=new Date(2026,9,21,18).getTime();
 assert.equal(assistantTimeLabel(at(21,16,59),now),'16:59');
 assert.equal(assistantTimeLabel(at(19,16,59),now),'星期一 16:59');
 assert.equal(assistantTimeLabel(at(18,16,59),now),'10月18日 16:59');
 assert.equal(assistantTimeLabel(new Date(2025,9,19,16,59).toISOString(),now),'2025年10月19日 16:59');
});
test('historical labels update relative to viewing date',()=>{
 const value=at(21,16,59);
 assert.equal(assistantTimeLabel(value,new Date(2026,9,21,18).getTime()),'16:59');
 assert.equal(assistantTimeLabel(value,new Date(2026,9,22,18).getTime()),'星期三 16:59');
 assert.equal(assistantTimeLabel(value,new Date(2026,9,26,18).getTime()),'10月21日 16:59');
});
test('prepending history recomputes first marker without creating artificial gaps',()=>{
 const tail=[msg('b',at(21,10,10)),msg('c',at(21,11))];
 assert.deepEqual([...assistantTimeBreaks(tail).keys()],['b','c']);
 assert.deepEqual([...assistantTimeBreaks([msg('a',at(21)),...tail]).keys()],['a','c']);
});
test('invalid timestamps do not suppress the next valid marker; attachment-only users count',()=>{
 const rows=[msg('bad','invalid'),{...msg('image',at(21),'user',''),attachments:[{kind:'image'}]},msg('b',at(21,10,5))];
 assert.deepEqual([...assistantTimeBreaks(rows).keys()],['image']);
 assert.equal(assistantTimeLabel('invalid'),'');
});
