import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import WebSocket from 'ws';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';
const localRequire=createRequire(import.meta.url);
const executable=process.env.ASTERDESK_TEST_BROWSER??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const root = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const modulePath = p => JSON.stringify(p.replaceAll('\\','/'));

// Only the external host API is replaced: component, store, runtime, hydration,
// checkpoint reconciliation and plans.changed projection use production wiring.
const apiSource = `
export const fixture = { pending: {}, calls: [], result: null, release: null, reject: null, deferred: false, hydration: null, hydrationRelease: null };
export const api = new Proxy({
  pendingPlans: async id => { fixture.calls.push({action:"pending",id});
    if (fixture.hydration) { const value=fixture.hydration;fixture.hydration=null;return new Promise(r=>{fixture.hydrationRelease=()=>r(value)}); }
    return fixture.pending[id] ?? {sessionId:id,state:'inactive',plans:[],pending:null,checkpoint:null,taskSlot:null};
  },
  listSessions: async () => ({sessions:[{id:'s1',mode:'plan',title:'First'},{id:'s2',mode:'agent',title:'Second'}],projects:[],projectGroups:[]}),
  configureSession: async (id,config) => {fixture.calls.push({action:'configure',...config});return {session:{id,...config},state:config.mode==='plan'?'planning':'inactive'};},
  plansResumeTask: async input => {
    fixture.calls.push({action:'resume',...input});
    if(fixture.deferred)return new Promise((resolve,reject)=>{fixture.release=resolve;fixture.reject=reject;});
    return fixture.result;
  },
  plansCancelTask: async input => {fixture.calls.push({action:'cancel',...input});return fixture.result;},
}, {get(target,key){return key in target?target[key]:()=>Promise.resolve(null);}});
`;
const flow = `
const store=useAppStore;
const state=()=>store.getState();
const check=(condition,label)=>{if(!condition)throw Error(label);checks.push(label);};
const settle=async predicate=>{for(let i=0;i<120;i++){if(predicate())return;await new Promise(requestAnimationFrame);}throw Error('Timed out: '+predicate);};
const button=label=>[...document.querySelectorAll('button')].find(b=>b.textContent===label);
const click=async label=>{await settle(()=>button(label));button(label).click();};
const idle=()=>!state().taskSlotActions.s1;
const hydrate=async (slot,checkpoint=null)=>{fixture.pending.s1={sessionId:'s1',state:'planning',plans:[],pending:null,checkpoint,taskSlot:slot};const restored=await state().restorePendingPlan('s1');if(restored==='unavailable')throw Error('Hydration failed: '+JSON.stringify({calls:fixture.calls,pending:fixture.pending,sessions:state().sessions}));await new Promise(requestAnimationFrame);};
const slot={id:'task-1',sessionId:'s1',kind:'plan',phase:'interrupted',version:2,proposalId:'p1',executionId:'old-execution'};
const checkpoint={id:'p1',sessionId:'s1',title:'Very long task title '.repeat(12),status:'interrupted',executionId:'old-execution',executionState:'interrupted',executionMode:'plan'};
await hydrate(slot,checkpoint);
await settle(()=>button('Continue'));
check(button('Continue')&&!button('Continue').disabled,'hydrated interrupted task exposes Continue');
check(getComputedStyle(document.querySelector('.task-slot-copy')).display==='flex','production task styles are loaded');
check(document.querySelector('.task-slot-copy').textContent.includes('Interrupted'),'task phase uses catalog copy');
check(Boolean(getComputedStyle(document.documentElement).getPropertyValue('--text-sm').trim()),'production typography tokens are compiled');
store.setState({subagents:{s1:[{id:'background',status:'running'}]}});await new Promise(requestAnimationFrame);
check(!button('Continue').disabled,'background Tasks do not block contract task actions');
button('Continue').focus();check(document.activeElement===button('Continue'),'Continue is keyboard focusable');
const bounds=button('Cancel task').getBoundingClientRect();check(bounds.left>=0&&bounds.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth,'long title keeps actions reachable at 360px');
// Mode changes cannot start a different contract, but Agent remains available.
await state().configureActiveSession({mode:'goal'});
check(!fixture.calls.some(c=>c.action==='configure'),'occupied slot blocks conflicting Goal mode');
await state().configureActiveSession({mode:'agent'});
check(fixture.calls.some(c=>c.action==='configure'&&c.mode==='agent'),'occupied slot permits Agent mode');
fixture.deferred=true;
await click('Continue');button('Continue')?.click();
check(fixture.calls.filter(c=>c.action==='resume').length===1,'duplicate click dispatches once');
await settle(()=>button('Cancel task')?.disabled);check(button('Cancel task').disabled,'in-flight action disables cancel');
const running={...slot,phase:'running',version:3,executionId:'new-execution'};
fixture.pending.s1={...fixture.pending.s1,taskSlot:running,state:'inactive',checkpoint:{...checkpoint,executionId:'new-execution',executionState:'running'}};
fixture.release({ok:true,taskSlot:running,execution:{id:'new-execution'}});
await settle(()=>idle()&&state().planCheckpoints.s1?.executionId==='new-execution');
check(state().planCheckpoints.s1.executionId==='new-execution','resume refreshes real checkpoint attempt');
check(!button('Cancel task'),'running task does not expose cancellation');
await hydrate({...slot,version:4},checkpoint);
fixture.pending.s1={...fixture.pending.s1,taskSlot:null};fixture.result={ok:true,taskSlot:null};
await click('Cancel task');await settle(()=>idle()&&state().taskSlots.s1===null);
check(!document.querySelector('.task-slot-bar'),'cancel releases slot without reviving historical checkpoint');
store.setState({planCheckpoints:{s1:{...checkpoint,executionState:'running'}}});
check(!activeTaskExecution(state(),'s1'),'released slot does not mark historical execution active in Composer');
const goalCheckpoint={...checkpoint,kind:'goal',status:'approved',executionState:'running',markdown:'Goal detail',createdAt:'2026-01-01T00:00:00Z',updatedAt:'2026-01-01T00:00:00Z'};
await hydrate({...slot,kind:'goal',phase:'running',version:5},goalCheckpoint);
store.setState({sessions:state().sessions.map(s=>({...s,mode:'agent'}))});
await settle(()=>document.querySelector('.goal-status-chevron'));
check(document.querySelectorAll('.goal-status-bar').length===1&&!document.querySelector('.task-slot-bar'),'live Goal reuses one existing status bar in Agent mode');
document.querySelector('.goal-status-chevron').click();await settle(()=>document.getElementById('goal-status-details'));
check(document.getElementById('goal-status-details').textContent==='Goal detail','existing live Goal details remain actionable');
await hydrate(null,{...goalCheckpoint,executionState:'completed'});
store.setState({sessions:state().sessions.map(s=>({...s,mode:'agent'}))});
await settle(()=>document.querySelector('[data-goal-phase="completed"]'));
check(document.querySelectorAll('.goal-status-bar').length===1,'slot release preserves completed Goal receipt');
await hydrate({...slot,version:5},checkpoint);
store.setState({runningSessions:{s1:true}});await settle(()=>button('Cancel task')?.disabled);
check(button('Cancel task').disabled,'parent running turn blocks cancel');
store.setState({runningSessions:{},pendingPlans:{s1:{status:'pending'}}});await new Promise(requestAnimationFrame);
check(button('Continue').disabled,'pending approval keeps existing Approve/Reject path');
store.setState({pendingPlans:{}});await settle(()=>!button('Continue')?.disabled);
for(const [key,value] of [['pendingPermissions',{s1:[{id:'permission'}]}],['pendingAsks',{s1:[{id:'ask'}]}],['manualCompactions',{s1:{phase:'running'}}]]){
  store.setState({[key]:value});await settle(()=>button('Continue')?.disabled);
  check(button('Cancel task').disabled,key+' blocks actions while parent is busy');
  store.setState({[key]:{}});await settle(()=>!button('Continue')?.disabled);
}
await click('Continue');
const latest={...slot,version:7,phase:'planning'};
fixture.pending.s1={...fixture.pending.s1,taskSlot:latest};state().handlePlansChanged(fixture.pending.s1);
fixture.release({ok:true,taskSlot:{...latest,version:6,phase:'running'}});
await settle(idle);check(state().taskSlots.s1.version===7,'newer plans.changed wins over stale action response');
state().handlePlansChanged({...fixture.pending.s1,taskSlot:{...latest,version:6,phase:'interrupted'}});
check(state().taskSlots.s1.version===7,'older task event is ignored');
fixture.pending.s1={...fixture.pending.s1,taskSlot:{...latest,version:6}};
await state().restorePendingPlan('s1');
check(state().taskSlots.s1.version===7,'older hydration cannot overwrite newer task event');
fixture.pending.s1={...fixture.pending.s1,taskSlot:latest};
fixture.hydration={...fixture.pending.s1};const waiting=state().restorePendingPlan('s1');
state().handlePlansChanged({sessionId:'s1',state:'inactive',pending:null,taskSlot:null});
fixture.hydrationRelease();await waiting;
check(state().taskSlots.s1===null,'release event invalidates in-flight hydration');
await hydrate({...slot,version:8},checkpoint);await click('Continue');
store.setState({activeSessionId:'s2'});await settle(()=>!document.querySelector('.task-slot-bar'));
fixture.release({ok:true,taskSlot:null});await settle(idle);
check(state().taskSlots.s1.version===8,'session switch ignores late action response');
const priorResumeCount=fixture.calls.filter(c=>c.action==='resume').length;
await state().resumePlanTask({sessionId:'s1',taskId:'task-1',version:8});
check(fixture.calls.filter(c=>c.action==='resume').length===priorResumeCount,'inactive session action cannot dispatch');
store.setState({activeSessionId:'s1'});await settle(()=>button('Continue'));
await state().cancelPlanTask({sessionId:'s1',taskId:'task-1',version:1});
check(fixture.calls.filter(c=>c.action==='cancel').length===1,'captured stale version cannot cancel');
await click('Continue');store.setState({activeSessionId:'s2'});await settle(()=>!document.querySelector('.task-slot-bar'));
store.setState({activeSessionId:'s1'});await settle(()=>button('Cancel task'));
fixture.release({ok:true,taskSlot:null});await settle(idle);
check(state().taskSlots.s1.version===8,'switch away and back still invalidates the original component action');
await hydrate({...slot,version:9,executionId:undefined},null);await click('Continue');
const planning={...fixture.pending.s1.taskSlot,version:10,phase:'planning'};
fixture.pending.s1={...fixture.pending.s1,taskSlot:planning};fixture.release({ok:true,taskSlot:planning});
await settle(idle);check(state().taskSlots.s1.phase==='planning'&&state().planCheckpoints.s1.executionId==='old-execution'&&!state().runningSessions.s1,'unapproved draft resumes planning without inventing active checkpoint');
await hydrate({...slot,version:11},checkpoint);await click('Continue');
const before=state().toasts.length;fixture.reject(new Error('host rejected action'));await settle(idle);
check(state().toasts.length===before+1,'host action failure produces visible toast');
await click('Continue');const rejectedCount=state().toasts.length;
fixture.release({ok:false,taskSlot:{...slot,version:12}});fixture.pending.s1={...fixture.pending.s1,taskSlot:{...slot,version:12}};
await settle(idle);check(state().toasts.length===rejectedCount+1,'stale or busy host rejection is visible and rehydrates');
await click('Continue');const replacement={...slot,id:'task-new',version:1};
fixture.pending.s1={...fixture.pending.s1,taskSlot:replacement};state().handlePlansChanged(fixture.pending.s1);
fixture.release({ok:true,taskSlot:{...slot,version:13,phase:'running'}});await settle(idle);
check(state().taskSlots.s1.id==='task-new','replaced task identity wins over late response');
await click('Continue');const toastCount=state().toasts.length;reactRoot.unmount();
fixture.reject(new Error('late disposed action'));await settle(idle);
check(state().toasts.length===toastCount,'disposed component ignores late failures');
fixture.hydration={...fixture.pending.s1};const deletedRead=state().restorePendingPlan('s1');
state().forgetDeletedSession('s1');
fixture.hydrationRelease();await deletedRead;
check(state().taskSlots.s1===undefined,'deleted session ignores late hydration');
state().handlePlansChanged(fixture.pending.s1);
check(state().taskSlots.s1===undefined,'deleted session ignores late task event');
return checks;
`;

