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
import tailwindcss from '@tailwindcss/vite';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const modulePath = value => JSON.stringify(value.replaceAll('\\', '/'));

// Real card, details, reader, continuation flow and Zustand actions; only preload IPC is replaced.
const apiFixture = String.raw`
const f = window.fixture = {status:'running',reads:[],aborts:[],opens:[],handbacks:[],unexpected:[],failRead:false,failAbort:false};
export const fixtureSession = id => ({id,source:'native',title:id==='worker'?'cn:private-model-id':'Assistant',modelId:'private-model-id',providerId:'fixture',mode:'agent',messageCount:0,createdAt:'2026-12-18T00:00:00Z',updatedAt:'2026-12-18T00:00:00Z',messages:[]});
const known = {
 getSessionCollaboration: async (sessionId,messageId) => {
  f.reads.push([sessionId,messageId]);
  if(f.failRead) throw Error('Fixture unavailable');
  return {sessionId,title:'cn:private-model-id',modelName:'private-model-id',status:f.status,observedAt:new Date().toISOString(),
   currentTask:{messageId:f.taskMessageId??messageId,text:'整理 Windows 常用快捷键，完成后通知我。',createdAt:f.invalidTaskTime?'not-a-date':new Date(Date.now()-13000).toISOString()},
   result:{messageId,turnId:'original-turn',status:f.status},recentExchanges:[]};
 },
 abort: async id => {
  f.aborts.push(id);
  if(f.failAbort) throw Error('Fixture stop failure');
  if(f.holdAbort) await new Promise(resolve=>{f.releaseAbort=resolve});
  f.status='cancelled';
 },
 getSession: async id => {f.opens.push(id);return {session:f.missingSession?undefined:fixtureSession(id)}},
 getStatus: async id => ({status:{sessionId:id,modelId:'private-model-id',isRunning:false}}),
 listQueuedPrompts: async () => ({entries:[]}),
 pendingPlans: async () => ({plans:[]}),
 getManualContinuationCandidates: async request => {f.handbacks.push(request);return {candidates:[]}},
 setNotificationViewingSession: async () => {},
 setWorkspace: async () => ({}),
 assistantSnapshot: async () => ({controller:{sessionId:'owner'}}),
};
export const api = new Proxy(known,{get(target,key){
 if(key in target)return target[key];
 if(typeof key==='string'&&key.startsWith('on'))return ()=>()=>{};
 return async (...args)=>{f.unexpected.push(String(key));throw Error('Unexpected fixture IPC: '+String(key))};
}});
`;

