import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const { build } = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }));
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = path => JSON.stringify(path.replaceAll('\\', '/'));

// Real progress projection, React row and i18n; only the clock is controlled.
test('background compaction ticks from its attempt timestamp and disposes its clock', {
  skip: !existsSync(browser), timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'compaction-elapsed-'));
  let child, socket, closed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {createInstance} from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {CompactionRow} from ${modulePath(join(root, 'src/features/chat/transcript/AssistantTurn.tsx'))};
import {RunActivityIndicator} from ${modulePath(join(root, 'src/features/chat/transcript/ActivityGroup.tsx'))};
import {compactionProgressMark} from ${modulePath(join(root, '../../packages/shared/src/context-compaction.ts'))};
import {zhCN} from ${modulePath(join(root, '../../packages/i18n/src/locales/zh-CN/index.ts'))};
` + String.raw`
const checks=[];
const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message)};
window.resultPromise=(async()=>{
 const i18n=createInstance();
 await i18n.init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}}});
 const nativeNow=Date.now,nativeInterval=window.setInterval,nativeClear=window.clearInterval;
 let now=Date.parse('2026-12-29T12:00:24Z'),id=0;
 const intervals=new Map();
 Date.now=()=>now;
 window.setInterval=(callback,delay)=>{const key=++id;intervals.set(key,{callback,delay});return key};
 window.clearInterval=key=>{intervals.delete(key)};
 const root=createRoot(document.getElementById('root'));
 const progress={version:1,id:'slot',throughMessageId:'tail',phase:'running',attempt:1,
   startedAt:'2026-12-29T12:00:00Z'};
 const render=p=>flushSync(()=>root.render(<I18nextProvider i18n={i18n}><CompactionRow mark={compactionProgressMark(p)}/></I18nextProvider>));
 const row=()=>document.querySelector('[data-compaction-id]');
 const label=()=>row().querySelector('.transcript-compaction-label').textContent;
 const advance=ms=>{now+=ms;flushSync(()=>{for(const {callback} of [...intervals.values()])callback()})};
 try {
  render(progress);
  check(Boolean(row().querySelector('.transcript-compaction-label.compaction-running-label')),'running compaction label sweeps');
  check(getComputedStyle(row().querySelector('.compaction-running-label')).animationName==='tool-running-text-sweep','running row resolves the real command sweep');
  check(!row().querySelector('.transcript-compaction-detail.compaction-running-label'),'compaction details remain static');
  check(label()===i18n.t('chat.compactingContextElapsed',{time:'24秒'}),'running wording and elapsed format stay unchanged: '+label());
  let node=row();
  check([...intervals.values()].some(timer=>timer.delay===1000),'running row owns a second clock');
  advance(1000);
  check(label().includes('25秒'),'unchanged props tick to 25 seconds');
  check(row()===node,'ticking preserves row identity');
  check(row().title.includes('25秒')&&row().getAttribute('aria-label').includes('25秒'),'accessible labels include elapsed time');
  const prepared={...progress,phase:'prepared',preview:{summary:'Prepared summary available now'}};
  render(prepared);
  check(row()===node,'preparation retains row identity');
  check(intervals.size===0,'preparation completion disposes clock before installation');
  check(!row().querySelector('.compaction-running-label'),'waiting compaction stops sweeping');
  check(label()==='上下文已自动压缩','prepared draft uses requested completed automatic label');
  check(!row().disabled,'prepared summary is immediately clickable');
  flushSync(()=>row().click());
  check(document.querySelector('[role=dialog]')?.textContent.includes(prepared.preview.summary),'click opens exact prepared summary');
  flushSync(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})));
  check(!document.querySelector('[role=dialog]'),'Escape closes prepared summary');
  render({...prepared,phase:'interrupted'});
  check(row().disabled,'terminal phase cannot read obsolete preview');
  render({...prepared,preview:undefined});
  check(row().disabled&&label()===i18n.t('chat.compactionRowPrepared'),'durable-only legacy prepared state stays honest');
  render(prepared);
  const waiting=label();advance(60000);check(label()===waiting,'waiting never continues elapsed time');
  flushSync(()=>root.render(null));render(prepared);
  check(intervals.size===0&&label()===waiting,'waiting survives remount without restarting clock');
  render(progress);node=row();
  render({...progress,phase:'failed'});
  check(!row().querySelector('.compaction-running-label'),'failed compaction stops sweeping');
  check(intervals.size===0,'failure disposes clock');
  const failed=label();advance(1000);check(label()===failed,'failed label stays settled');
  const retry={...progress,attempt:2,startedAt:new Date(now).toISOString()};
  render(retry);check(label().includes('0秒'),'retry resets attempt clock');
  check(row()===node,'retry retains row identity');
  advance(2000);check(label().includes('2秒'),'retry advances independently');
  render({...retry,phase:'interrupted'});check(intervals.size===0,'interruption disposes clock');
  check(!row().querySelector('.compaction-running-label'),'interrupted compaction stops sweeping');
  render({...retry,id:'other',startedAt:new Date(now-7000).toISOString()});
  check(label().includes('7秒'),'switching operation uses its own start');
  flushSync(()=>root.render(null));check(intervals.size===0,'session unmount disposes clock');
  advance(3000);render(retry);check(label().includes('5秒'),'returning to session retains actual elapsed time');
  flushSync(()=>root.render(<I18nextProvider i18n={i18n}><CompactionRow mark={{id:'slot',throughMessageId:'tail',generation:1,summaryTokens:10,summarized:true}}/></I18nextProvider>));
  check(intervals.size===0,'completion disposes clock');
  check(!row().querySelector('.compaction-running-label'),'completed compaction stops sweeping');
  check(!label().includes('秒'),'completion keeps ordinary receipt label');
  flushSync(()=>root.render(<I18nextProvider i18n={i18n}><CompactionRow mark={{id:'manual',throughMessageId:'tail',generation:1,summaryTokens:10,summarized:true,manual:true,summary:'Manual summary'}}/></I18nextProvider>));
  check(label()==='上下文已手动压缩','manual completion uses requested wording');
  check(!row().disabled,'manual completed summary remains clickable');
  for(const startedAt of [undefined,'invalid']){
   render({...progress,startedAt});
   check(label()===i18n.t('chat.compactionRowRunning'),'legacy/invalid timestamp keeps untimed label');
   check(intervals.size===0,'unknown start owns no clock');
  }
  render({...progress,startedAt:new Date(now+10000).toISOString()});
  check(label().includes('0秒'),'future timestamp clamps to zero');
  const renderActivity=phase=>flushSync(()=>root.render(<I18nextProvider i18n={i18n}><RunActivityIndicator activity={{phase,since:now}}/></I18nextProvider>));
  renderActivity('compacting');
  check(Boolean(document.querySelector('.working-indicator-label.compaction-running-label')),'fallback compaction label sweeps');
  const activityLabel=document.querySelector('.working-indicator-label.compaction-running-label');
  check(getComputedStyle(activityLabel).animationName==='tool-running-text-sweep','fallback resolves the real command sweep');
  check(getComputedStyle(activityLabel).color==='rgba(0, 0, 0, 0)','fallback sweep overrides inherited phase ink');
  renderActivity('starting');
  check(!document.querySelector('.compaction-running-label'),'fallback stops sweeping outside compaction');
 }finally{
  flushSync(()=>root.unmount());
  check(intervals.size===0,'final unmount clears clock');
  Date.now=nativeNow;window.setInterval=nativeInterval;window.clearInterval=nativeClear;
 }
 return {checks};
})().catch(error=>({error:String(error),stack:error.stack,checks}));
`);
    const bundle = await build({
      absWorkingDir: root,
      entryPoints: [entry],
      outfile: join(dir, 'bundle.js'),
      loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      alias: {
        'react': join(require.resolve('react'), '..'),
        'react-dom/client': require.resolve('react-dom/client'),
        'react-dom': join(require.resolve('react-dom'), '..'),
        'react-i18next': require.resolve('react-i18next'),
        '@asterdesk/shared': join(root, '../../packages/shared/src/index.ts'),
        '@asterdesk/chat-ui': join(root, '../../packages/chat-ui/src'),
        '@asterdesk/i18n': join(root, '../../packages/i18n/src/index.ts'),
      },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    });
    const script = bundle.outputFiles.find(item => item.path.endsWith('.js')).text;
    const page = join(dir, 'test.html');
    const styles = [join(root, '../../packages/chat-ui/src/messages.css'),
      join(root, '../../packages/chat-ui/src/readability.css'), join(root, 'src/styles/chat-readability.css')]
      .map(path => readFileSync(path, 'utf8').replace(/^@import[^;]+;/gm, '')).join('\n');
    writeFileSync(page, '<!doctype html><meta charset="utf-8"><style>'+styles+'</style><div id="root" class="thread-content"></div><script>'+script.replaceAll('</script','<\\/script')+'</script>');
    child = spawn(browser, ['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',
      '--remote-debugging-port=0',`--user-data-dir=${join(dir,'profile')}`,'about:blank'], { stdio:['ignore','ignore','pipe'] });
    closed = new Promise(resolve => child.once('close',resolve));
    const endpoint = await new Promise((resolve,reject) => {
      let stderr='';
      child.stderr.on('data',data=>{stderr+=data;const match=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(match)resolve(match[1]);});
      child.once('error',reject);child.once('exit',code=>reject(Error('Browser exited '+code+': '+stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
    let id=0;const pending=new Map();
    socket.on('message',raw=>{const msg=JSON.parse(raw);if(msg.id){const p=pending.get(msg.id);pending.delete(msg.id);msg.error?p.reject(msg.error):p.resolve(msg.result);}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params,sessionId}));});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve();}};socket.on('message',listener);});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);await loaded;
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;
    assert.ok(result,'fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    console.log('Background compaction assertions: '+result.checks.length);
  } finally {
    await closeFixtureBrowser(child,socket,closed);
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
