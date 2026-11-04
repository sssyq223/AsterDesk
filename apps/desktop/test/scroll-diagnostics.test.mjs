import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { register } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { sanitizeScrollDiagnostics, createScrollDiagnosticWriter } = await import('../electron/main/scroll-diagnostics.ts');
const row = () => ({ event:'frame', ms:12, top:100, height:2000, viewport:800, width:900, body:2000, inset:200, count:10, loading:false, more:true, running:false, older:false });
const batch = () => ({ capture:'12345678-1234-1234-1234-123456789abc', startedAt:Date.now(), samples:[row()] });
test('only geometry and fixed event tags survive the host boundary',()=>{
 const input=batch();input.text='secret';input.sessionId='secret';input.samples[0].message='secret';
 const clean=sanitizeScrollDiagnostics(input);assert.ok(clean);assert.doesNotMatch(JSON.stringify(clean),/secret|sessionId|message/);
 for(const value of [null,{}, {...batch(),samples:Array(121).fill(row())}, {...batch(),capture:'../../arbitrary'}, {...batch(),samples:[{...row(),event:'message body'}]}, {...batch(),samples:[{...row(),top:NaN}]}, {...batch(),samples:[{...row(),loading:'body'}]}])assert.equal(sanitizeScrollDiagnostics(value),null);
});
test('writer persists sanitized batches, rotates and bounds both files',async()=>{
 const root=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'scroll-log-test-'));
 try{const write=createScrollDiagnosticWriter(root);assert.equal(await write(batch()),true);const file=join(root,'logs','scroll-diagnostics.jsonl');assert.equal(JSON.parse(await readFile(file,'utf8')).samples.length,1);
 await writeFile(file,'x'.repeat(2*1024*1024));assert.equal(await write(batch()),true);assert.equal((await stat(file+'.1')).size,2*1024*1024);assert.ok((await stat(file)).size<65536);assert.equal(await write({text:'no'}),false);
 const results=await Promise.all(Array.from({length:30},()=>write(batch())));assert.ok(results.some(v=>!v));assert.ok((await stat(file)).size<=2*1024*1024);
 }finally{await rm(root,{recursive:true,force:true})}
});
const source=readFileSync(new URL('../src/hooks/use-transcript-scroll-diagnostics.ts',import.meta.url),'utf8');
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
function fixture(visible=true,preference=null){let effect,cleanup,now=0,raf,id=0,observer;const writes=[],intervals=new Map(),listeners=new Map();const work={styles:0,observers:0,frames:0};
 const el={scrollTop:0,scrollHeight:2200,clientHeight:800,clientWidth:900,addEventListener:(n,f)=>listeners.set(n,f),removeEventListener:n=>listeners.delete(n)};
 const content={offsetHeight:2200};const exports={};const window={sessionStorage:{getItem:key=>{assert.equal(key,"asterdesk.debug.scrollDiagnostics");if(preference instanceof Error)throw preference;return preference;}},setInterval:f=>{intervals.set(++id,f);return id},clearInterval:i=>intervals.delete(i),addEventListener(){},removeEventListener(){}};
 vm.runInNewContext(compiled,{exports,require:n=>n==='react'?{useRef:current=>({current}),useLayoutEffect:f=>effect=f}:{api:{recordScrollDiagnostics:async b=>writes.push(b)}},crypto:{randomUUID:()=>batch().capture},Date,performance:{now:()=>now},ResizeObserver:class{constructor(f){observer=f;work.observers++}observe(){}disconnect(){}},requestAnimationFrame:f=>{work.frames++;raf=f;return 1},cancelAnimationFrame:()=>{raf=null},getComputedStyle:()=>{work.styles++;return {paddingBottom:'200px'}},window});
 exports.useTranscriptScrollDiagnostics({sessionId:'not-persisted',paneVisible:visible,scrollRef:{current:el},contentRef:{current:content},state:{loading:true,more:true,count:10,running:false,older:false}});cleanup=effect();return{writes,el,listeners,intervals,work,resize:()=>observer(),advance:n=>{now=n;raf?.()},cleanup:()=>cleanup?.()};}
test('normal navigation and unavailable storage install no diagnostic work',()=>{
 for(const preference of [null,'0','true',new Error('storage denied')]){
  const h=fixture(true,preference);h.advance(16);h.advance(6001);h.cleanup();
  assert.deepEqual(h.work,{styles:0,observers:0,frames:0});
  assert.equal(h.writes.length,0);assert.equal(h.listeners.size,0);assert.equal(h.intervals.size,0);
 }
});
test('first frame, scrolling and layout changes flush without mutating geometry',()=>{
 const h=fixture(true,'1');assert.equal(h.el.scrollTop,0);h.el.scrollTop=1400;h.listeners.get('scroll')();h.resize();h.advance(16);h.cleanup();assert.ok(h.writes.length);const rows=h.writes.flatMap(b=>b.samples);assert.equal(rows[0].event,'start');assert.ok(rows.some(r=>r.event==='scroll'&&r.top===1400));assert.equal(h.el.scrollTop,1400);assert.equal(h.listeners.size,0);assert.equal(h.intervals.size,0);assert.doesNotMatch(JSON.stringify(h.writes),/not-persisted/);
});
test('sampling stops after six seconds and hidden panes do not record',()=>{
 const h=fixture(true,'1');h.advance(6001);const count=h.writes.length;h.advance(7000);assert.equal(h.writes.length,count);assert.equal(h.listeners.size,0);assert.equal(h.intervals.size,0);const hidden=fixture(false,'1');hidden.cleanup();assert.equal(hidden.writes.length,0);assert.equal(hidden.listeners.size,0);
});

test('registered diagnostic handler accepts the payload without an Electron event', async () => {
 const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'scroll-ipc-test-'));
 try {
  const text = readFileSync(new URL('../electron/main/ipc/diagnostics-ipc.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const handlers = new Map(); const exports = {};
  const channels = { scrollDiagnostics: 'scroll', logOpenFolder: 'logs', windowToggleDevTools: 'tools', windowReload: 'reload' };
  vm.runInNewContext(code, { exports, require: name => {
   if (name === 'electron') return { shell: { openPath: async () => {} } };
   if (name === '../scroll-diagnostics') return { createScrollDiagnosticWriter };
   if (name === 'node:fs') return { mkdirSync() {} };
   if (name === 'node:path') return { join };
   if (name === '@asterdesk/shared') return { IPC: { invoke: channels } };
   throw Error(name);
  } });
  exports.registerDiagnosticsIpc({ registrar: { handle: (channel, handler) => handlers.set(channel, handler) }, dataDir: root, stripWinLongPrefix: p => p, isDeveloperMode: () => false, getMainWindow: () => null });
  assert.equal(await handlers.get('scroll')(batch()), true);
  const persisted = JSON.parse(await readFile(join(root, 'logs', 'scroll-diagnostics.jsonl'), 'utf8'));
  assert.equal(persisted.capture, batch().capture);
  assert.equal(persisted.samples[0].top, 100);
  assert.equal(await handlers.get('scroll')({ arbitraryText: 'must not persist' }), false);
 } finally { await rm(root, { recursive: true, force: true }); }
});