test('compact work card opens details, confirms stop, recovers errors and preserves exact hand-back', {
  skip: !existsSync(browser), timeout: 120000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'assistant-work-details-'));
  let child, socket, browserClosed;
  try {
    const entry = join(dir, 'entry.jsx');
    writeFileSync(entry, `
import ${modulePath(join(root,'src/styles/globals.css'))};
import {createRoot} from ${modulePath(require.resolve('react-dom/client'))};
import {flushSync} from ${modulePath(require.resolve('react-dom'))};
import {createInstance} from ${modulePath(require.resolve('i18next'))};
import {I18nextProvider} from ${modulePath(require.resolve('react-i18next'))};
import {AssistantWorkLinks} from ${modulePath(join(root,'src/components/AssistantWorkLinks.tsx'))};
import {assistantWorkLink} from ${modulePath(join(root,'src/lib/assistant-work-links.ts'))};
import {useAppStore} from ${modulePath(join(root,'src/stores/app-store.ts'))};
import {fixtureSession} from ${modulePath(join(root,'src/lib/api.ts'))};
import {zhCN} from ${modulePath(join(root,'../../packages/i18n/src/locales/zh-CN/index.ts'))};
` + String.raw`
const checks=[];
const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message)};
const frame=()=>new Promise(requestAnimationFrame);
const until=async(predicate)=>{const end=performance.now()+6000;while(!predicate()){if(performance.now()>end)throw Error('Fixture condition timeout: '+predicate);await frame()}};
const click=async element=>{check(Boolean(element),'interaction target exists');flushSync(()=>element.click());await frame()};
const dialog=()=>document.querySelector('dialog.assistant-work-details[open]');
const button=text=>Array.from(dialog()?.querySelectorAll('button')??[]).find(node=>node.textContent===text||node.getAttribute('aria-label')===text);
const f=window.fixture;
const root=createRoot(document.getElementById('root'));
const i18n=createInstance();let generation=0;
const mount=async(status='running',failRead=false)=>{
 f.status=status;f.failRead=failRead;f.failAbort=false;f.holdAbort=false;
 flushSync(()=>useAppStore.setState({activeSessionId:'owner',sessions:[fixtureSession('owner'),fixtureSession('worker')],
  runningSessions:{worker:status==='running'&&!failRead},messages:[],pendingPermissions:{},activeWorkspace:undefined}));
 const link=assistantWorkLink({toolName:'plugin_pi_session_orchestrator_SessionTask',toolArgs:{action:'send',text:'整理 Windows 常用快捷键，完成后通知我。'},toolResult:{details:{accepted:true,sessionId:'worker',messageId:'receipt-1'}}});
 flushSync(()=>root.render(<I18nextProvider i18n={i18n}><AssistantWorkLinks key={++generation} links={[link]}/></I18nextProvider>));
 await until(()=>document.querySelector('.assistant-work-pill')?.dataset.state===(failRead?'unavailable':status==='completed'?'returned':status));
};
window.resultPromise=(async()=>{
 await i18n.init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}}});
 await mount();
 const trigger=document.querySelector('.assistant-work-link');
 check(trigger.textContent.includes('整理 Windows 常用快捷键'),'unnamed task uses original instructions');
 check(!trigger.outerHTML.includes('private-model-id'),'model absent from card text, tooltip and accessible label');
 check(document.querySelectorAll('.assistant-work-pill button').length===1,'card has one details entry and no inline actions');
 await until(()=>trigger.textContent.includes('13s'));
 check(trigger.textContent.includes('13s'),'existing elapsed time stays visible');
 await click(trigger);await until(dialog);
 check(f.opens.length===0,'opening details does not navigate or dispatch');
 check(dialog().textContent.includes('private-model-id'),'model appears only inside details');
 check(document.activeElement===dialog().querySelector('h2'),'dialog initially focuses heading');
 const header=dialog().querySelector('.assistant-work-details-header');
 check(header.getBoundingClientRect().height<=56,'details heading stays compact rather than a padded toolbar');
 check(getComputedStyle(header).borderBottomWidth==='0px','details heading has no toolbar separator');
 check(Boolean(header.querySelector('button[aria-label="关闭"] svg')),'details closes through a named icon button');
 check(Boolean(dialog().querySelector('dl.assistant-work-details-metadata')),'task information is grouped in a metadata panel');
 check(dialog().querySelector('.assistant-work-details-status').compareDocumentPosition(dialog().querySelector('h3')) & Node.DOCUMENT_POSITION_FOLLOWING,'status precedes task heading');
 check(dialog().querySelector('.assistant-work-details-objective').textContent.includes('整理 Windows'),'task instructions use the preview objective layout');
 check(dialog().querySelector('.assistant-work-details-primary')?.textContent.includes('查看执行会话'),'execution entry is the primary footer action');
 check(dialog().textContent.includes('任务信息')&&dialog().textContent.includes('执行进度'),'information and progress keep the preview hierarchy');
 await click(button('关闭'));await until(()=>!dialog());
 check(document.activeElement===trigger,'closing restores focus to card');
 await click(trigger);await click(button('停止'));
 check(f.aborts.length===0,'stop first asks for confirmation');
 await click(button('取消'));check(f.aborts.length===0,'cancelling confirmation never stops worker');
 await click(button('停止'));f.holdAbort=true;
 const confirm=button('确认停止');
 flushSync(()=>{confirm.click();confirm.click()});await until(()=>f.aborts.length===1);
 check(f.aborts[0]==='worker','confirmation stops exact worker once');
 f.releaseAbort();await until(()=>document.querySelector('.assistant-work-pill').dataset.state==='cancelled');
 check(!button('停止'),'settled worker has no stop action');
 f.taskMessageId='another-receipt';await mount('completed');await click(document.querySelector('.assistant-work-link'));
 check(!dialog().querySelector('time'),'another task cannot supply the dispatch timestamp');
 check(!dialog().querySelector('.assistant-work-details-progress').textContent.includes('已接收任务'),'another task cannot supply a received step');
 check(!dialog().querySelector('.assistant-work-details-metadata').textContent.includes('已用时间'),'settled receipt never invents a total duration');
 f.taskMessageId=undefined;f.invalidTaskTime=true;await mount('completed');await click(document.querySelector('.assistant-work-link'));
 check(!dialog().querySelector('time'),'invalid legacy timestamp is omitted without breaking details');
 f.invalidTaskTime=false;
 await mount();await click(document.querySelector('.assistant-work-link'));await click(button('停止'));
 f.failAbort=true;await click(button('确认停止'));await until(()=>dialog().querySelector('[role="alert"]'));
 check(dialog().querySelector('[role="alert"]').textContent.includes('停止'),'stop failure stays visible and recoverable');
 f.failAbort=false;await click(button('取消'));
 f.missingSession=true;await click(button('查看执行会话'));await until(()=>dialog().querySelector('[role="alert"]'));
 check(useAppStore.getState().activeSessionId==='owner'&&Boolean(dialog()),'deleted worker navigation fails visibly without leaving owner');
 f.missingSession=false;
 await click(button('查看执行会话'));await until(()=>useAppStore.getState().activeSessionId==='worker');
 check(f.opens.includes('worker'),'details opens ordinary execution session through real store action');
 await until(()=>!dialog());
 await mount('completed',true);await click(document.querySelector('.assistant-work-link'));
 check(Boolean(button('重试')),'unavailable receipt keeps retry inside details');
 const before=f.reads.length;f.failRead=false;await click(button('重试'));
 await until(()=>f.reads.length>before&&document.querySelector('.assistant-work-pill').dataset.state==='returned');
 check(f.reads.every(([session,message])=>session==='worker'&&message==='receipt-1'),'all status reads stay bound to original receipt');
 await mount('interrupted');await click(document.querySelector('.assistant-work-link'));
 await click(button('选择续做报告'));await until(()=>f.handbacks.length===1);
 check(f.handbacks[0].expectedSourceSessionId==='owner'&&f.handbacks[0].workerSessionId==='worker'&&f.handbacks[0].originalMessageId==='receipt-1'&&f.handbacks[0].originalTurnId==='original-turn','manual hand-back retains exact owner, message and turn guards');
 // Native nested dialogs are removed by the owner change, not left above another conversation.
 flushSync(()=>useAppStore.setState({activeSessionId:'different-owner'}));await until(()=>!document.querySelector('dialog[open]'));
 check(!document.querySelector('dialog[open]'),'session switch closes details and nested hand-back');
 await mount();await click(document.querySelector('.assistant-work-link'));await click(button('停止'));
 f.holdAbort=true;const previous=f.aborts.length;await click(button('确认停止'));await until(()=>f.aborts.length>previous);
 flushSync(()=>useAppStore.setState({activeSessionId:'different-owner'}));f.releaseAbort();await frame();await frame();
 check(!dialog(),'late stop completion cannot reopen details on another owner');
 await mount('completed');await click(document.querySelector('.assistant-work-link'));
 window.fixtureReady=true;
 return {checks,unexpected:f.unexpected};
})().catch(error=>({error:String(error),stack:error.stack,checks}));
`);
    const bundle = await build({
      configFile: false, root, logLevel: 'silent', esbuild: { jsx: 'automatic' },
      plugins: [tailwindcss(), { name: 'fixture-preload', enforce: 'pre', load(id) { if (id.replaceAll('\\','/').endsWith('/src/lib/api.ts')) return apiFixture; } }],
      resolve: { alias: [{find:'react/jsx-runtime',replacement:require.resolve('react/jsx-runtime')},{find:'react-i18next',replacement:require.resolve('react-i18next')}] },
      define: { 'process.env.NODE_ENV': JSON.stringify('development') },
      build: { write: false, minify: false, lib: { entry, name: 'AssistantWorkFixture', formats: ['iife'] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === 'chunk').code;
    const css = output.filter(item => item.type === 'asset' && item.fileName.endsWith('.css')).map(item => item.source).join('\n');
    const page = join(dir, 'test.html');
    writeFileSync(join(dir, 'fixture.js'), script);
    writeFileSync(page, `<!doctype html><html data-platform="win32" data-theme="light"><meta charset="utf-8"><style>${css}</style><style>body{margin:0;padding:24px;font:14px/1.6 sans-serif}*{box-sizing:border-box}</style><main class="assistant-conversation"><div id="root"></div></main><script src="fixture.js"></script></html>`);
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
    await send('Emulation.setDeviceMetricsOverride',{width:1100,height:850,deviceScaleFactor:1,mobile:false},sessionId);
    const loaded=new Promise(resolve=>{const listener=raw=>{const msg=JSON.parse(raw);if(msg.method==='Page.loadEventFired'&&msg.sessionId===sessionId){socket.off('message',listener);resolve()}};socket.on('message',listener)});
    await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);await loaded;
    const evaluated=await send('Runtime.evaluate',{expression:'window.resultPromise',awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(evaluated.exceptionDetails,undefined,JSON.stringify(evaluated));
    const result=evaluated.result.value;assert.ok(result,'fixture result missing');
    assert.equal(result.error,undefined,JSON.stringify(result,null,2));
    console.log('Assistant work details assertions: '+result.checks.length);
    assert.deepEqual(result.unexpected,[],'unexpected IPC calls');
    for(const width of [1100,390]){
      await send('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false},sessionId);
      const bounds=await send('Runtime.evaluate',{expression:`JSON.stringify({overflow:document.documentElement.scrollWidth>innerWidth,dialog:document.querySelector('dialog[open]').getBoundingClientRect().toJSON()})`,returnByValue:true},sessionId);
      const value=JSON.parse(bounds.result.value);assert.equal(value.overflow,false);assert.ok(value.dialog.x>=0&&value.dialog.right<=width);
      if(process.env.ASTERDESK_WORK_CARD_SCREENSHOT_DIR){const {data}=await send('Page.captureScreenshot',{format:'png'},sessionId);writeFileSync(join(process.env.ASTERDESK_WORK_CARD_SCREENSHOT_DIR,`assistant-work-details-${width}.png`),Buffer.from(data,'base64'))}
    }
    await send('Runtime.evaluate',{expression:`Array.from(document.querySelectorAll('dialog[open] button')).at(-1).focus()`},sessionId);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9},sessionId);
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9},sessionId);
    const tabbed=await send('Runtime.evaluate',{expression:`document.activeElement===document.querySelector('dialog[open] button')`,returnByValue:true},sessionId);
    assert.equal(tabbed.result.value,true,'Tab wraps inside task details');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:8},sessionId);
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:8},sessionId);
    const reverse=await send('Runtime.evaluate',{expression:`document.activeElement===Array.from(document.querySelectorAll('dialog[open] button')).at(-1)`,returnByValue:true},sessionId);
    assert.equal(reverse.result.value,true,'Shift+Tab wraps inside task details');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27},sessionId);
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27},sessionId);
    const escaped=await send('Runtime.evaluate',{expression:`new Promise(resolve=>requestAnimationFrame(()=>resolve(!document.querySelector('dialog[open]'))))`,awaitPromise:true,returnByValue:true},sessionId);
    assert.equal(escaped.result.value,true,'Escape closes details');
  } finally {
    await closeFixtureBrowser(child,socket,browserClosed);
    rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:200});
  }
});
