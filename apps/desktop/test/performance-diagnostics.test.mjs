import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { sanitizePerformanceRecord, createPerformanceWriter } = await import('../electron/main/performance-diagnostics.ts');

test('performance logs only accept fixed fields and enum values', () => {
  assert.equal(sanitizePerformanceRecord({event:'rpc-end',operation:'asterdesk/session/delete',durationMs:2300}).operation,'asterdesk/session/delete');
  const clean = sanitizePerformanceRecord({ event:'sample', heapBytes:123, sessionId:'12345678-1234-1234-1234-123456789abc',
    phase:'waiting-model', content:'secret', args:{token:'secret'}, error:'secret', operation:'asterdesk/secret',
    lastRole:'secret', inputKind:'secret', durationMs:Infinity, rendererId:'secret' });
  assert.equal(clean.heapBytes,123);assert.equal(clean.phase,'waiting-model');
  assert.doesNotMatch(JSON.stringify(clean),/secret|Infinity|content|token|error/);
  for(const x of [null,{}, {event:'secret'}])assert.equal(sanitizePerformanceRecord(x),null);
});

test('writer rotates four bounded files and tolerates disk failure', async () => {
  const dir=await mkdtemp(join(tmpdir(),'asterdesk-performance-test-'));
  try {
    const write=createPerformanceWriter(dir,'run','test',1024);
    for(let i=0;i<60;i++) assert.equal(await write('renderer',[{event:'sample',heapBytes:i,content:'secret'}]),true);
    const names=await readdir(join(dir,'logs'));assert.equal(names.length,4);
    for(const name of names){const text=await readFile(join(dir,'logs',name),'utf8');assert.ok(Buffer.byteLength(text)<=1024);assert.doesNotMatch(text,/secret/);for(const line of text.trim().split('\n'))assert.equal(JSON.parse(line).version,1);}
    assert.equal(await write('renderer',Array(65).fill({event:'sample'})),false);
    const blocked=join(dir,'blocked');await writeFile(blocked,'not a directory');
    assert.equal(await createPerformanceWriter(blocked,'run','test')('main',[{event:'start'}]),false);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

function fixture(sendOverride) {
  const source=readFileSync(new URL('../src/lib/performance-diagnostics.ts',import.meta.url),'utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports={};const intervals=new Map(),listeners=new Map(),frames=new Map(),sent=[];
  let id=0,now=0,disconnected=false,observe;
  const doc={visibilityState:'visible',hasFocus:()=>true,querySelectorAll:()=>({length:2}),
    addEventListener:(key,fn)=>listeners.set(key,fn),removeEventListener:key=>listeners.delete(key)};
  const win={setInterval:(fn,ms)=>{intervals.set(++id,{fn,ms});return id},clearInterval:id=>intervals.delete(id),
    addEventListener:(key,fn)=>listeners.set(key,fn),removeEventListener:key=>listeners.delete(key)};
  class Element { closest(selector){return selector==='.composer-input'?this:null;} }
  class KeyboardEvent {constructor(){this.type='keydown';this.key='Enter';this.target=new Element();this.timeStamp=now;}}
  vm.runInNewContext(code,{exports,performance:{now:()=>now,timeOrigin:0,memory:{usedJSHeapSize:100,jsHeapSizeLimit:1000}},
    crypto:{randomUUID:()=> '12345678-1234-1234-1234-123456789abc'},Date,document:doc,window:win,Element,KeyboardEvent,
    requestAnimationFrame:fn=>{frames.set(++id,fn);return id},cancelAnimationFrame:id=>frames.delete(id),
    PerformanceObserver:class{constructor(fn){observe=fn}observe(){}disconnect(){disconnected=true}}});
  const stop=exports.installPerformanceDiagnostics(()=>({running:false,messages:1,retainedPanes:1,retainedMessages:1,readingViews:0,runningSessions:0,lastContentChars:0,activityAgeMs:0,retryAttempt:0}),rows=>{sent.push(rows);return sendOverride?sendOverride(rows):Promise.resolve(true)});
  return {exports,stop,sent,listeners,intervals,frames,disconnected:()=>disconnected,
    tick:async(ms)=>{now+=ms;for(const x of [...intervals.values()])if(x.ms===ms)x.fn();await new Promise(setImmediate)},
    longTask:()=>observe({getEntries:()=>[{startTime:now,duration:400}]}),
    frame:()=>{const batch=[...frames.values()];frames.clear();for(const fn of batch)fn();},enter:()=>listeners.get('keydown')(new KeyboardEvent())};
}

test('delete RPC timing accepts positional session IDs without capturing message content',async()=>{
  const f=fixture();
  const id='12345678-1234-1234-1234-123456789abc';
  const finish=f.exports.beginPerformanceRpc('asterdesk/session/delete',id);
  assert.equal(typeof finish,'function');
  await f.tick(5000);finish(true);await f.tick(5000);
  const row=f.sent.flat().find(row=>row.event==='rpc-end'&&row.operation==='asterdesk/session/delete');
  assert.equal(row.sessionId,id);assert.equal(row.durationMs,5000);assert.equal(row.ok,true);f.stop();
});

test('main diagnostic IPC is opt-in, sender-guarded and rate-limited',async()=>{
  const code=ts.transpileModule(readFileSync(new URL('../electron/main/ipc/performance-diagnostics-ipc.ts',import.meta.url),'utf8'),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  for(const enabled of [false,true]){
    let handler,timer,now=0,quit;const writes=[],power=new Map(),exports={};
    vm.runInNewContext(code,{exports,process:{pid:42,memoryUsage:()=>({heapUsed:2,rss:3})},performance:{now:()=>now},
      setInterval:fn=>{timer=fn;return {unref(){}}},clearInterval:()=>{timer=null},
      require:name=>{
        if(name==='electron')return{app:{commandLine:{hasSwitch:()=>enabled},getAppPath:()=>enabled?String.raw`D:\releases\release-20261110-v0.16.9\resources\app.asar`:'/release-20261110-v0.16.9/resources/app.asar',getVersion:()=> 'test',getAppMetrics:()=>[],once:(_,fn)=>{quit=fn}},powerMonitor:{on:(k,f)=>power.set(k,f),removeListener:k=>power.delete(k)}};
        if(name==='node:crypto')return{randomUUID:()=> 'run'};
        if(name==='node:perf_hooks')return{monitorEventLoopDelay:()=>({enable(){},disable(){},reset(){},max:0,percentile:()=>0})};
        if(name==='@asterdesk/shared')return{IPC:{invoke:{performanceDiagnostics:'perf'}}};
        if(name==='../performance-diagnostics')return{createPerformanceWriter:(_dir,_run,build)=>{assert.equal(build,'20261110-v0.16.9');return async(source,rows)=>{writes.push({source,rows});return true}}};
        throw Error(name);
      }});
    exports.registerPerformanceDiagnostics({registrar:{handleWithEvent:(_,fn)=>{handler=fn},assertMainWindowSender:e=>{if(e!=='main')throw Error('denied')}},dataDir:'unused',getMainWindow:()=>null});
    await assert.rejects(handler('other'),/denied/);
    assert.equal((await handler('main')).enabled,enabled);
    assert.equal(await handler('main',Array(65).fill({event:'sample'})),false);
    assert.equal(await handler('main',[{event:'sample'}]),enabled);
    if(enabled){assert.equal(await handler('main',[{event:'sample'}]),false);now=16000;timer();assert.ok(writes.some(w=>w.source==='main'&&w.rows[0].event==='sample'));quit();assert.equal(timer,null);assert.equal(power.size,0);}
    else{assert.equal(writes.length,0);assert.equal(timer,undefined);assert.equal(power.size,0);}
  }
});

test('captures slow work and request lifecycle without content, then cleans up',async()=>{
  const h=fixture();h.longTask();h.enter();
  const finish=h.exports.beginPerformanceRpc('asterdesk/agent/prompt');assert.equal(typeof finish,'function');
  await h.tick(15000);finish(true);
  h.exports.recordPerformanceAgentEvent({sessionId:'12345678-1234-1234-1234-123456789abc',event:{type:'message_update',deltaText:'secret',message:{content:'secret'}}});
  h.exports.recordPerformanceAgentEvent({sessionId:'12345678-1234-1234-1234-123456789abc',event:{type:'message_update',deltaText:'secret again',message:{}}});
  await h.tick(5000);
  const rows=h.sent.flat();assert.ok(rows.some(r=>r.longTaskMaxMs===400));
  assert.ok(rows.some(r=>r.event==='rpc-pending'&&r.durationMs===15000));
  assert.ok(rows.some(r=>r.event==='rpc-end'&&r.ok));assert.ok(rows.some(r=>r.event==='send-attempt'));
  assert.equal(rows.filter(r=>r.runtimeEvent==='first-output').length,1);assert.doesNotMatch(JSON.stringify(rows),/secret/);
  h.stop();assert.equal(h.intervals.size,0);assert.equal(h.listeners.size,0);assert.equal(h.frames.size,0);assert.ok(h.disconnected());
  assert.equal(h.exports.beginPerformanceRpc('asterdesk/agent/prompt'),undefined);
});

test('a hung diagnostics IPC cannot create an unbounded queue of IPCs or tracked calls',async()=>{
  const h=fixture(()=>new Promise(()=>{}));
  for(let i=0;i<1000;i++)h.exports.beginPerformanceRpc('asterdesk/agent/prompt');
  for(let i=0;i<20;i++){await h.tick(15000);await h.tick(5000);}
  assert.equal(h.sent.length,1);assert.ok(h.sent[0].length<=64);
  assert.equal(h.exports.beginPerformanceRpc('asterdesk/agent/prompt'),undefined);
  h.stop();assert.equal(h.intervals.size,0);
  const next=fixture();assert.equal(typeof next.exports.beginPerformanceRpc('asterdesk/agent/prompt'),'function');next.stop();
});


test('switch phases correlate independently and cancelled frame callbacks cannot label a newer session', async () => {
  const f=fixture();
  const a=f.exports.beginSessionSwitch('12345678-1234-1234-1234-123456789abc');
  f.exports.recordSwitchFrames(a,'cache-frame');
  f.longTask();
  const b=f.exports.beginSessionSwitch('12345678-1234-1234-1234-123456789abd');
  f.exports.recordSwitchFrames(b,'detail-frame');
  f.frame();f.frame();
  f.exports.recordSwitchStage(a,'detail-received');
  await f.tick(5000);
  const rows=f.sent.flat().filter(r=>r.event==='switch');
  assert.equal(rows.filter(r=>r.stage==='cache-frame').length,0);
  assert.equal(rows.find(r=>r.stage==='detail-frame').traceId,b.id);
  assert.equal(rows.find(r=>r.stage==='detail-received').traceId,a.id);
  assert.equal(rows.find(r=>r.stage==='renderer-longtask').traceId,a.id);
  for(const row of rows)assert.equal(sanitizePerformanceRecord(row).traceId,row.traceId);
  await f.tick(15000);assert.equal(f.exports.currentSwitchTrace(),undefined);
  f.stop();assert.equal(f.exports.beginSessionSwitch('test'),undefined);assert.equal(f.exports.currentSwitchTrace(),undefined);
});

test('switch tracing bounds diagnostic volume and cleans pending frames on stop', async () => {
  const f=fixture();const trace=f.exports.beginSessionSwitch('12345678-1234-1234-1234-123456789abc');
  for(let i=0;i<1000;i++)f.exports.recordSwitchStage(trace,'guest-snapshot',{revision:i});
  f.exports.recordSwitchFrames(trace,'cache-frame');
  await f.tick(5000);await f.tick(5000);
  assert.equal(f.sent.flat().filter(r=>r.event==='switch').length,120);
  f.stop();assert.equal(f.frames.size,0);
  const clean=sanitizePerformanceRecord({event:'switch',stage:'guest-probe-end',traceId:1,durationMs:120,guestFrameMs:16,url:'private',title:'private',script:'private',stageExtra:'private'});
  assert.equal(clean.guestFrameMs,16);assert.doesNotMatch(JSON.stringify(clean),/private/);
});