test('persistent task hydration, Continue, Cancel, stale and lifecycle user path', {timeout:45000,skip:!existsSync(executable)&&'Set ASTERDESK_TEST_BROWSER to an installed Chromium browser'}, async () => {
  const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR??tmpdir(),'task-slot-renderer-'));
  const entry=`
import React from 'react';import {createRoot} from 'react-dom/client';
import i18n from 'i18next';import {initReactI18next} from 'react-i18next';
import {en} from ${modulePath(join(repo,'packages/i18n/src/locales/en/index.ts'))};
import {PlanTaskStatusBar} from ${modulePath(join(root,'src/components/PlanTaskStatusBar.tsx'))};
import {useAppStore} from ${modulePath(join(root,'src/stores/app-store.ts'))};
import {activeTaskExecution} from ${modulePath(join(root,'src/lib/task-slot.ts'))};
import {fixture} from 'task-slot-host';
import ${modulePath(join(repo,'packages/chat-ui/src/typography.css'))};
import ${modulePath(join(root,'src/styles/tokens.css'))};
import ${modulePath(join(root,'src/styles/base.css'))};
import ${modulePath(join(root,'src/styles/composer.css'))};
await i18n.use(initReactI18next).init({lng:'en',resources:{en:{translation:en}},interpolation:{escapeValue:false}});
useAppStore.setState({activeSessionId:'s1',sessions:[{id:'s1',mode:'plan',title:'First'},{id:'s2',mode:'agent',title:'Second'}]});
const reactRoot=createRoot(document.getElementById('root'));reactRoot.render(<PlanTaskStatusBar/>);
window.taskSlotStore=useAppStore;window.runTaskSlot=async()=>{const checks=[];${flow}};
`;
  await build({
    configFile:false, root:repo, logLevel:'error',
    build:{outDir:dir,emptyOutDir:false,minify:false,target:'es2022',rollupOptions:{input:'task-slot-entry',output:{entryFileNames:'bundle.js',assetFileNames:'[name][extname]'}}},
    resolve:{alias:['react','react-dom/client','react/jsx-runtime','i18next','react-i18next'].map(name=>({find:new RegExp('^'+name+'$'),replacement:localRequire.resolve(name)})).concat([{find:'@asterdesk/shared',replacement:join(repo,'packages/shared/src/index.ts')}])},
    plugins:[...tailwindcss(),{name:'task-slot-fixture',enforce:'pre',
      resolveId(id){if(id==='task-slot-entry')return join(root,'task-slot-entry.tsx').replaceAll('\\','/');if(id==='task-slot-host')return '\0'+id;if(/(?:^|\/)lib\/api$/.test(id))return '\0task-slot-host';},
      load(id){if(id===join(root,'task-slot-entry.tsx').replaceAll('\\','/'))return entry;if(id==='\0task-slot-host')return apiSource;},
      transform(code,id){if(id===join(root,'task-slot-entry.tsx').replaceAll('\\','/'))return import('vite').then(({transformWithEsbuild})=>transformWithEsbuild(code,'entry.tsx',{loader:'tsx',jsx:'automatic'}));}
    }]
  });
  const server=createServer(async(req,res)=>{
    try{if(req.url==='/bundle.js'){res.setHeader('content-type','text/javascript');res.end(await readFile(join(dir,'bundle.js')));}else if(req.url==='/style.css'){res.setHeader('content-type','text/css');res.end(await readFile(join(dir,'task-slot-entry.css')));}else{res.end('<!doctype html><html><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');}}catch(e){res.statusCode=500;res.end(String(e));}
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let child,socket,exitPromise,launchError;
  try{
    child=spawn(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--window-size=360,640','--remote-debugging-port=0','--user-data-dir='+join(dir,'profile'),'about:blank'],{stdio:'ignore',windowsHide:true});
    exitPromise=new Promise(resolve=>child.once('exit',resolve));child.once('error',e=>{launchError=e;});
    let address;for(let i=0;i<200;i++){if(launchError)throw launchError;try{address=(await readFile(join(dir,'profile','DevToolsActivePort'),'utf8')).trim().split(/\r?\n/);break;}catch(e){if(e.code!=='ENOENT')throw e;}await new Promise(r=>setTimeout(r,50));}
    assert.ok(address,'isolated fixture browser debugging endpoint');
    socket=new WebSocket('ws://127.0.0.1:'+address[0]+address[1]);await new Promise((r,j)=>{socket.once('open',r);socket.once('error',j);});
    let serial=0;const requests=new Map(),errors=[];socket.on('message',raw=>{const msg=JSON.parse(raw);if(msg.method==='Runtime.exceptionThrown')errors.push(msg.params.exceptionDetails);if(msg.id){const r=requests.get(msg.id);requests.delete(msg.id);msg.error?r?.reject(new Error(JSON.stringify(msg.error))):r?.resolve(msg.result);}});
    const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++serial;requests.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
    const target=await send('Target.createTarget',{url:'about:blank'});const attached=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});const sid=attached.sessionId;
    await send('Runtime.enable',{},sid);
    await send('Emulation.setDeviceMetricsOverride',{width:360,height:640,deviceScaleFactor:1,mobile:false},sid);
    await send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port},sid);
    let ready=false;for(let i=0;i<200;i++){const r=await send('Runtime.evaluate',{expression:'Boolean(window.runTaskSlot)',returnByValue:true},sid);if(r.result.value){ready=true;break;}await new Promise(r=>setTimeout(r,25));}
    assert.ok(ready,'fixture component and store loaded: '+JSON.stringify(errors));
    const result=await send('Runtime.evaluate',{expression:'window.runTaskSlot()',awaitPromise:true,returnByValue:true},sid);
    if(result.exceptionDetails){const diagnostic=await send('Runtime.evaluate',{expression:'JSON.stringify({html:document.body.innerHTML,slot:window.taskSlotStore.getState().taskSlots,checkpoint:window.taskSlotStore.getState().planCheckpoints})',returnByValue:true},sid);console.error(diagnostic.result.value,errors);}
    assert.equal(result.exceptionDetails,undefined,JSON.stringify(result.exceptionDetails));
    assert.ok(result.result.value.length>=38);console.log(result.result.value.join('\n'));
  }finally{await closeFixtureBrowser(child,socket,exitPromise);await new Promise(r=>server.close(r));await rm(dir,{recursive:true,force:true});}
});
