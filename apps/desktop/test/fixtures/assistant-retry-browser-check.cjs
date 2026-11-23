const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\','/'),scratch=process.env.PI_SCRATCH_DIR;
if(!root||!scratch)throw Error('ASTERDESK_TEST_ROOT and PI_SCRATCH_DIR required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const dir=path.join(scratch,'retry-browser');fs.mkdirSync(dir,{recursive:true});
 const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {AssistantWorkLinks} from '${root}/apps/desktop/src/components/AssistantWorkLinks';window.stage='retrying';window.reads=0;createRoot(document.getElementById('root')).render(<AssistantWorkLinks links={['active','old','cancelled'].map(messageId=>({sessionId:'worker',messageId,taskTitle:messageId}))}/>);`;
 const mocks={
 api:`export const api={getSessionCollaboration:async(sessionId,messageId)=>{window.reads++;const status=messageId==='old'?'completed':messageId==='cancelled'?'cancelled':window.stage==='completed'?'completed':'running';return {sessionId,result:{messageId,status,turnId:'turn'},activity:window.stage==='retrying'?{state:'retrying',messageId:'active',turnId:'turn'}:undefined,recentExchanges:[]}}};`,
 'app-store':`const state={sessions:[],selectSession:async()=>{}};export const useAppStore=fn=>fn(state);useAppStore.getState=()=>state;`,
 };
 await build({stdin:{contents:entry,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:dir+'/app.js',jsx:'automatic',plugins:[{name:'isolated',setup(b){b.onResolve({filter:/.*/},a=>{const key=a.path.split('/').pop();if(mocks[key])return{path:key,namespace:'mock'}});b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}]});
 fs.writeFileSync(dir+'/index.html','<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><style>body{font:16px system-ui;padding:32px;background:white;color:#222;--text-primary:#222;--text-secondary:#666;--border:#ddd;--surface:#fafafa;--surface-hover:#eee}</style><div id="root"></div><script src="app.js"></script>');
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try{
  const page=await browser.newPage({viewport:{width:900,height:350}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.clock.install();await page.goto('file:///'+dir.replaceAll('\\','/')+'/index.html');
  await page.getByRole('button',{name:'active · 连接异常，正在重试，打开工作会话'}).waitFor();
  await page.getByRole('button',{name:'old · 已完成，打开工作会话'}).waitFor();
  await page.getByRole('button',{name:'cancelled · 已取消，打开工作会话'}).waitFor();
  await page.screenshot({path:dir+'/retrying.png'});
  await page.evaluate(()=>window.stage='running');await page.clock.runFor(4_001);
  await page.getByRole('button',{name:'active · 进行中，打开工作会话'}).waitFor();
  await page.evaluate(()=>window.stage='completed');await page.clock.runFor(4_001);
  await page.getByRole('button',{name:'active · 已完成，打开工作会话'}).waitFor();
  assert.equal(await page.locator('.assistant-work-link').count(),3);assert.deepEqual(errors,[]);
  console.log(JSON.stringify({retryVisible:true,recovered:true,completed:true,oldReceiptUnchanged:true,errors,screenshot:dir+'/retrying.png'}));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
