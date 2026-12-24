import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Use the production document, selection flow and controls; replace only RPC.
export async function checkMobileHistory({call,evaluate,html,directory,settle}) {
  const fixture = `
    const historyCalls=[];let releaseHistory,rejectHistory;
    const session={id:'history-fixture',title:'Bounded history',status:'idle'};
    const message=index=>({id:'step-'+index,itemType:'message',turnId:'long-turn',status:'complete',
      content:{id:'step-'+index,role:'assistant',turnId:'long-turn',content:'Step '+index+' — '+('Reading history. '.repeat(12)),createdAt:'2026-12-23T10:00:00Z'}});
    const header={turnId:'long-turn',request:{id:'request',role:'user',turnId:'long-turn',content:'Inspect a long task'},partialBefore:true,partialAfter:false,steps:399,durationMs:67000};
    const page=before=>{const first=Math.max(0,before-100);return {items:Array.from({length:before-first},(_,i)=>message(first+i)),historyTurns:[{...header,partialBefore:first>0}],hasMore:first>0,nextCursor:first?'page:'+first:undefined}};
    rpc=async(socket,method,input={})=>{
      if(method==='session/attach')return {session,snapshot:{items:Array.from({length:80},(_,i)=>message(320+i)),hasMoreHistory:true,historyCursor:'page:320',historyTurns:[header]}};
      if(method==='events/subscribe')return {subscriptionId:'history-sub'};
      if(method==='session/history'&&input.projection==='messages'){
        historyCalls.push(input);return new Promise((resolve,reject)=>{releaseHistory=()=>resolve(page(Number(input.beforeCursor.split(':')[1])));rejectHistory=()=>reject(Error('offline'))});
      }
      return {};
    };
    window.historyFixtureReady=true;
  `;
  const file=join(directory,'history.html');
  writeFileSync(file,html.replace('void restoreDesktopConnection();',()=>fixture));
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await call('Page.navigate',{url:pathToFileURL(file).href});
  for(let i=0;i<80;i++){if(await evaluate('!!window.historyFixtureReady'))break;await settle()}
  assert.ok(await evaluate('!!window.historyFixtureReady'),'history fixture loaded');
  await evaluate(`(async()=>{
    $('#pair').hidden=true;$('#app').hidden=false;connectionReady=true;ws={readyState:1};sessions=[session];
    mobilePreferences.expandTools=true;await selectSession(session);
  })()`);
  await settle();
  assert.equal(await evaluate('historyCalls.length'),0,'opening a partial turn must not fetch its whole prefix');
  assert.equal(await evaluate("$('#chat').querySelectorAll('[data-message-id^=step-]').length"),80);
  await evaluate('scrollRoot().scrollTop=0');
  await settle();
  const anchor=()=>evaluate("$('[data-message-id=\"step-320\"]').getBoundingClientRect().top");
  const before=await anchor();
  await evaluate("scrollRoot().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-1}))");
  await settle();
  assert.equal(await evaluate('historyCalls.length'),1);
  assert.deepEqual(await evaluate('historyCalls[0]'),{sessionId:'history-fixture',projection:'messages',beforeCursor:'page:320',limit:100});
  assert.ok(Math.abs(await anchor()-before)<=1,'loading indicator preserves the reading row');
  assert.ok(await evaluate("!!document.querySelector('#chat .history-header .history-spinner')"),'the top header shows only a loading spinner');
  assert.doesNotMatch(await evaluate("$('#chat').textContent"),/加载更早步骤/);
  await evaluate(`scrollRoot().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:80}));scrollRoot().scrollBy(0,80);
    transcript.get('step-399').text+=' Tail output.'.repeat(500);renderTranscript()`);
  await settle();const moved=await anchor();
  await evaluate('releaseHistory()');await settle();
  assert.ok(Math.abs(await anchor()-moved)<=1,'page prepend preserves the latest user reading position');
  assert.equal(await evaluate('historyCalls.length'),1,'a page must not recursively fetch the rest of a long turn');
  assert.equal(await evaluate("$('#chat').querySelectorAll('[data-message-id^=step-]').length"),180);
  await evaluate('new Promise(resolve=>setTimeout(resolve,2100))');
  await evaluate('scrollRoot().scrollTop=0');await settle();
  const topAnchor=()=>evaluate("$('[data-message-id=\"step-220\"]').getBoundingClientRect().top");
  const second=await topAnchor();
  await evaluate("scrollRoot().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-1}))");
  await settle();
  assert.equal(await evaluate('historyCalls.length'),2);
  await evaluate('rejectHistory()');await settle();
  assert.ok(Math.abs(await topAnchor()-second)<=1,'failed page preserves the reading position');
  assert.equal(await evaluate('historyCalls.length'),2);
  assert.equal(await evaluate("$('#chat').textContent.includes('加载更早步骤')"),false);
  assert.equal(await evaluate("!!document.querySelector('#chat .history-header .history-spinner')"),false);
  await evaluate('new Promise(resolve=>setTimeout(resolve,2100))');
  await evaluate("scrollRoot().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-1}))");
  await settle();
  assert.equal(await evaluate('historyCalls.length'),3,'failure retries on a later upward scroll');
  await evaluate('releaseHistory()');await settle();
  assert.equal(await evaluate("$('#chat').querySelectorAll('[data-message-id^=step-]').length"),280);
  assert.ok(Math.abs(await topAnchor()-second)<=1,'automatic retry preserves the same reading row');
  console.log(JSON.stringify({history:true,pages:2,failedRetry:true,anchorDelta:await topAnchor()-second}));
  await evaluate(`(()=>{
    const root=document.createElement('div');document.body.append(root);
    const group={turnId:'hydrated-turn',request:null,metrics:{steps:2,durationMs:1000},responses:[
      {id:'reuse-step',role:'assistant',text:'Earlier process output'},
      {id:'reuse-final',role:'assistant',text:'Final output'}]};
    const props={sessionKey:'reuse-session',groups:[group],turnState:{active:false,startedAt:0,endedAt:0,status:'已完成'},
      expandTools:false,showThinking:true,hasMoreHistory:false,loadingHistory:false,
      displayText:message=>message.text||'',modelLabel:()=>'',timestamp:()=>null,
      toolAction:name=>name||'',toolLabel:name=>name,onHistory:()=>{},onSource:()=>{},onSideAsk:()=>{}};
    AsterDeskSidebar.renderTranscript(root,props);
    root.querySelector('.turn-process > .tool-activity-header').click();
    window.reuseFixture={root,props,group};
  })()`);await settle();
  assert.equal(await evaluate("reuseFixture.root.querySelector('.turn-process > .tool-activity-header').getAttribute('aria-expanded')"),'true');
  await evaluate(`reuseFixture.step=reuseFixture.root.querySelector('[data-message-id="reuse-step"]');
    reuseFixture.group.request={id:'hydrated-request',role:'user',text:'Hydrated request'};
    AsterDeskSidebar.renderTranscript(reuseFixture.root,reuseFixture.props)`);await settle();
  assert.ok(await evaluate(`reuseFixture.step!==null&&reuseFixture.step===reuseFixture.root.querySelector('[data-message-id="reuse-step"]')`),'hydration preserves expanded process DOM');
  assert.equal(await evaluate("reuseFixture.root.querySelector('.turn-process > .tool-activity-header').getAttribute('aria-expanded')"),'true');
  await evaluate(`AsterDeskSidebar.renderTranscript(reuseFixture.root,{...reuseFixture.props,sessionKey:'other-session'})`);await settle();
  assert.equal(await evaluate("reuseFixture.root.querySelector('.turn-process > .tool-activity-header').getAttribute('aria-expanded')"),'false','session switch resets disclosure');
  await evaluate('AsterDeskSidebar.clearTranscript(reuseFixture.root);reuseFixture.root.remove();delete window.reuseFixture');
  console.log(JSON.stringify({reuse:true,hydratedDisclosure:true,sessionReset:true}));
}
