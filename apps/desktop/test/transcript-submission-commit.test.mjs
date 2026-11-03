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

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

// Real React commits, browser layout, ResizeObserver and native animation frames.
// Only synthetic transcript rows are used; no app store, session, host or model.
test('submission owns the first user-row commit before the running flag', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'transcript-commit-'));
  let child, socket;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import React from ${modulePath(require.resolve('react'))};
import { createRoot } from ${modulePath(require.resolve('react-dom/client'))};
import { flushSync } from ${modulePath(require.resolve('react-dom'))};
import { useTranscriptScroll } from ${modulePath(join(root, 'src/features/chat/transcript/hooks/useTranscriptScroll.ts'))};
` + String.raw`
const checks = [], samples = [], writes = [];
const check = (ok, message) => { if (!ok) throw new Error(message); checks.push(message); };
const frame = () => new Promise(requestAnimationFrame);
const nativeScroll = HTMLElement.prototype.scrollTo;
HTMLElement.prototype.scrollTo = function(options) {
  if (this.id === 'scroller') writes.push({top: options.top, runway: runway(), phase});
  return nativeScroll.call(this, options);
};
let messages = [], running = false, bodyHeight = 0, visible = true, api, phase = 'mount', key = 0;
const user = id => ({id, role:'user', content:id, timestamp:1});
const root = createRoot(document.getElementById('root'));
const scroller = () => document.getElementById('scroller');
const content = () => document.getElementById('content');
const runway = () => parseFloat(content()?.style.getPropertyValue('--submitted-turn-runway')) || 0;
const rowOffset = () => document.querySelector('[data-message-id="new"]')?.getBoundingClientRect().top - scroller().getBoundingClientRect().top;
function Fixture() {
  api = useTranscriptScroll({sessionId:'fixture', messages, hasMoreBefore:false,
    sessionLoading:false, settleInitial:false, isRunning:running, askPending:false,
    approvalPending:false, paneVisible:visible, searchTarget:null, readingWindow:false});
  return <div ref={api.wrapRef}><div id="scroller" ref={api.scrollRef} onScroll={api.handleScroll}
    style={{height:800,width:900,overflow:'auto',overflowAnchor:'none',contentVisibility:visible?'visible':'hidden'}}>
    <div id="content" ref={api.contentRef} style={{paddingTop:40,paddingBottom:'calc(216px + var(--submitted-turn-runway, 0px) + var(--transcript-history-fill, 0px))'}}>
      <div style={{height:bodyHeight}} />
      {messages.filter(m=>m.role==='user').map(m=><div key={m.id} data-message-id={m.id} style={{height:40}}>{m.content}</div>)}
    </div></div></div>;
}
const render = () => flushSync(() => root.render(<Fixture key={key} />));
const dock = inset => { content().style.paddingBottom = 'calc('+inset+'px + var(--submitted-turn-runway, 0px) + var(--transcript-history-fill, 0px))'; window.dispatchEvent(new Event('asterdesk:composer-layout')); };
window.resultPromise = (async () => {
  for (const reduced of [true, false]) {
    // Preference is an input, not a mocked clock or animation-frame scheduler.
    const nativeMatch = window.matchMedia.bind(window);
    window.matchMedia = query => query === '(prefers-reduced-motion: reduce)' ? {matches:reduced} : nativeMatch(query);
    for (const history of [1200, 0]) {
      key++; messages=[]; running=false; bodyHeight=history; visible=true; phase='mount'; render();
      await frame(); await frame();
      phase='insert'; writes.length=0;
      messages=[user('new')]; render(); // queue-slice inserts before publishing isRunning
      const initialReserve=runway();
      samples.push({reduced,history,phase,runway:initialReserve,top:scroller().scrollTop,offset:rowOffset()});
      // Flush any old reveal/follow RAF and a dock publication before running.
      dock(240); await frame();
      samples.at(-1).firstFrame={runway:runway(),top:scroller().scrollTop,offset:rowOffset()};
      check(initialReserve>0, 'first user-row commit has runway: '+JSON.stringify(samples.at(-1)));
      check(!writes.some(w=>w.runway===0), 'no unreserved tail write in insertion commit or first frame');
      if (reduced) check(Math.abs(samples.at(-1).offset-Math.min(40+history,148.8))<1.1, 'first commit uses 20% readable-band target');
      check(runway()>0, 'queued RAF and dock event keep insertion owner');
      const reserveBeforeRunning=runway();
      phase='running'; running=true; render();
      check(Math.abs(runway()-reserveBeforeRunning)<1.1, 'running flag does not restart placement');
      for (let start=performance.now(); performance.now()-start<280;) {
        await frame();
        check(runway()>0 && !writes.some(w=>w.runway===0), 'every sending frame retains runway');
      }
      const top=scroller().scrollTop;
      phase='complete'; running=false; render(); await frame();
      check(runway()>0 && Math.abs(scroller().scrollTop-top)<1.1, 'completion preserves short-answer runway');
    }
    window.matchMedia=nativeMatch;
  }
  // A reader can take over between the optimistic row and running publication.
  key++; messages=[]; running=false; bodyHeight=1200; phase='mount'; render(); await frame();
  messages=[user('new')]; phase='insert'; render();
  scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));
  scroller().scrollTop-=40; scroller().dispatchEvent(new Event('scroll'));
  const readerTop=scroller().scrollTop;
  running=true; phase='running'; render(); dock(260); await frame();
  check(Math.abs(scroller().scrollTop-readerTop)<1.1, 'reader wins across delayed running flag');
  // History mounts and paging are not submissions, even with a trailing user.
  key++; running=false; messages=[user('old')]; phase='mount'; render();
  check(runway()===0, 'mounting existing user history does not create submission');
  messages=[user('older'),...messages]; render();
  check(runway()===0, 'prepending older users does not create submission');
  root.unmount();
  return {checks,samples};
})().catch(error=>({error:String(error),stack:error.stack,checks,samples,writes}));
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
    assert.equal(result.samples.length,4);
    console.log('Chromium real-hook first commits: '+JSON.stringify(result.samples));
    console.log('Chromium assertions: '+result.checks.length);
  } finally {
    socket?.close();
    if(child && child.exitCode===null) { child.kill(); await new Promise(resolve=>child.once('exit',resolve)); }
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
