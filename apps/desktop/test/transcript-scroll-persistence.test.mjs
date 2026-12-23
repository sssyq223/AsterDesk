import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createTranscriptScrollDiagnostics } = await import('../src/lib/transcript-scroll-diagnostics.ts');
const { createTranscriptScrollPersistence } = await import('../src/lib/transcript-scroll-persistence.ts');
const state = {sessionId:'49853886-7335-414a-adeb-c09ac9bf5efa',visible:true,running:true,
  manual:false,pinned:true,reserve:false,runway:0,dockPending:false};
const record = d => d.record('native-scroll','event',state,()=>null);
function fixture(send = async () => true) {
  const d=createTranscriptScrollDiagnostics(), errors=[];
  let tick, cancelled=false;
  const p=createTranscriptScrollPersistence(d,send,{schedule:fn=>{tick=fn;return()=>{cancelled=true}},onError:e=>errors.push(e)});
  d.start();
  return {d,p,errors,tick:()=>tick(),cancelled:()=>cancelled};
}

test('timer and stop automatically flush detached allowlisted batches without user export', async()=>{
  const batches=[];const f=fixture(async b=>{batches.push(b);return true});
  record(f.d);f.tick();await f.p.flush();
  assert.equal(batches.length,1);assert.equal(batches[0].samples.length,1);
  assert.equal(batches[0].version,1);assert.match(batches[0].capture,/^[a-f0-9-]{36}$/i);
  assert.ok(batches[0].startedAt>0);
  batches[0].samples[0].scrollTop=-9;assert.equal(f.d.read().samples[0].scrollTop,undefined);
  record(f.d);f.d.stop();await f.p.flush();assert.equal(batches.length,2);
  await f.p.dispose();assert.equal(f.cancelled(),true);
  f.d.start();record(f.d);await f.p.flush();assert.equal(batches.length,2);
});

test('blocked IPC keeps only one request and 80 queued samples and reports dropped rows',async()=>{
  const batches=[];let resolve;
  const f=fixture(b=>{batches.push(b);return batches.length===1?new Promise(done=>{resolve=done}):Promise.resolve(true)});
  for(let i=0;i<250;i++)record(f.d);
  assert.equal(batches.length,1);assert.equal(batches[0].samples.length,80);
  resolve(true);await f.p.flush();await f.p.dispose();
  assert.equal(batches.length,2);assert.equal(batches[1].samples.length,80);assert.equal(batches[1].dropped,90);
  assert.equal(batches[1].samples.at(-1).sequence,160);
});

test('failed IPC remains visible and next successful batch accounts for lost rows',async()=>{
  const batches=[];const f=fixture(async b=>{batches.push(b);return batches.length!==1});
  record(f.d);await f.p.flush();assert.equal(f.errors.length,1);
  record(f.d);await f.p.flush();assert.equal(batches[1].dropped,1);
  await f.p.dispose();
});

test('new manual capture replaces unsent old rows and receives a different capture id',async()=>{
  const batches=[];const f=fixture(async b=>{batches.push(b);return true});
  record(f.d);await f.p.flush();record(f.d);f.d.start();record(f.d);await f.p.flush();
  assert.equal(batches.length,2);assert.notEqual(batches[0].capture,batches[1].capture);
  assert.equal(batches[1].samples.length,1);assert.equal(batches[1].samples[0].sequence,1);
  await f.p.dispose();
});

test('late rejection from an old capture cannot change the new capture drop count',async()=>{
  const batches=[];let resolve;
  const f=fixture(b=>{batches.push(b);return batches.length===1?new Promise(done=>{resolve=done}):Promise.resolve(true)});
  record(f.d);const old=f.p.flush();f.d.start();record(f.d);resolve(false);await old;await f.p.flush();
  assert.equal(batches[1].dropped,0);assert.notEqual(batches[0].capture,batches[1].capture);
  await f.p.dispose();
});


test('large row snapshots split into ordered byte-bounded batches without losing rows',async()=>{
  let emit;const batches=[];
  const diagnostics={subscribeRecords:fn=>{emit=fn;return()=>{}},subscribe:()=>()=>{}};
  const p=createTranscriptScrollPersistence(diagnostics,async b=>{batches.push(b);return true},
    {schedule:()=>()=>{},onError:e=>assert.fail(String(e))});
  const row={id:1,kind:'assistant',change:'changed',index:0,beforeIndex:0,
    top:330.6875,height:7364.125,beforeTop:72,beforeHeight:7105.4375,
    blocks:3,parts:4,expanded:2,collapsed:1,text:1,thinking:1,tools:2};
  for(let i=0;i<80;i++)emit({...state,sequence:i+1,time:i,source:'detail-replace',stage:'after',
    rowDiff:{phase:'detail-after',baseline:1,total:40,omitted:0,rows:Array.from({length:40},(_,j)=>({...row,id:j+1,index:j}))}});
  await p.dispose();
  assert.ok(batches.length>1);
  assert.deepEqual(batches.flatMap(b=>b.samples.map(s=>s.sequence)),Array.from({length:80},(_,i)=>i+1));
  for(const b of batches){assert.ok(Buffer.byteLength(JSON.stringify(b))+1<=64*1024);assert.equal(b.dropped,0);}
});
