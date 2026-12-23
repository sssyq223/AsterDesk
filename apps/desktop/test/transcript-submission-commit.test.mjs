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
import { ConversationMinimap } from ${modulePath(join(root, 'src/components/ConversationMinimap.tsx'))};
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
let hasMore = false, viewport = 800, answerHeight = 40;
let sessionLoading = false, settleInitial = false, olderReads = 0, minimap = false;
const onLoadOlder = () => { olderReads++; return new Promise(() => {}); };
const user = id => ({id, role:'user', content:id, timestamp:1});
const root = createRoot(document.getElementById('root'));
const scroller = () => document.getElementById('scroller');
const content = () => document.getElementById('content');
const runway = () => parseFloat(content()?.style.getPropertyValue('--submitted-turn-runway')) || 0;
const rowOffset = () => document.querySelector('[data-message-id="new"]')?.getBoundingClientRect().top - scroller().getBoundingClientRect().top;
function Fixture() {
  api = useTranscriptScroll({sessionId:'fixture', messages, hasMoreBefore:hasMore,
    sessionLoading, settleInitial, onLoadOlder, isRunning:running, askPending:false,
    approvalPending:false, paneVisible:visible, searchTarget:null, readingWindow:false});
  return <div ref={api.wrapRef}><div id="scroller" ref={api.scrollRef} onScroll={api.handleScroll}
    style={{height:viewport,width:900,overflow:'auto',overflowAnchor:'none',contentVisibility:visible?'visible':'hidden'}}>
    <div id="content" ref={api.contentRef} style={{paddingTop:'40px',paddingBottom:'calc(216px + var(--submitted-turn-runway, 0px))'}}>
      {/* Mirrors ChatTranscript: the pager banner is an always-rendered 26px
          box above the first row, so its height must take part in the geometry. */}
      <div className="transcript-history-loading" style={{height:26,minHeight:26,boxSizing:'border-box'}} />
      <div style={{height:bodyHeight}} />
      {messages.map(m=><div key={m.id} data-message-id={m.id} data-minimap-id={m.id} style={{height:m.role==='assistant'?answerHeight:40}}>{m.content}</div>)}
    </div></div>{minimap && !api.transcriptOverlayCovering ? <ConversationMinimap scrollRef={api.scrollRef} active={visible}
      messages={messages} hasEarlier={hasMore} loadingEarlier={api.loadingOlder} onRevealEarlier={api.revealEarlierHistory} /> : null}</div>;
}
const render = () => flushSync(() => root.render(<Fixture key={key} />));
const dock = inset => { content().style.paddingBottom = 'calc('+inset+'px + var(--submitted-turn-runway, 0px))'; window.dispatchEvent(new Event('asterdesk:composer-layout')); };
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
      // An empty transcript has nothing above the prompt, so the first message
      // sits at the natural top; earlier rows keep the 20% readable band.
      if (reduced) check(history > 0
        ? Math.abs(samples.at(-1).offset-148.8)<1.1
        : Math.abs(samples.at(-1).offset-66)<1.1,
        'first commit anchors at '+(history>0?'20% readable band':'natural top')+': '+JSON.stringify(samples.at(-1)));
      check(runway()>0, 'queued RAF and dock event keep insertion owner');
      const reserveBeforeRunning=runway();
      phase='running'; running=true; render();
      check(Math.abs(runway()-reserveBeforeRunning)<1.1, 'running flag does not restart placement');
      // Submission placement takes 500ms; sample completion after it settles.
      for (let start=performance.now(); performance.now()-start<560;) {
        await frame();
        check(runway()>0 && !writes.some(w=>w.runway===0), 'every sending frame retains runway');
      }
      const top=scroller().scrollTop;
      messages=[...messages,{id:'answer',role:'assistant',content:'First line\nSecond line',timestamp:2}]; render();
      await frame(); await frame();
      phase='complete'; running=false; render(); await frame();
      check(runway()>0 && Math.abs(scroller().scrollTop-top)<1.1, 'completion preserves short-answer runway');
      visible=false; render(); await frame(); visible=true; render(); await frame();
      if (history===0) check(rowOffset()<=67, 'completed short first turn revisit has no fake top history');
      else check(Math.abs(scroller().scrollHeight-scroller().clientHeight-scroller().scrollTop)<1.1, 'long completed revisit still follows bottom');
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
  // A new pane can materialize with its first user already present (no insertion edge).
  for (const height of [480,800,1100]) for (const initiallyRunning of [false,true]) {
    viewport=height; key++; bodyHeight=0; messages=[user('new')]; running=initiallyRunning; visible=true; hasMore=false;
    phase='materialized'; render(); await frame(); await frame();
    if (!initiallyRunning) { check(runway()===0,'unconfirmed mounted user is not a send'); running=true; render(); }
    await frame(); await frame();
    check(Math.abs(rowOffset()-66)<1.1 && runway()>0, 'materialized first user owns the answer canvas at '+height+' initialRunning='+initiallyRunning);
    const before=rowOffset();
    messages=[...messages,{id:'answer',role:'assistant',content:'First line\nSecond line',timestamp:2}]; running=false;
    render(); await frame(); await frame();
    check(Math.abs(rowOffset()-before)<1.1, 'materialized two-line completion stays put at '+height);
    visible=false; render(); await frame();
    const padding=content().style.paddingTop;
    dock(240); await frame();
    check(content().style.paddingTop===padding, 'hidden pane does not write history geometry');
    visible=true; render(); await frame();
    check(rowOffset()<=67, 'materialized revisit stays at natural top at '+height);
    key++; hasMore=true; render(); await frame(); await frame();
    check(rowOffset()<=67 && content().style.getPropertyValue('--transcript-history-fill')==='', 'short page with older history stays at natural top at '+height);
    hasMore=false; render();
    check(rowOffset()<=67, 'prop-only history exhaustion preserves natural top at '+height);
    hasMore=true; render();
    check(rowOffset()<=67 && content().style.getPropertyValue('--transcript-history-fill')==='', 'prop-only history availability cannot add top filler');
    scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));
    const readerOffset=rowOffset(); hasMore=false; render();
    check(Math.abs(rowOffset()-readerOffset)<1.1, 'prop-only history update cannot move a reader');
  }
  key++; hasMore=false; running=false; bodyHeight=0; messages=[user('new'),{id:'done',role:'assistant',content:'done',timestamp:2}]; render();
  check(runway()===0 && rowOffset()<=67, 'completed first-turn history never acquires submission ownership');
  key++; messages=[user('new')]; render();
  scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));
  running=true; render(); await frame();
  check(runway()===0 && rowOffset()<=67, 'reader wins before mounted first user receives running flag');
  // First-turn top space must survive bottom-runway exhaustion until removing
  // it can be offset by real scrolling, not clamp the viewport back to zero.
  const tailOffset = () => document.querySelector('[data-message-id="answer"]').getBoundingClientRect().bottom-scroller().getBoundingClientRect().top;
  for (const exhaustBy of ['answer','dock']) {
    viewport=800; key++; hasMore=false; visible=true; running=true; bodyHeight=0; answerHeight=40; messages=[user('new')]; render();
    await frame(); await frame();
    const anchor=rowOffset();
    messages=[...messages,{id:'answer',role:'assistant',content:'synthetic growth',timestamp:2}]; render();
    const inset=exhaustBy==='dock'?416:216;
    answerHeight=800-inset-anchor-40; render();
    if (exhaustBy==='dock') dock(inset);
    await frame(); await frame();
    check(runway()===0, 'first-turn handoff exhausts bottom reserve: '+exhaustBy);
    check(Math.abs(rowOffset()-anchor)<1.1, 'handoff preserves first-row geometry: '+exhaustBy);
    check(Math.abs(tailOffset()-(800-inset))<1.1, 'handoff leaves no extra bottom blank: '+exhaustBy);
    visible=false; render(); await frame(); visible=true; render(); await frame();
    check(Math.abs(rowOffset()-anchor)<1.1, 'handoff navigation cannot strip required top space');
    viewport=780; render(); await frame(); await frame();
    check(Math.abs(rowOffset()-(anchor-20))<1.1 && Math.abs(tailOffset()-(780-inset))<1.1, 'resize keeps required top geometry before safe retirement');
    viewport=800; render(); await frame(); await frame();
    check(Math.abs(rowOffset()-anchor)<1.1, 'resize back cannot recreate a handoff jump');
    for (const growth of [1,40,120]) {
      const previous=rowOffset(); answerHeight+=growth; render(); await frame(); await frame();
      check(Math.abs(rowOffset()-(previous-growth))<1.1, 'growth follows continuously across top-space cleanup');
      check(Math.abs(tailOffset()-(800-inset))<1.1 && runway()===0, 'growth keeps exact readable tail without renewed runway');
    }
    check(Math.abs(parseFloat(getComputedStyle(content()).paddingTop)-40)<1.1, 'enough real overflow safely retires first top reserve');
    viewport=760; render(); await frame(); await frame();
    check(Math.abs(tailOffset()-(760-inset))<1.1, 'resize after handoff remains at readable tail');
    scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-20,bubbles:true}));
    scroller().scrollTop-=20; scroller().dispatchEvent(new Event('scroll'));
    const reader=rowOffset(); answerHeight+=80; render(); await frame(); await frame();
    check(Math.abs(rowOffset()-reader)<1.1, 'manual reader wins after first-turn handoff');
    messages=[...messages,user('second')]; render(); await new Promise(resolve=>setTimeout(resolve,280));
    check(runway()>0 && Math.abs(parseFloat(getComputedStyle(content()).paddingTop)-40)<1.1, 'second submission replaces owner without reviving first top reserve');
  }
  // Streaming can grow after the last bottom write but before its next frame.
  // A downward wheel in that gap must not turn a following reader into a
  // manual reader, including when the final answer replaces the activity area.
  for (const manual of [false, true]) {
    viewport=800; key++; visible=true; hasMore=false; running=true;
    bodyHeight=2400; answerHeight=80;
    messages=[user('new'),{id:'answer',role:'assistant',content:'progress',timestamp:2}];
    render(); await frame(); await frame();
    if (manual) {
      scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-120,bubbles:true}));
      scroller().scrollTop-=120; scroller().dispatchEvent(new Event('scroll'));
    }
    const beforeGrowth=scroller().scrollTop;
    answerHeight+=160; render();
    if (!manual) scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:40,bubbles:true}));
    await frame(); await frame();
    check(manual ? Math.abs(scroller().scrollTop-beforeGrowth)<1.1
      : Math.abs(scroller().scrollHeight-scroller().clientHeight-scroller().scrollTop)<1.1,
      manual ? 'stream growth preserves deliberate upscroll' : 'downward wheel during stream growth retains follow');
    bodyHeight-=400; answerHeight+=600; running=false;
    messages=messages.map(m=>m.id==='answer'?{...m,content:'final answer'}:m);
    render(); await frame(); await frame();
    check(manual ? Math.abs(scroller().scrollTop-beforeGrowth)<1.1
      : Math.abs(scroller().scrollHeight-scroller().clientHeight-scroller().scrollTop)<1.1,
      manual ? 'final answer preserves deliberate upscroll' : 'final answer follows after activity replacement');
  }
  // The first short page enters immediately; a deliberately stalled older read
  // cannot revive a mask, wait for three pages, or add top alignment space.
  viewport=800; key++; visible=true; running=false; bodyHeight=0; answerHeight=40;
  hasMore=true; sessionLoading=true; settleInitial=true; messages=[]; render();
  check(api.coldEntryLoading, 'empty primary read retains its ordinary status');
  messages=[user('new'),{id:'answer',role:'assistant',content:'ready',timestamp:2}];
  sessionLoading=false; render();
  check(!api.coldEntryLoading && !api.veilCovering && rowOffset()<=67, 'first page enters in its data commit without a stable-frame wait');
  await frame(); await frame();
  check(olderReads===0, 'entry does not request speculative prefill pages');
  api.revealEarlierHistory(); await frame(); await frame();
  check(olderReads===1 && api.loadingOlder, 'synthetic older read remains pending');
  check(!api.coldEntryLoading && !api.veilCovering && rowOffset()<=67, 'pending older read keeps acquired rows at their natural top');
  // Warm A-B-A uses an already loaded projection while the store revalidates.
  // The real minimap remounts and measures visible DOM; that is not a page read.
  key++; minimap=true; sessionLoading=false; settleInitial=false; hasMore=true;
  messages=Array.from({length:30},(_,i)=>[user('u'+i),{id:'a'+i,role:'assistant',content:'answer '+i,timestamp:2}]).flat();
  render(); await frame(); await frame();
  scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));
  scroller().scrollTop=700; scroller().dispatchEvent(new Event('scroll')); await frame();
  const warmTop=scroller().scrollTop, readsBeforeWarm=olderReads;
  const markerCount=()=>document.querySelectorAll('.minimap-marker:not(.history)').length;
  check(markerCount()===20, 'loaded thirty-group minimap shows only the newest ten turns');
  const earlier = () => document.querySelector('.minimap-marker.history:not(.later)');
  const later = () => document.querySelector('.minimap-marker.later');
  const firstPreview = () => {
    document.querySelector('.minimap-marker.user').focus();
    return new Promise(resolve => requestAnimationFrame(() => resolve(document.querySelector('.minimap-popover-text')?.textContent)));
  };
  check(await firstPreview()==='u20', 'initial outline starts at the latest page');
  flushSync(()=>earlier().click()); await frame();
  check(markerCount()===20 && await firstPreview()==='u10', 'earlier click replaces the outline with the previous ten turns');
  check(olderReads===readsBeforeWarm && Math.abs(scroller().scrollTop-warmTop)<1.1, 'cached outline paging neither reads history nor moves the transcript');
  visible=false; render(); await frame(); visible=true; render(); await frame(); await frame();
  check(markerCount()===20 && await firstPreview()==='u10', 'retained pane reveal keeps the selected older outline page');
  flushSync(()=>earlier().click()); await frame();
  check(markerCount()===20 && await firstPreview()==='u0', 'second click replaces rather than accumulates pages');
  flushSync(()=>earlier().click()); await frame(); await frame();
  check(olderReads===readsBeforeWarm+1 && api.loadingOlder, 'uncached earlier page is requested directly away from the transcript top');
  check(Math.abs(scroller().scrollTop-warmTop)<1.1, 'pending outline request preserves the current body position');
  messages=[user('old-u'),{id:'old-a',role:'assistant',content:'old answer',timestamp:1},...messages];
  render(); await frame(); await frame();
  check(markerCount()===2 && await firstPreview()==='old-u', 'arriving partial earlier page replaces the prior outline');
  flushSync(()=>later().click()); await frame();
  check(markerCount()===20 && await firstPreview()==='u0', 'later control returns to the cached following page');
  flushSync(()=>later().click()); await frame();
  flushSync(()=>later().click()); await frame();
  check(markerCount()===20 && !later() && await firstPreview()==='u20', 'forward paging returns to the live latest outline');
  // Reset the pending fixture read before exercising warm remounts.
  key++; render(); await frame(); await frame();
  scroller().dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));
  scroller().scrollTop=warmTop; scroller().dispatchEvent(new Event('scroll')); await frame();
  const readsAfterPaging=olderReads;
  for (let cycle=0;cycle<3;cycle++) {
    visible=false; render(); await frame();
    check(markerCount()===20 && document.querySelector('.minimap-rail').getAttribute('aria-hidden')==='true', 'hidden minimap retains its page while inert');
    visible=true; render(); await frame(); await frame();
    check(markerCount()===20, 'warm reveal remeasures only the current outline page');
    check(!api.loadingOlder && !api.transcriptOverlayCovering && olderReads===readsAfterPaging, 'deferred warm revalidation never repeats pagination or hides navigation');
    check(Math.abs(scroller().scrollTop-warmTop)<1.1, 'warm reveal keeps reader-owned scroll');
    messages=messages.map(message=>({...message})); render(); await frame();
    check(markerCount()===20 && Math.abs(scroller().scrollTop-warmTop)<1.1, 'fresh same-summary projection keeps bounded navigation and reading position');
  }
  messages=[...messages,user('u30'),{id:'a30',role:'assistant',content:'new answer',timestamp:3}]; render(); await frame(); await frame();
  check(markerCount()===20 && olderReads===readsAfterPaging, 'append keeps the latest outline bounded without repeating earlier pages');
  check(Math.abs(scroller().scrollTop-warmTop)<1.1, 'reader wins over an appended revalidation tail');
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
