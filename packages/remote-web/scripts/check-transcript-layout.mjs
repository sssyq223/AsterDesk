import {checkMobileAssistant} from './check-mobile-assistant.mjs';
import {checkMobileHistory} from './check-mobile-history.mjs';
import {checkMobileQueuePreviews} from './check-mobile-queue-previews.mjs';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {spawn} from 'node:child_process';
// Explicit browser regression: build remote-web first, then run this script.
// Set ASTERDESK_TEST_BROWSER when Chromium/Edge is not installed at a default path.
const root=process.env.ASTERDESK_MOBILE_ROOT||fileURLToPath(new URL('../../../',import.meta.url)),scratch=process.env.PI_SCRATCH_DIR;
const {mobileClientHtml}=await import(pathToFileURL(root+'/packages/remote-web/dist/mobile-client.js').href);
const {sidebarScript}=await import(pathToFileURL(root+'/packages/remote-web/dist/generated/sidebar-bundle.js').href);
const html=mobileClientHtml({appVersion:'test',subprotocol:'racp.v1'}),script=html.match(/<script>([\s\S]*)<\/script>/)[1];
function section(a,b){const first=script.indexOf(a),last=script.indexOf(b,first+a.length);assert.ok(first>=0&&last>first,a);return script.slice(first,last)}
const fixture=`
const $=selector=>document.querySelector(selector),text=value=>value==null?'':String(value);
document.documentElement.dataset.theme='light';document.body.dataset.view='chat';$('#pair').hidden=true;$('#app').hidden=false;$('#app').dataset.view='chat';$('#sessionDrawer').hidden=true;$('#composer').hidden=false;$('#main').classList.add('with-composer');
${section('// These shared presentation','const PINNED_SESSIONS_KEY=')}
let connectionReady=false,currentSession='s',currentSessionMeta={},activeTurnId='t',transcript=new Map(),turnState={active:true,startedAt:Date.now()-18000,endedAt:0,status:'正在工作'},models=[],mobilePreferences={expandTools:false,showThinking:false},hasMoreHistory=false,loadingHistory=false,timerHandle=null;
const renderContext=()=>{},loadOlderHistory=()=>{},openSideAskForMessage=()=>{},sessions=[],renderComposerControls=()=>{};
const historyTurns=new Map(),historyPaging={error:false},providerRetryRequest=null,readMobileMessageChunk=()=>{},requestProviderRetry=()=>{};
${section('function messageText(','function formatElapsed(')}
${section('let submittedReading=','function formatMessageTimestamp(')}
${section('function syncComposerInset()','function statusLabel(')}
${section('const mobileTimestampFormats=', 'const CLIENT_VERSION=')}
${section('function formatMessageTimestamp(','function formatTokens(')}
${section('function syncComposerPlaceholder(','function syncSettingsMeta(')}
${section('function positionCompactionMessages(','function recordCompaction(')}
${section('function mountSheetControls()', 'function chatSheetOpen()')}
${section('const TAB_MSG_ICON=', 'function syncThemeSwitch()')}
injectMobileChrome();
let queuedTurns=[],queueBusy=false,pendingInteractions=[];
const ws=null,resolvingInteractions=new Set();
${section('function renderInteractions(){','function tickInteractions(')}
const queueSummary=turn=>turn.text,queuedTurnCopy=turn=>turn.text,bindQueueDrag=()=>{},openQueueEditor=()=>{},cancelQueuedTurn=()=>{};
${section('const queuePreviews=','function confirmSubmittedTurn(')}
${section('function queuedTurnImages(', 'function openQueueEditor(')}
${section('function renderQueue()','function interactionKey(')}
const make=(id,role,content,extra={})=>normalizeMessage({id,role,content,createdAt:new Date(turnState.startedAt).toISOString(),status:'complete',...extra});
window.fill=(kind='tool')=>{resetSubmittedReading();followTranscriptBottom=true;turnState.active=true;transcript=new Map();
 for(let i=0;i<14;i++){transcript.set('u'+i,make('u'+i,'user','历史请求 '+i));transcript.set('a'+i,make('a'+i,'assistant','历史正文用于真实页面滚动。\\n\\n'+('正文内容。'.repeat(12))));}
 transcript.set('u',make('u','user','继续检查消息底部跟随、队列遮挡和已思考间距。'));
 transcript.set('activity',kind==='tool'?make('activity','tool','',{toolName:'Read',toolArgs:{path:'src/mobile-client.ts'},toolStatus:'success'}):make('activity','assistant','',{thinking:'已完成这一步思考'}));
 transcript.set('answer',make('answer','assistant','最新回复正文。'));renderTranscript();scrollToLatest();};
window.grow=()=>{transcript.get('answer').text+='\\n\\n'+('流式回复要停在队列上方。'.repeat(120));renderTranscript()};
window.queue=count=>{queuedTurns=Array.from({length:count},(_,i)=>({id:'q'+i,text:'队列消息 '+i+'：保留共享样式'}));renderQueue()};
window.state=()=>{const last=$('#chat').lastElementChild,composer=$('#composer'),answer=$('[data-message-id="answer"] .message-frame')||$('[data-message-id="answer"]');return {gap:composer.getBoundingClientRect().top-last.getBoundingClientRect().bottom,top:scrollRoot().scrollTop,manual:manualTranscriptScroll,follow:followTranscriptBottom,reading:!!submittedReading,overflow:document.documentElement.scrollWidth>innerWidth,queueHeight:$('.composer-queued-prompts')?.getBoundingClientRect().height||0,answerTop:answer?.getBoundingClientRect().top}};
window.spacing=()=>{const last=$('#chat').lastElementChild,body=last.querySelector('[data-message-id="answer"] .message-bubble'),header=last.querySelector('.tool-row.thinking>.tool-row-header,.tool-activity-group>.tool-activity-header');if(!body||!header)throw Error('Missing visible activity/body');const step=header.closest('.turn-process-step');return {gap:body.getBoundingClientRect().top-header.getBoundingClientRect().bottom,stepGap:body.getBoundingClientRect().top-step.getBoundingClientRect().bottom,height:header.getBoundingClientRect().height,margin:getComputedStyle(header.parentElement).marginBottom,html:header.outerHTML.slice(0,180)}};
${section("if(globalThis.ResizeObserver){new ResizeObserver(syncComposerInset)", "async function restoreDesktopConnection(){")}fill();queue(0);window.fixtureReady=true;
`;
const output=html.replace(/<script>[\s\S]*<\/script>/,()=>`<script>${sidebarScript.replaceAll('</script','<\\/script')}</script><script>${fixture.replaceAll('</script','<\\/script')}</script>`);
const directory=mkdtempSync(join(scratch||tmpdir(),'asterdesk-mobile-follow-')),file=join(directory,'fixture.html');writeFileSync(file,output);
const browser=process.env.ASTERDESK_TEST_BROWSER||['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);assert.ok(browser&&existsSync(browser),'Set ASTERDESK_TEST_BROWSER to a Chromium browser');
const edge=spawn(browser,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+join(directory,'profile'),'about:blank'],{stdio:'ignore'});
let socket,closeBrowser;try{
 let port;for(let i=0;i<160;i++){try{port=Number(readFileSync(join(directory,'profile','DevToolsActivePort'),'utf8').split('\n')[0]);break}catch{await new Promise(r=>setTimeout(r,50))}}assert.ok(port,'debugging endpoint');
 const version=await(await fetch('http://127.0.0.1:'+port+'/json/version')).json();socket=new WebSocket(version.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject});
 let id=0;const pending=new Map();socket.onmessage=event=>{const value=JSON.parse(event.data),item=pending.get(value.id);if(item){pending.delete(value.id);value.error?item.reject(Error(JSON.stringify(value.error))):item.resolve(value.result)}};
 const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const n=++id;pending.set(n,{resolve,reject});socket.send(JSON.stringify({id:n,method,params,sessionId}))});
 closeBrowser=()=>send('Browser.close');
 const {targetId}=await send('Target.createTarget',{url:'about:blank'}),{sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});const call=(m,p)=>send(m,p,sessionId);
 const errors=[];await call('Runtime.enable');socket.addEventListener('message',event=>{const value=JSON.parse(event.data);if(value.method==='Runtime.exceptionThrown')errors.push(value.params.exceptionDetails)});
 const evaluate=async expression=>{const value=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});assert.equal(value.exceptionDetails,undefined,JSON.stringify(value.exceptionDetails));return value.result.value};
 await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await call('Emulation.setFocusEmulationEnabled',{enabled:true});await call('Page.navigate',{url:pathToFileURL(file).href});await call('Page.bringToFront');
 let ready=false;for(let i=0;i<100;i++){ready=await evaluate('!!window.fixtureReady');if(ready)break;await new Promise(r=>setTimeout(r,50))}assert.ok(ready,'fixture ready '+JSON.stringify(errors));
 const settle=()=>evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))))');
 assert.ok(await evaluate("$('#prompt').getBoundingClientRect().width>180 && !!$('#chatSheet #permissionControl')"));
 // Losing the provisional thinking step must not depend on a React remount.
 const displayedSteps=await evaluate(`(()=>{
  const original={currentSession,activeTurnId,transcript,hasMoreHistory,turnState};
  const show=(session,body,{next=false,live='live',history='history',finished=false,preview=false,steps=23,reply='reply'}={})=>{
   const active=!finished&&!preview;
   currentSession=session;activeTurnId=active?live:null;hasMoreHistory=true;
   turnState=active?original.turnState:{active:false,startedAt:0,endedAt:0,status:finished?'已完成':'',activity:finished?'turn':''};
   historyTurns.clear();
   historyTurns.set(history,{turnId:history,liveTurnId:live,steps,partialBefore:true,partialAfter:false});
   transcript=new Map();
   const tool=(id,turnId)=>make(id,'tool','',{turnId,toolCallId:id,toolName:'Read',toolStatus:'success'});
   transcript.set('last',{...tool('last',history),historyTurnId:history});
   transcript.set(reply,make(reply,'assistant',body,{turnId:live,thinking:'Checking',status:next||finished?'complete':'streaming'}));
   if(next)transcript.set('next',tool('next',live));
   renderTranscript();
   const label=$('#chat .turn-process-label').innerText;
   return Number(label.match(/([0-9]+) 个步骤/)?.[1]);
  };
  const steps=[show('s',''),show('s','Before')];
  AsterDeskSidebar.clearTranscript($('#chat'));
  steps.push(show('other','Other'),show('s','Before + missed'),
   show('s','Before + missed + after',{next:true}),show('s','New',{live:'new',history:'new-history',steps:1}),
   show('s',''),show('s','Final',{finished:true}),show('s','',{live:'another'}),
   show('s','Different reply',{live:'another',reply:'different'}));
  const mapped=[show('mapped','',{history:'live'})];
  AsterDeskSidebar.clearTranscript($('#chat'));
  mapped.push(show('mapped','Preview',{preview:true,history:'live'}),show('mapped','Attached'),
   show('mapped','Done',{finished:true}),show('mapped','No stale step'),
   show('mapped',''),show('mapped','Another turn',{live:'other-live'}),
   show('mapped',''),show('mapped','Corrected',{steps:21}));
  for(let i=0;i<11;i++)show('cache-'+i,'');
  const bounded=[show('cache-0','Evicted'),show('cache-1','Retained')];
  // Simulate a document reload: a fresh transcript element hydrates from sessionStorage.
  show('reloaded','');
  const fresh=document.createElement('div');
  document.body.append(fresh);
  AsterDeskSidebar.renderTranscript(fresh,{
   sessionKey:'reloaded',groups:[{turnId:'live',history:{turnId:'history',liveTurnId:'live',steps:23,partialBefore:true,partialAfter:false},request:null,responses:[{id:'reply',role:'assistant',text:'After reload',thinking:'Checking',status:'streaming',turnId:'live'}],metrics:{steps:23,durationMs:0}}],
   turnState:original.turnState,expandTools:false,showThinking:false,hasMoreHistory:true,loadingHistory:false,
   displayText:m=>m.text||'',modelLabel:()=>'',timestamp:()=>null,onSource:()=>{},onSideAsk:()=>{},onHistory:()=>{},toolAction:()=>'read',toolLabel:()=>'Read',
  });
  const afterReload=Number(fresh.querySelector('.turn-process-label')?.innerText.match(/([0-9]+) 个步骤/)?.[1]);
  AsterDeskSidebar.clearTranscript(fresh);fresh.remove();
  historyTurns.clear();({currentSession,activeTurnId,transcript,hasMoreHistory,turnState}=original);renderTranscript();
  return {steps,mapped,bounded,afterReload};
 })()`);
 assert.deepEqual(displayedSteps.steps,[24,24,23,24,25,1,24,23,24,23]);
 assert.deepEqual(displayedSteps.mapped,[24,24,24,23,23,24,23,24,21]);
 assert.deepEqual(displayedSteps.bounded,[23,24]);
 assert.equal(displayedSteps.afterReload,24);
 await evaluate('syncHeaderState()');
 const composerLayout=()=>evaluate(`(()=>{const prompt=$('#prompt').getBoundingClientRect(),model=$('#assistantModel'),attach=$('#attach').getBoundingClientRect(),send=$('#send').getBoundingClientRect();return {model:getComputedStyle(model).display,modelTop:model.getBoundingClientRect().top,promptBottom:prompt.bottom,attach:attach.width,send:send.width}})()`);
 const regularLayout=await composerLayout();
 assert.equal(regularLayout.model,'flex');assert.ok(regularLayout.modelTop>=regularLayout.promptBottom);
 await evaluate("currentSessionMeta={personalAssistant:true};syncHeaderState()");
 const assistantLayout=await composerLayout();
 assert.equal(assistantLayout.model,'none');assert.ok(assistantLayout.attach>0&&assistantLayout.send>0);
 await evaluate('currentSessionMeta={};syncHeaderState()');
 assert.equal((await composerLayout()).model,'flex');
 await evaluate('currentSessionMeta={personalAssistant:true};syncHeaderState()');
 assert.equal(await evaluate("$('#headerStateText').textContent"),'处理中');
 for(const [type,label] of [['approval','等待审批'],['input','等待输入']]){
  await evaluate(`pendingInteractions=[{key:'pending',type:'${type}',request:{id:'pending',sessionId:'s',questions:[]}}];renderInteractions()`);
  assert.equal(await evaluate("$('#headerStateText').textContent"),label);
  await evaluate("pendingInteractions=[];renderInteractions()");
  assert.equal(await evaluate("$('#headerStateText').textContent"),'处理中');
 }
 await evaluate("currentSessionMeta={}");
 // Android and iOS can resize only the visual viewport and pan it on focus.
 // Keep the layout viewport at 844px, including during the scroll-only event.
 const keyboard=async(height,offsetTop=0,event='resize',scale=1)=>{
  await evaluate(`Object.defineProperties(visualViewport,{
   height:{configurable:true,value:${height}},offsetTop:{configurable:true,value:${offsetTop}},
   scale:{configurable:true,value:${scale}}});visualViewport.dispatchEvent(new Event('${event}'))`);
  await settle();
  const box=await evaluate("({bottom:$('#composer').getBoundingClientRect().bottom,...state()})");
  const expected=scale===1?height+offsetTop:844;
  assert.ok(Math.abs(box.bottom-expected)<=1,JSON.stringify({height,offsetTop,scale,box}));
  return box;
 };
 await evaluate("fill();grow();$('#prompt').focus({preventScroll:true})");await settle();
 assert.ok((await keyboard(512)).gap>=15);
 assert.ok((await keyboard(512,58,'scroll')).gap>=15);
 await evaluate("queue(3);grow()");await settle();
 assert.ok((await evaluate('state()')).gap>=15);
 assert.ok((await keyboard(844)).gap>=15);
 await evaluate("$('#chat').dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-300}));scrollRoot().scrollBy(0,-300)");await settle();
 const readingTop=(await evaluate('state()')).top;
 for(const view of [[512],[844],[422,0,'resize',2]])assert.ok(Math.abs((await keyboard(...view)).top-readingTop)<=1);
 await evaluate("$('#prompt').blur();delete visualViewport.height;delete visualViewport.offsetTop;delete visualViewport.scale;visualViewport.dispatchEvent(new Event('resize'))");
 await settle();
 const results=[];
 for(const width of [390,620])for(const theme of ['light','dark'])for(const safe of [0,34])for(const font of ['normal','large','xl']){
  console.log(JSON.stringify({width,theme,safe,font}));
  await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:true});
  await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)};document.documentElement.dataset.messageSize=${JSON.stringify(font)};$('#composer').style.paddingBottom='${10+safe}px';fill();queue(0);`);await settle();
  const typography=await evaluate(`(()=>{const last=$('#chat').lastElementChild,body=last.querySelector('[data-message-id="answer"] .message-text'),tool=last.querySelector('.tool-activity-header');const a=getComputedStyle(body),b=getComputedStyle(tool);return {body:parseFloat(a.fontSize),tool:parseFloat(b.fontSize),line:parseFloat(a.lineHeight),family:a.fontFamily,toolFamily:b.fontFamily,mono:getComputedStyle($('#chat')).getPropertyValue('--font-mono')}})()`);
  const scale=font==='xl'?18/14:font==='large'?16/14:1;
  assert.ok(Math.abs(typography.body-14*scale)<0.01,JSON.stringify(typography));assert.ok(Math.abs(typography.tool-14*scale)<0.01,JSON.stringify(typography));assert.ok(Math.abs(typography.line-24.5*scale)<0.02,JSON.stringify(typography));assert.equal(typography.family,typography.toolFamily);assert.ok(typography.family.startsWith('"Noto Sans SC", "Microsoft YaHei"'),JSON.stringify(typography));assert.ok(typography.mono.includes('Menlo')&&typography.mono.includes('Liberation Mono'),JSON.stringify(typography));
  // Tool chrome intentionally uses text-base, matching the desktop's final readability rule.
  const tokens=await evaluate(`(()=>{const probe=document.createElement('span');$('#chat').append(probe);const result={};for(const name of ['md','sm','xs','lg']){probe.style.fontSize='var(--text-'+name+')';result[name]=parseFloat(getComputedStyle(probe).fontSize)}probe.remove();return result})()`);
  for(const [name,size] of Object.entries({md:13,sm:12,xs:11,lg:16}))assert.ok(Math.abs(tokens[name]-size*scale)<0.01,JSON.stringify({font,tokens}));
  for(const count of [3,7,1,0]){await evaluate('queue('+count+');grow()');await settle();const state=await evaluate('state()');assert.ok(state.gap>=15&&state.gap<60,JSON.stringify({width,theme,safe,font,count,state}));assert.equal(state.overflow,false);if(count===7)assert.ok(state.queueHeight<=171&&state.queueHeight>160,'shared five-row maximum');results.push({width,theme,safe,font,count,gap:state.gap});}
  await call('Emulation.setDeviceMetricsOverride',{width,height:640,deviceScaleFactor:1,mobile:true});await settle();assert.ok((await evaluate('state()')).gap>=15,'viewport shrink keeps the tail above composer');await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:true});await settle();
  await evaluate("$('#chat').lastElementChild.style.paddingBottom='180px'");await settle();assert.ok((await evaluate('state()')).gap>=15,'asynchronous transcript layout follows without renderTranscript');await evaluate("$('#chat').lastElementChild.style.paddingBottom=''");await settle();
  await evaluate("$('#chat').dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-300}));scrollRoot().scrollBy(0,-300)");await settle();const before=await evaluate('state()');await evaluate('grow();queue(7)');await settle();const after=await evaluate('state()');assert.ok(Math.abs(after.top-before.top)<=1,JSON.stringify({manualBefore:before,manualAfter:after}));assert.equal(after.manual,true);
  await evaluate('scrollRoot().scrollBy(0,scrollRoot().scrollHeight)');await settle();await evaluate('grow()');await settle();assert.ok((await evaluate('state()')).gap>=15);
 }
 await evaluate("queue(3);fill('tool');beginSubmittedReading('u');scrollIfPinned(true)");await settle();assert.ok((await evaluate('state()')).reading,'initial submitted prompt remains readable');await evaluate('grow()');await settle();const anchor=await evaluate('state()');assert.equal(anchor.reading,false,'long output releases the submitted anchor');assert.ok(anchor.gap>=15,'released anchor follows above the queue');
 await evaluate("queue(0);fill('tool')");await settle();const tool=await evaluate('spacing()');await evaluate("fill('thinking');mobilePreferences.showThinking=true;renderTranscript()");await settle();const thinking=await evaluate('spacing()');assert.ok(tool.gap>=0&&thinking.gap>=0&&Math.abs(tool.gap-thinking.gap)<=1,JSON.stringify({tool,thinking}));
 await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});await evaluate("document.documentElement.dataset.theme='light';queue(3);fill('tool')");await settle();await evaluate('grow()');await settle();
 await evaluate(`queue(0);scrollRoot().scrollTo(0,0);turnState.active=false;turnState.status='已完成';hasMoreHistory=true;
 historyTurns.set('page',{turnId:'page',request:make('request','user','请查一下'),partialBefore:true,partialAfter:false,steps:41,durationMs:67000});
 transcript=mergeTranscriptHistory([make('step','tool','internal',{toolName:'Read',turnId:'page'}),make('answer','assistant','完成了',{turnId:'page',modelId:'private-model'})],[],true);renderTranscript()`);
 const summary=await evaluate("$('#chat').textContent");
 assert.match(summary,/41 个步骤/);assert.match(summary,/用时1分7秒/);assert.doesNotMatch(summary,/加载更早步骤/);assert.ok(await evaluate("!!document.querySelector('#chat .history-header')"));
 await evaluate(`turnState.active=true;transcript.set('next',make('next','tool','',{turnId:'page'}));renderTranscript()`);
 assert.match(await evaluate("$('#chat').textContent"),/43 个步骤/);
 await evaluate(`turnState.active=false;transcript.delete('next');currentSessionMeta={personalAssistant:true};
 transcript.set('worker',make('worker','user','worker-report',{sessionMessage:{sourceSessionId:'worker'}}));
 transcript.set('child',make('child','assistant','child-result',{parentToolCallId:'child'}));
 transcript.set('thought',make('thought','assistant','',{thinking:'hidden-thought'}));renderTranscript()`);
 await evaluate("$('#sessionTitle').textContent='个人助手';scrollToLatest()");await settle();
 const bounds=await evaluate("Array.from(document.querySelectorAll('.personal-assistant-chat .message-bubble'),node=>{const r=node.getBoundingClientRect();return {top:r.top,bottom:r.bottom,width:r.width}})");
 assert.equal(bounds.length,2);
 assert.ok(bounds.every(r=>r.width>0&&r.top>=46&&r.bottom<740),JSON.stringify(bounds));
 const bubbles=await evaluate("$('#chat').textContent");
 assert.match(bubbles,/请查一下/);assert.match(bubbles,/完成了/);
 assert.doesNotMatch(bubbles,/用时|步骤|worker-report|child-result|hidden-thought|private-model|internal/);
 assert.equal(await evaluate("$('#chat').querySelectorAll('.personal-assistant-chat .message-row').length"),2);
 if(scratch){writeFileSync(join(scratch,'mobile-follow-preview.html'),output);const {data}=await call('Page.captureScreenshot',{format:'png'});writeFileSync(join(scratch,'mobile-follow-preview.png'),Buffer.from(data,'base64'));writeFileSync(join(scratch,'mobile-follow-browser-results.json'),JSON.stringify({combinations:results.length,toolSpacing:tool,thinkingSpacing:thinking,results},null,2));}
 await evaluate('currentSessionMeta={};renderTranscript()');
 assert.equal(await evaluate("document.querySelectorAll('#chat .assistant-time-marker').length"),0);
 await evaluate(`const realNow=Date.now;
 Date.now=()=>new Date(2026,9,21,18).getTime();
 historyTurns.clear();hasMoreHistory=false;
 const timed=(id,createdAt,role='user',extra={})=>[id,make(id,role,id,{createdAt,...extra})];
 transcript=new Map([
  timed('older','2025-10-19T16:59:00'),timed('last week','2026-10-18T16:59:00'),
  timed('this week','2026-10-20T23:59:00'),timed('today','2026-10-21T00:01:00'),
  timed('answer','2026-10-21T00:05:59','assistant'),
  timed('hidden','2026-10-21T00:09:00','user',{sessionMessage:{sourceSessionId:'worker'}}),
  timed('later','2026-10-21T00:10:59')]);
 currentSessionMeta={personalAssistant:true};renderTranscript()`);
 await settle();
 const labels=()=>evaluate("Array.from(document.querySelectorAll('#chat .assistant-time-marker time'),t=>t.textContent)");
 assert.deepEqual(await labels(),['2025年10月19日 16:59','10月18日 16:59','昨天 23:59','今天 00:01','今天 00:10']);
 assert.ok(await evaluate("Array.from(document.querySelectorAll('#chat .assistant-time-marker time')).every(t=>Math.abs(t.getBoundingClientRect().x+t.getBoundingClientRect().width/2-innerWidth/2)<1)"));
 await evaluate("transcript=new Map([timed('earlier','2025-10-19T16:55:00'),...transcript]);renderTranscript()");
 assert.deepEqual(await labels(),['2025年10月19日 16:55','10月18日 16:59','昨天 23:59','今天 00:01','今天 00:10']);
 await evaluate("Date.now=()=>new Date(2026,9,22,8).getTime();document.dispatchEvent(new Event('visibilitychange'))");
 await settle();
 assert.equal((await labels()).at(-1),'昨天 00:10');
 await evaluate('Date.now=realNow;currentSessionMeta={};renderTranscript()');
 assert.deepEqual(await labels(),[]);
 await checkMobileAssistant({call,evaluate,html,directory,scratch,settle});
 await checkMobileHistory({call,evaluate,html,directory,settle});
 await checkMobileQueuePreviews({call,evaluate,html,directory,settle});
 console.log(JSON.stringify({queuePreviews:true}));
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({passed:true,assistant:true,combinations:results.length,toolSpacing:tool,thinkingSpacing:thinking}));
}finally{
 if(closeBrowser && socket?.readyState===WebSocket.OPEN)await closeBrowser();
 if(edge.exitCode===null){
  const closed=new Promise(resolve=>edge.once('exit',resolve));
  if(!closeBrowser)edge.kill();
  await closed;
 }
 socket?.close();
 await rm(directory,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
