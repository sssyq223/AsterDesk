import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

// Real React commits, browser layout, ResizeObserver and native animation frames.
// Only synthetic transcript rows are used; no app store, session, host or model.
test('streamed shrink is compensated before paint and reader takeover remains authoritative', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'transcript-stream-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {useTranscriptScroll} from ${modulePath(join(root,'src/features/chat/transcript/hooks/useTranscriptScroll.ts'))};
const expectDiagnostics = ${process.env.ASTERDESK_TEST_SCROLL_BASELINE !== '1'};
` + String.raw`
const checks=[], samples=[];
const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message)};
const frame=()=>new Promise(requestAnimationFrame);
window.matchMedia=()=>({matches:true});
let messages=[], height=40, running=false, visible=true, api;
const root=createRoot(document.getElementById('root'));
const user={id:'new',role:'user',content:'Continue',createdAt:'2026-11-13T00:00:00Z'};
const scroller=()=>document.getElementById('scroller');
const content=()=>document.getElementById('content');
const runway=()=>parseFloat(content().style.getPropertyValue('--submitted-turn-runway'))||0;
function Fixture(){
 api=useTranscriptScroll({sessionId:'fixture',messages,hasMoreBefore:false,sessionLoading:false,
  settleInitial:false,isRunning:running,askPending:false,approvalPending:false,
  paneVisible:visible,searchTarget:null,readingWindow:false});
 return <div ref={api.wrapRef} style={visible?undefined:{contentVisibility:'hidden',visibility:'hidden'}}><div id="scroller" ref={api.scrollRef} onScroll={api.handleScroll}
  style={{height:800,width:900,overflow:'auto',overflowAnchor:'none'}}>
  <div id="content" ref={api.contentRef} style={{paddingTop:40,paddingBottom:'calc(216px + var(--submitted-turn-runway, 0px))'}}>
   <div data-message-id="history" style={{height:1200}}>Earlier reply</div>
   {messages.map(m=><div key={m.id} data-message-id={m.id}>
    {m.role==='user'?<div style={{height:40}}>{m.content}</div>:<div id="answer"><div style={{height}}>{m.content}</div></div>}
   </div>)}
  </div></div></div>;
}
const render=()=>flushSync(()=>root.render(<Fixture/>));
window.resultPromise=(async()=>{
 render(); await frame(); await frame();
 const diagnostic = window.asterdeskTranscriptScroll;
 if(expectDiagnostics){
  check(diagnostic && !diagnostic.read().enabled && diagnostic.read().samples.length===0,'diagnostics are disabled on normal entry');
  diagnostic.start(['fixture']);
 }
 messages=[user];render();running=true;render();await frame();await frame();
 messages=[user,{...user,id:'answer-row',role:'assistant',content:'A streamed conclusion'}];render();await frame();await frame();
 check(runway()>57,'fixture has unconsumed reserve');
 height+=runway()-57;messages=[...messages];render();await frame();await frame();
 for(const shrink of [5.8125,36]){
  const before=scroller().scrollTop;
  // Sample the upcoming frame before the old deferred owner would run.
  const next=frame().then(()=>scroller().scrollTop);
  height-=shrink;messages=[...messages];render();
  const committed=scroller().scrollTop;
  const after=await next;
  samples.push({phase:'commit',shrink,before,committed,after,runway:runway()});
  check(Math.abs(committed-before)<1.1,'commit itself repairs '+shrink+'px shrink');
  check(Math.abs(after-before)<1.1,'parent commit restores '+shrink+'px shrink before next frame');
  height+=shrink;messages=[...messages];render();await frame();await frame();
 }
 // Child-only commit after the scroll owner's ResizeObserver delivery. This
 // reproduces the observer feedback gap without mocking Chromium's layout.
 const answer=document.getElementById('answer');
 const extra=document.createElement('div');extra.style.height='36px';answer.append(extra);
 await frame();await frame();
 const before=scroller().scrollTop;
 const trigger=document.createElement('div');trigger.style.height='1px';document.body.append(trigger);
 let after;
 await new Promise(resolve=>{
  const ro=new ResizeObserver(()=>{
   ro.disconnect();
   requestAnimationFrame(()=>{after=scroller().scrollTop;resolve()});
   extra.remove();
  });ro.observe(trigger);
 });
 samples.push({phase:'child-after-resize',before,after});
 check(Math.abs(after-before)<1.1,'child-only shrink is repaired before the next paint');
 trigger.remove();
 height+=runway()+100;messages=[...messages];render();await frame();await frame();
 check(runway()===0,'long reply hands off to bottom follow');
 for(let i=0;i<12;i++){
  height+=40;messages=[...messages];render();await frame();
  check(Math.abs(scroller().scrollHeight-scroller().clientHeight-scroller().scrollTop)<1.1,'long reply follows growth '+i);
 }
 scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-120,bubbles:true}));
 scroller().scrollTop-=120;scroller().dispatchEvent(new Event('scroll'));
 const reader=scroller().scrollTop;
 height+=80;messages=[...messages];render();await frame();await frame();
 check(Math.abs(scroller().scrollTop-reader)<1.1,'streaming does not steal manual reading');
 running=false;render();await frame();
 check(Math.abs(scroller().scrollTop-reader)<1.1,'completion does not steal manual reading');
 if(expectDiagnostics){
  visible=false;render();await frame();
  height+=40;messages=[...messages];render();await frame();
  check(diagnostic.read().samples.filter(s=>!s.visible).every(s=>s.scrollTop===undefined),'hidden pane records state without geometry');
  visible=true;render();await frame();await frame();
  check(Math.abs(scroller().scrollTop-reader)<1.1,'diagnosed running-pane revisit preserves manual position');
  const records=diagnostic.read().samples;
  check(records.some(s=>s.source==='message-layout' && s.stage==='before'),'production message placement records its source before positioning');
  check(records.some(s=>s.source==='message-layout' && s.stage==='after'),'production message placement records after positioning');
  check(records.some(s=>s.source==='revisit'),'production retained-pane revisit is traced');
  check(records.some(s=>s.source==='reader-input'),'native user input is traced without its value');
  check(records.some(s=>s.source==='resize-observer'),'production resize reconciliation is traced');
  check(records.some(s=>s.manual),'manual owner state is captured');
  diagnostic.stop();const count=diagnostic.read().samples.length;
  height+=24;messages=[...messages];render();await frame();await frame();root.unmount();
  check(diagnostic.read().samples.length===count,'stop disconnects capture across subsequent commits and unmount');
 }else root.unmount();
 return {checks,samples};
})().catch(error=>({error:String(error),stack:error.stack,checks,samples}));
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      // Optional A/B evidence without replacing the worktree's production file:
      // ASTERDESK_TEST_SCROLL_BASELINE=1 executes the same assertions on HEAD.
      plugins: process.env.ASTERDESK_TEST_SCROLL_BASELINE === '1' ? [{
        name: 'baseline-scroll-hook',
        load(id) { if (id.replaceAll('\\', '/').endsWith('/hooks/useTranscriptScroll.ts'))
          return execFileSync('git', ['show', 'HEAD:apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll.ts'], {cwd:root,encoding:'utf8'}); },
      }] : [],
      resolve: { alias: [{ find: 'react/jsx-runtime', replacement: require.resolve('react/jsx-runtime') }] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'TranscriptCommit', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="root"></div><script>${script.replaceAll('</script', '<\\/script')}</script>`);
    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], {stdio:['ignore','ignore','pipe']});
    browserClosed = new Promise(resolve => child.once('close', resolve));
    const endpoint = await new Promise((resolve, reject) => {
      let stderr='';
      child.stderr.on('data', data => { stderr+=data; const match=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if(match) resolve(match[1]); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Browser exited '+code+': '+stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
    let id=0; const pending=new Map();
    socket.on('message', raw=>{const msg=JSON.parse(raw);if(msg.id){const p=pending.get(msg.id);pending.delete(msg.id);msg.error?p.reject(msg.error):p.resolve(msg.result);}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params,sessionId}));});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve();}};socket.on('message',listener);});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId); await loaded;
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;
    assert.ok(result,'browser fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    assert.equal(result.samples.length,3);
    console.log('Chromium pre-paint reflow: '+JSON.stringify(result.samples));
    console.log('Chromium assertions: '+result.checks.length);
  } finally {
    await closeFixtureBrowser(child, socket, browserClosed);
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
    assert.equal(existsSync(dir), false, 'fixture browser profile and page must be removed');
  }
});
