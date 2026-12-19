import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'vite';
import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = value => JSON.stringify(value.replaceAll('\\', '/'));

// Real Sidebar and store wiring. Only the preload IPC boundary is synthetic.
const apiFixture = String.raw`
const f = window.fixture = {snapshotReads:0,pendingSnapshots:[],reads:[],acks:[],snapshotMode:'normal'};
export const session = id => ({id,title:id,source:'native',mode:'agent',providerId:'fixture',modelId:'fixture',projectPath:null,messageCount:1,createdAt:'2026-12-18T00:00:00Z',updatedAt:'2026-12-18T00:00:00Z'});
const snapshot = () => ({primarySessionId:'assistant',sessions:[{sessionId:'assistant'},{sessionId:'legacy'}],registrations:[],reports:[]});
const known = {
 assistantOpen:async()=>({sessionId:'assistant',...(f.oldMain?{}:{assistantSessionIds:['assistant','legacy']})}),
 assistantSnapshot:async()=>{
  f.snapshotReads++;
  if(f.snapshotMode==='held')return new Promise(resolve=>f.pendingSnapshots.push(()=>resolve(snapshot())));
  if(f.snapshotMode==='failed')throw Error('Fixture work snapshot unavailable');
  return snapshot();
 },
 getSession:async id=>{
  f.reads.push(id);
  if(f.holdLoad)await new Promise(resolve=>{f.releaseLoad=resolve});
  return {session:{...session(id),messages:[{id:'message-'+id,role:'assistant',content:'Transcript for '+id,createdAt:'2026-12-18T00:00:00Z'}]}};
 },
 getStatus:async id=>({status:{sessionId:id,isRunning:false}}),
 markNotificationRead:async id=>{f.acks.push(id);return {ok:true}},
 setNotificationViewingSession:async()=>{},
 listQueuedPrompts:async()=>({entries:[]}),pendingPlans:async()=>({plans:[]}),
 updatesGetState:async()=>null,showNativeNotification:async()=>({shown:false}),
};
export const api = new Proxy(known,{get(target,key){return target[key]??(String(key).startsWith('on')?()=>()=>{}:async()=>({}))}});
`;

