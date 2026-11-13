import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function fixture() {
  const source=readFileSync(new URL('../src/lib/browser-switch-diagnostics.ts',import.meta.url),'utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const exports={},rows=[];let trace;
  vm.runInNewContext(code,{exports,performance:{now:()=>10},require:()=>({
    currentSwitchTrace:()=>trace,recordSwitchStage:(owner,stage,fields)=>rows.push({trace:owner.id,stage,...fields}),
  })});
  return {exports,rows,setTrace:value=>{trace=value}};
}

test('guest probes are opt-in, bounded while hung, and retain their originating switch',async()=>{
  const f=fixture();let resolve,calls=0;
  const guest={executeJavaScript:()=>{calls++;return new Promise(r=>{resolve=r})}};
  f.exports.probeBrowserSwitch(guest,1);assert.equal(calls,0);
  f.setTrace({id:1});f.exports.probeBrowserSwitch(guest,1);await new Promise(setImmediate);
  f.setTrace({id:2});for(let i=0;i<100;i++)f.exports.probeBrowserSwitch(guest,1);
  assert.equal(calls,1);
  resolve({guestFrameMs:17,guestLongTasks:2,url:'secret',content:'secret',loadEndMs:Infinity});
  await new Promise(setImmediate);
  const row=f.rows.find(r=>r.stage==='guest-probe-end');assert.equal(row.trace,1);assert.equal(row.guestFrameMs,17);
  assert.doesNotMatch(JSON.stringify(row),/secret|Infinity/);
  f.exports.probeBrowserSwitch(guest,1);await new Promise(setImmediate);assert.equal(calls,2);
  resolve({});await new Promise(setImmediate);
  f.exports.probeBrowserSwitch(guest,1);assert.equal(calls,2);
});

test('guest execution failure is nonfatal and permits a dom-ready retry',async()=>{
  const f=fixture();f.setTrace({id:1});let calls=0;
  const guest={executeJavaScript:()=>{calls++;throw Error('private page error')}};
  f.exports.probeBrowserSwitch(guest,1);await new Promise(setImmediate);
  f.exports.probeBrowserSwitch(guest,1);await new Promise(setImmediate);
  assert.equal(calls,2);assert.equal(f.rows.filter(r=>r.ok===false).length,2);
  assert.doesNotMatch(JSON.stringify(f.rows),/private/);
});

test('the page probe returns its own frame delay and bounded task metadata without reading content',async()=>{
  const f=fixture();const page={},frames=[];let now=100,observe;
  const sandbox={window:page,performance:{now:()=>now,timeOrigin:12345,getEntriesByType:()=>[{loadEventEnd:75}]},
    requestAnimationFrame:fn=>frames.push(fn),PerformanceObserver:class{constructor(fn){observe=fn}observe(){}}};
  const pending=vm.runInNewContext(f.exports.BROWSER_SWITCH_PROBE,sandbox);
  observe({getEntries:()=>Array.from({length:100},(_,i)=>({startTime:100,duration:i}))});
  now=116;frames.shift()();now=132;frames.shift()();
  const result=await pending;
  assert.equal(result.guestFrameMs,32);assert.equal(result.navigationStartMs,12345);
  assert.equal(result.loadEndMs,75);assert.equal(result.guestLongTasks,64);assert.equal(result.guestLongTaskMaxMs,99);
  assert.equal('url' in result,false);
});
