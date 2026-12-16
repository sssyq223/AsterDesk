const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\','/'),scratch=process.env.PI_SCRATCH_DIR;
if(!root||!scratch)throw Error('ASTERDESK_TEST_ROOT and PI_SCRATCH_DIR required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const dir=path.join(scratch,'pause-browser');fs.mkdirSync(dir,{recursive:true});
 const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {AssistantWorkLinks} from '${root}/apps/desktop/src/components/AssistantWorkLinks';window.paused=false;window.reads=0;createRoot(document.getElementById('root')).render(<AssistantWorkLinks links={['task','cancelled','failed','resume'].map(messageId=>({sessionId:'worker',messageId,taskTitle:messageId}))}/>);`;
 const mocks={
 'react-i18next':`export const useTranslation=()=>({t:key=>key});`,
 api:`export const api={getSessionCollaboration:async(sessionId,messageId)=>{window.reads++;const status=messageId==='task'?'completed':messageId==='resume'?'running':messageId;return {sessionId,result:{messageId,status,taskOutcome:window.paused?{state:'paused'}:undefined},recentExchanges:[]}}};`,
 'app-store':`const state={sessions:[],selectSession:async()=>{}};export const useAppStore=fn=>fn(state);useAppStore.getState=()=>state;`,
 };
 await build({stdin:{contents:entry,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:dir+'/app.js',jsx:'automatic',loader:{'.css':'empty'},plugins:[{name:'isolated',setup(b){b.onResolve({filter:/.*/},a=>{const key=a.path.split('/').pop();if(mocks[key])return{path:key,namespace:'mock'}});b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
 fs.writeFileSync(dir+'/index.html','<!doctype html><meta charset="utf-8"><style>body{font:16px system-ui;padding:40px;background:#f8fafc}.assistant-work-links{display:flex;gap:14px;flex-wrap:wrap}.assistant-work-link{background:white;border:1px solid #dbe1e7;border-radius:22px;padding:12px 18px;display:flex;gap:10px;align-items:center}.assistant-work-state{color:#64748b;font-size:13px}</style><div id="root"></div><script src="app.js"></script>');
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try{
  const page=await browser.newPage({viewport:{width:1100,height:350}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.clock.install();await page.goto('file:///'+dir.replaceAll('\\','/')+'/index.html');
  const cards=page.locator('.assistant-work-link');await page.locator('[data-state="failed"]').waitFor();
  assert.equal(await cards.count(),2);
  await page.clock.runFor(90_001);await page.evaluate(()=>window.paused=true);await page.clock.runFor(30_001);
  await page.locator('[data-state="paused"]').waitFor();
  assert.equal(await cards.count(),3);
  assert.equal(await page.locator('[data-state="cancelled"]').count(),0);
  assert.equal(await page.locator('[data-state="failed"], [data-state="running"]').count(),2);
  assert.equal(await cards.first().locator('svg.lucide-circle-pause,svg.lucide-pause-circle').count(),1);
  const reads=await page.evaluate(()=>window.reads);assert(reads<50);assert.deepEqual(errors,[]);
  await page.screenshot({path:dir+'/verified.png'});console.log(JSON.stringify({latePauseAfter90Seconds:true,independentResume:true,failurePrecedence:true,reads,errors,screenshot:dir+'/verified.png'}));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