test('sidebar enters the unread assistant while work snapshots remain pending or unavailable', {
  skip: !existsSync(browser), timeout: 120000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'assistant-entry-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import i18n from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {Sidebar} from ${modulePath(join(root,'src/components/Sidebar.tsx'))};
import {useAppStore} from ${modulePath(join(root,'src/stores/app-store.ts'))};
import {invalidateAssistantSessionIds,syncAssistantSessionIds} from ${modulePath(join(root,'src/lib/assistant-presentation.ts'))};
` + String.raw`
const checks=[];
const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message)};
const frame=()=>new Promise(requestAnimationFrame);
const until=async(predicate)=>{const end=performance.now()+6000;while(!predicate()){if(performance.now()>end)throw Error('Fixture condition timeout: '+predicate);await frame()}};
const notification=(id,sessionId)=>({id,kind:'task.completed',sessionId,sessionTitle:sessionId,turnId:id,createdAt:'2026-12-18T00:00:00Z',readAt:null,assistantReport:{taskMessageId:'task-'+id,callbackMessageId:'callback-'+id}});
const f=window.fixture;
document.hasFocus=()=>false;
window.resultPromise=(async()=>{
 await i18n.init({lng:'en',resources:{en:{translation:{nav:{newChat:'New chat'},chat:{untitledTask:'New task'}}}}});
 syncAssistantSessionIds({primarySessionId:'assistant',sessions:[{sessionId:'assistant'},{sessionId:'legacy'}]});
 const root=createRoot(document.getElementById('root'),{onUncaughtError:error=>{f.renderError=String(error.stack??error)}});
 flushSync(()=>{
  useAppStore.setState({sessions:[],activeSessionId:'ordinary',page:'chat',messages:[],runningSessions:{worker:true},settings:{language:'zh-CN'}});
  root.render(<I18nextProvider i18n={i18n}><Sidebar collapsed={false} sidebarWidth={300} onToggle={()=>{}} onWidthChange={()=>{}} onWidthCommit={()=>{}}/></I18nextProvider>);
 });
 await until(()=>document.querySelector('[data-nav="assistant"]'));
 for(const mode of ['held','failed','normal']){
  f.snapshotMode=mode;f.oldMain=mode==='normal';f.holdLoad=true;f.releaseLoad=undefined;
  f.acks=[];f.reads=[];
  const report=notification('report-'+mode,'legacy');
  const worker=notification('worker-'+mode,'worker');
  flushSync(()=>useAppStore.setState({activeSessionId:'ordinary',page:'settings',messages:[],notifications:[worker,report],unreadNotificationCount:2,retainedSessionIds:[],retainedTranscripts:{},sessionHistory:{},transcriptViews:{}}));
  const refresh=invalidateAssistantSessionIds();
  if(mode==='held')await until(()=>f.pendingSnapshots.length>0);
  else await refresh;
  const before=f.snapshotReads;
  flushSync(()=>document.querySelector('[data-nav="assistant"]').click());
  await until(()=>f.releaseLoad);
  check(f.reads[0]==='legacy',mode+': sidebar routes to the registered unread assistant, not the worker');
  check(f.acks.length===0,mode+': reports stay unread until transcript loading succeeds');
  const arrival=notification('arrival-'+mode,'legacy');
  useAppStore.getState().receiveNotification(arrival);
  f.holdLoad=false;f.releaseLoad();
  await until(()=>useAppStore.getState().notifications.find(n=>n.id===report.id)?.readAt);
  check(useAppStore.getState().activeSessionId==='legacy',mode+': selected assistant is visible');
  check(useAppStore.getState().messages.some(m=>m.id==='message-legacy'),mode+': destination transcript loaded');
  check(!f.acks.includes(worker.id),mode+': worker report is not acknowledged');
  check(!f.acks.includes(arrival.id),mode+': in-flight arrival remains unread');
  if(mode==='held'){
   check(f.pendingSnapshots.length>0,'navigation completed before pending snapshots were released');
   f.snapshotMode='normal';for(const resolve of f.pendingSnapshots.splice(0))resolve();await refresh;
  }
  if(mode==='normal')check(f.snapshotReads>before,'older Main without identities still uses the snapshot fallback');
 }
 root.unmount();
 return {checks};
})().catch(error=>({error:String(error),stack:error.stack,renderError:f.renderError,checks}));
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      plugins: [{ name: 'fixture-preload', enforce: 'pre', load(id) { if (id.replaceAll('\\','/').endsWith('/src/lib/api.ts')) return apiFixture; } }],
      resolve: { alias: [{find:'react/jsx-runtime',replacement:require.resolve('react/jsx-runtime')},{find:'react-i18next',replacement:require.resolve('react-i18next')}] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'AssistantEntryFixture', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><div id="root"></div><script>${script.replaceAll('</script','<\\/script')}</script>`);
    child = spawn(browser, ['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${join(dir,'profile')}`,'about:blank'], {stdio:['ignore','ignore','pipe']});
    browserClosed = new Promise(resolve => child.once('close',resolve));
    const endpoint = await new Promise((resolve,reject) => {
      let stderr='';child.stderr.on('data',data=>{stderr+=data;const match=stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);if(match)resolve(match[1])});
      child.once('error',reject);child.once('exit',code=>reject(Error('Browser exited '+code+': '+stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)});
    let id=0;const pending=new Map();
    socket.on('message',raw=>{const msg=JSON.parse(raw);if(msg.id){const item=pending.get(msg.id);if(!item)return;pending.delete(msg.id);msg.error?item.reject(msg.error):item.resolve(msg.result)}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{pending.set(++id,{resolve,reject});socket.send(JSON.stringify({id,method,params,sessionId}))});
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    await send('Page.enable',{},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve()}};socket.on('message',listener)});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);await loaded;
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;assert.ok(result,'fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    console.log('Assistant entry browser assertions: '+result.checks.length);
  } finally {
    await closeFixtureBrowser(child,socket,browserClosed);
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
