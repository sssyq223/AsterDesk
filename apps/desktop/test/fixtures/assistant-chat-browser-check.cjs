const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../../../..'),scratch=process.env.PI_SCRATCH_DIR;
if(!scratch)throw Error('PI_SCRATCH_DIR is required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {chromium}=require(process.env.ASTERDESK_PLAYWRIGHT_MODULE||path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const bundle=await build({absWorkingDir:root,stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import{AssistantChatTasks}from'./apps/desktop/src/components/AssistantChatTasks';import i18n from 'i18next'; import {initReactI18next} from 'react-i18next'; import {zhCN} from '@asterdesk/i18n'; i18n.use(initReactI18next).init({lng:'zh-CN',resources:{'zh-CN':{translation:zhCN}},interpolation:{escapeValue:false}}); const root=createRoot(document.getElementById('root'));window.showSession=id=>root.render(<AssistantChatTasks key={id} sessionId={id}/>);window.showSession('assistant');`,resolveDir:root,loader:'tsx'},bundle:true,format:'iife',platform:'browser',jsx:'automatic',loader:{'.png':'dataurl'},outfile:path.join(scratch,'assistant-chat-fixture.js'),write:false,nodePaths:[root+'/node_modules',root+'/apps/desktop/node_modules'],plugins:[{name:'fixture',setup(b){b.onResolve({filter:/(?:lib\/api|^\.\/api)$/},()=>({path:'api',namespace:'fixture'}));b.onResolve({filter:/stores\/app-store$/},()=>({path:'store',namespace:'fixture'}));b.onResolve({filter:/^\.\/ui$/},()=>({path:'ui',namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},a=>({resolveDir:root+'/apps/desktop',loader:'tsx',contents:a.path==='store'?"export const useAppStore=f=>f({activeSessionId:'assistant',messages:[],sessions:[],runningSessions:[],pendingPermissions:[],retainedTranscripts:{}});":a.path==='api'?'export const api=window.fixtureApi;':`import React from 'react';export function Button({variant,...props}){return <button {...props}/>} `}));}}]});
 const js=bundle.outputFiles.find(f=>f.path.endsWith('.js')).text,css=bundle.outputFiles.find(f=>f.path.endsWith('.css')).text;
 const server=http.createServer((q,r)=>{r.setHeader('Content-Type','text/html');r.end('<!doctype html><meta charset="utf-8"><style>body{font:14px system-ui;margin:24px auto;max-width:760px;padding:20px}button{padding:9px 14px;cursor:pointer;border-radius:8px;border:1px solid #ccc}'+css+'</style><p id="conversation">Conversation anchor</p><div id="root"></div><script>'+js.replaceAll('</script','<\\/script')+'</script>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await chromium.launch({executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1000,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
   const proposal=(id,source,title)=>({requestId:id,sourceSessionId:source,title,objective:'完成现有项目并测试',acceptance:'相关测试通过',createdAt:1});
   window.data={available:true,sessions:[{sessionId:'assistant',projectPath:'D:/project'},{sessionId:'other',projectPath:'D:/other'}],proposals:[proposal('p1','assistant','今晚推进项目'),proposal('p2','other','另一个项目')],tasks:[],pending:[{id:'other-pending',sourceSessionId:'other',title:'其他登记',error:'不应显示'}],reports:[]};
   window.actions=[];window.listeners=new Set();window.reads=0;window.holdNext=false;window.failCreate=false;window.failRead=false;window.release=null;
   window.emit=()=>window.listeners.forEach(f=>f());
   window.fixtureApi={listProjects:async()=>({projects:[{path:'D:/project'}]}),onAssistantTasksChanged:f=>{window.listeners.add(f);return()=>window.listeners.delete(f)},assistantSnapshot:async()=>{window.reads++;if(window.failRead)throw Error('状态读取失败');const value=structuredClone(window.data);if(window.holdNext){window.holdNext=false;return new Promise(resolve=>{window.release=()=>{resolve(value);window.release=null}})}return value},assistantCreate:async input=>{window.actions.push(input);if(window.failCreate)throw Error('授权登记暂不可用');window.data.proposals=window.data.proposals.filter(p=>p.requestId!==input.requestId);window.data.tasks=[{...input,id:input.requestId,state:'pending',phase:'work',events:[],reason:'已登记，尚未开始执行'}];window.emit();return structuredClone(window.data)},assistantControl:async input=>{window.actions.push(input);window.data.proposals=window.data.proposals.filter(p=>p.requestId!==input.id);window.emit();return structuredClone(window.data)}};
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const expand=async title=>{
   await page.getByRole('button',{name:'待确认 1 · 展开'}).click();
   await page.locator('summary').filter({hasText:title}).click();
  };
  await expand('今晚推进项目');
  const confirm=page.getByRole('button',{name:'确认并派工',exact:true});await confirm.waitFor();assert.equal(await confirm.isEnabled(),false);assert.equal(await page.getByText('另一个项目',{exact:true}).count(),0);assert.equal(await page.getByText('其他登记',{exact:true}).count(),0);assert.equal(await page.evaluate(()=>window.actions.length),0);
  await page.screenshot({path:path.join(scratch,'assistant-chat-confirm.png')});
  const review=page.getByRole('checkbox',{name:/^独立评审/});
  assert.equal(await review.isChecked(),false);await review.check();
  await page.getByRole('checkbox',{name:/^授权按/}).check();await page.evaluate(()=>window.failCreate=true);await confirm.click();await page.getByRole('alert').filter({hasText:'授权登记暂不可用'}).waitFor();assert.equal(await confirm.count(),1);
  // A slow pre-mutation snapshot must not restore the proposal after confirmation.
  await page.evaluate(()=>{window.failCreate=false;window.holdNext=true;window.emit()});await page.waitForFunction(()=>!!window.release);await confirm.click();await page.getByRole('button',{name:/今晚推进项目.*待安排/}).waitFor();await page.evaluate(()=>window.release());await page.waitForFunction(()=>window.reads>=4);assert.equal(await confirm.count(),0);assert.equal(await page.evaluate(()=>window.actions.length),2);assert.equal(await page.evaluate(()=>window.actions[1].independentReview),true);assert.equal(await page.evaluate(()=>window.actions[1].sourceSessionId),'assistant');assert.equal(await page.evaluate(()=>window.actions[1].acceptance),'相关测试通过');
  await page.evaluate(()=>{window.data.available=false;window.data.reports=[{key:'r1',sourceSessionId:'assistant',taskId:'p1',title:'九点汇报',state:'running',observedAt:1000,reason:'后台保留记录',summary:'测试仍在运行，尚未通过验收'},{key:'other-report',sourceSessionId:'other',title:'其他汇报',observedAt:1000,state:'running'}];window.emit()});await page.getByRole('button',{name:'任务状态暂不可用'}).waitFor();
  assert.equal(await page.getByText(/九点汇报|其他汇报/).count(),0);
  await page.evaluate(()=>{window.data.available=true;window.emit()});
  await page.getByRole('button',{name:'任务状态暂不可用'}).waitFor({state:'hidden'});
  // A single live task stays in place through worker delivery and independent review.
  const card=page.locator('.assistant-task-card');
  const anchor=await page.locator('#conversation').boundingBox();
  await card.focus();
  await card.evaluate(el=>{window.initialCard=el});
  const update=async (change,expected)=>{
   await page.evaluate(change=>{Object.assign(window.data.tasks[0],change);window.emit()},change);
   await card.getByText(expected,{exact:true}).waitFor();
   assert.ok(await card.evaluate(el=>el===window.initialCard&&el===document.activeElement));
   assert.deepEqual(await page.locator('#conversation').boundingBox(),anchor);
  };
  await update({state:'running',workSessionId:'worker'},'执行中');
  await update({state:'selecting',phase:'review',workSummary:'Delivered'},'正在安排独立评审');
  await update({state:'reviewing',receipt:{sessionId:'reviewer',messageId:'r1'}},'独立评审中');
  await update({state:'needs_confirmation'},'需要你确认');
  await update({reviewSummary:'Reviewed'},'待验收');

  // The decision stays prominent even when a newer task is running. Ignore closed and foreign tasks.
  await page.setViewportSize({width:320,height:620});
  await page.evaluate(()=>{
   const task=window.data.tasks[0];
   task.title='今晚推进项目'.repeat(25);
   window.data.tasks=[
    {...task,id:'other',title:'Unrelated',sourceSessionId:'other'},
    {...task,id:'parallel',state:'running',title:'Parallel work'},
    {...task,id:'old',state:'cancelled',title:'Old task'},task,
   ];
   window.emit();
  });
  await card.getByText('+1',{exact:true}).waitFor();
  assert.match(await card.getAttribute('aria-label'),/今晚推进项目.*待验收.*另有 1 项/);
  assert.ok(await card.evaluate(el=>{
   const box=el.getBoundingClientRect();
   const title=el.querySelector('.assistant-task-card-title');
   const status=el.querySelector('.assistant-task-card-status');
   return box.left>=0&&box.right<=innerWidth&&el.scrollWidth<=el.clientWidth&&
     title.clientWidth>0&&title.scrollWidth>title.clientWidth&&status.scrollWidth<=status.clientWidth;
  }));
  await page.keyboard.press('Enter');
  const target=page.getByRole('article',{name:/今晚推进项目/});
  await target.getByRole('button',{name:'我已核验，确认完成'}).waitFor();
  assert.ok(await target.evaluate(el=>{
   const task=el.getBoundingClientRect();
   const viewport=el.closest('[role="tabpanel"]').getBoundingClientRect();
   return el===document.activeElement&&task.top>=viewport.top&&task.top<viewport.bottom;
  }));
  assert.equal(await page.evaluate(()=>window.listeners.size),1);
  await page.getByRole('tab',{name:/汇报/}).click();
  await page.evaluate(()=>{window.data.tasks.at(-1).state='completed';window.emit()});
  await page.getByRole('tab',{name:/任务/}).click();
  await target.getByText('已完成',{exact:true}).waitFor();
  await page.keyboard.press('Escape');
  await card.getByText('Parallel work',{exact:true}).waitFor();
  assert.ok(await card.evaluate(el=>el===document.activeElement));
  assert.equal(await page.evaluate(()=>window.actions.length),2);
  assert.equal(await page.evaluate(()=>window.listeners.size),1);
  await page.setViewportSize({width:1000,height:1000});
  // Unmount old session with a request still in flight: it cannot affect the new session.
  await page.evaluate(()=>{window.holdNext=true;window.emit()});await page.waitForFunction(()=>!!window.release);await page.evaluate(()=>window.showSession('other'));await expand('另一个项目');await page.evaluate(()=>window.release());assert.equal(await page.getByText('今晚推进项目',{exact:true}).count(),0);assert.equal(await page.evaluate(()=>window.listeners.size),1);await page.getByRole('button',{name:'丢弃提案',exact:true}).click();await page.waitForFunction(()=>window.actions.at(-1)?.id==='p2');assert.equal(await page.getByRole('button',{name:'确认并派工',exact:true}).count(),0);
  await page.evaluate(()=>window.showSession('worker'));await page.waitForFunction(()=>document.querySelector('.assistant-task-confirm-launcher')===null);assert.deepEqual(errors,[]);
  console.log('PASS: task consent, retry, stale snapshots, live card, review and acceptance, narrow layout, single subscription, focus, session switch and discard');
 }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
