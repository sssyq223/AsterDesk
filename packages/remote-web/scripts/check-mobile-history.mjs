import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Use the production document, selection flow and controls; replace only RPC.
export async function checkMobileHistory({call,evaluate,html,directory,settle}) {
  const fixture = `
    const composerCalls=[];
    const inputDraft=value=>{const input=$('#prompt');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}))};
    const hit=selector=>{const element=$(selector),rect=element.getBoundingClientRect();return element.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))};
    const historyCalls=[];let releaseHistory,rejectHistory,releaseRefresh,refreshes=0;
    let recoveredAttach=null;
    const session={id:'history-fixture',title:'Bounded history',status:'idle'};
    const message=index=>({id:'step-'+index,itemType:'message',turnId:'long-turn',status:'complete',
      content:{id:'step-'+index,role:'assistant',turnId:'long-turn',content:'Step '+index+' — '+('Reading history. '.repeat(12)),createdAt:'2026-12-23T10:00:00Z'}});
    const header={turnId:'long-turn',request:{id:'request',role:'user',turnId:'long-turn',content:'Inspect a long task'},partialBefore:true,partialAfter:false,steps:399,durationMs:67000};
    const page=before=>{const first=Math.max(0,before-100);return {items:Array.from({length:before-first},(_,i)=>message(first+i)),historyTurns:[{...header,partialBefore:first>0}],hasMore:first>0,nextCursor:first?'page:'+first:undefined}};
    rpc=async(socket,method,input={})=>{
      if(['session/compact','turn/start','session/configure','turn/interrupt'].includes(method)){
        composerCalls.push([method,input]);return method==='session/configure'?{session:{...session,id:input.sessionId,mode:input.mode}}:{accepted:true};
      }
      if(method==='session/attach'&&input.sessionId==='summary'){
        const answer={...message(1),turnId:'summary-turn',content:{...message(1).content,turnId:'summary-turn'}};
        const snapshot={items:[answer],hasMoreHistory:true,historyCursor:'page:1',historyTurns:[{...header,turnId:'summary-turn',request:{...header.request,turnId:'summary-turn'},toolActions:['read','script','edit']}]};
        const result={session:{...session,id:'summary'},snapshot};
        if(refreshes++===0)return result;
        return new Promise(resolve=>{releaseRefresh=()=>resolve(result)});
      }
      // The live-turn refresh must see the same tail as the recovery event.
      if(method==='session/attach'&&input.sessionId===session.id&&recoveredAttach)return structuredClone(recoveredAttach);
      if(method==='session/attach')return {session,snapshot:{items:Array.from({length:80},(_,i)=>message(320+i)),hasMoreHistory:true,historyCursor:'page:320',historyTurns:[header]}};
      if(method==='events/subscribe')return {subscriptionId:'history-sub'};
      if(method==='session/history'&&input.projection==='messages'){
        if(input.sessionId==='summary'){
          historyCalls.push(input);
          return new Promise(resolve=>{releaseHistory=()=>resolve({items:[{...message(0),turnId:'summary-turn',content:{...message(0).content,turnId:'summary-turn'}}],historyTurns:[{...header,turnId:'summary-turn',partialBefore:false,partialAfter:true}],hasMore:false})});
        }
        historyCalls.push(input);return new Promise((resolve,reject)=>{releaseHistory=()=>resolve(page(Number(input.beforeCursor.split(':')[1])));rejectHistory=()=>reject(Error('offline'))});
      }
      return {};
    };
    const originalRender=renderTranscript;
    const commits=[];
    renderTranscript=(...args)=>{commits.push([currentSession,turnState.status]);return originalRender(...args)};
    window.historyFixtureReady=true;
  `;
  const file=join(directory,'history.html');
  writeFileSync(file,html.replace('void restoreDesktopConnection();',()=>fixture));
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await call('Page.navigate',{url:pathToFileURL(file).href});
  for(let i=0;i<80;i++){if(await evaluate('!!window.historyFixtureReady'))break;await settle()}
  assert.ok(await evaluate('!!window.historyFixtureReady'),'history fixture loaded');
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});
  await evaluate(`(()=>{
    $('#pair').hidden=true;$('#app').hidden=false;sidebarSnapshot={version:1,pinned:[],projects:[],sessions:[]};
    sessions=[{...session,title:'A long mobile session title '.repeat(6)}];setView('list');renderProjects();
  })()`);
  await settle();
  const title='#sessions .thread-item-title[data-overflow="true"] .thread-item-title-label';
  const point=await evaluate(`(()=>{const rect=$(${JSON.stringify(title)})?.getBoundingClientRect();return rect&&{x:rect.left+6,y:rect.top+6}})()`);
  assert.ok(point,'long title overflows the mobile list');
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
  await settle();
  const visible=`(async()=>{const el=$(${JSON.stringify(title)});await Promise.all(el.getAnimations().map(a=>a.finished));return getComputedStyle(el).opacity})()`;
  assert.ok(await evaluate("!!$('#sessions .thread-item:hover')"),'pointer reached the session row');
  assert.equal(await evaluate(visible),'1','hover keeps the truncated title visible');
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:0,y:0});
  await evaluate("$('#sessions [data-session-id]').focus()");
  await settle();
  assert.ok(await evaluate("!!$('#sessions .thread-item:focus-within')"),'row has keyboard focus');
  assert.equal(await evaluate(visible),'1','focus keeps the truncated title visible');
  await evaluate('document.activeElement.blur();sidebarSnapshot=null');
  await call('Emulation.setEmulatedMedia',{features:[]});
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  console.log(JSON.stringify({sessionTitleHover:true}));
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
  const headerTop=await evaluate("$('.conversation-head').getBoundingClientRect().top");
  const pull=()=>evaluate(`(()=>{
    const target=$('#chat');
    function touch(type,y,x=100){const event=new Event(type,{bubbles:true,cancelable:true});
      Object.defineProperty(event,'touches',{value:type==='touchend'?[]:[{clientX:x,clientY:y}]});
      target.dispatchEvent(event);return event.defaultPrevented}
    touch('touchstart',130);touch('touchmove',132,160);touch('touchend',132);
    if(historyCalls.length)return false;
    touch('touchstart',130);let blocked=false;
    for(let y=131;y<=160;y++)blocked=touch('touchmove',y)||blocked;
    touch('touchend',160);return blocked;
  })()`);
  await evaluate('commits.length=0');
  assert.ok(await pull(),'slow pulls at the physical top must not drag the page');
  await settle();
  assert.equal(await evaluate('historyCalls.length'),1);
  const pagingCommits=await evaluate('commits.length');
  assert.deepEqual(await evaluate('historyCalls[0]'),{sessionId:'history-fixture',projection:'messages',beforeCursor:'page:320',limit:100});
  assert.ok(Math.abs(await anchor()-before)<=1,'loading indicator preserves the reading row');
  assert.ok(await evaluate("!!document.querySelector('#chat .history-header .history-spinner')"),'the top header shows only a loading spinner');
  assert.doesNotMatch(await evaluate("$('#chat').textContent"),/加载更早步骤/);
  const checkDisc=async()=>assert.ok(await evaluate(`(()=>{
    const header=$('.conversation-head'),root=scrollRoot(),disc=$('#chat .history-header .history-spinner');
    const rect=disc.getBoundingClientRect(),head=header.getBoundingClientRect();
    return !root.contains(header)&&head.top===${headerTop}&&rect.top>=head.bottom&&rect.top<head.bottom+32&&
      getComputedStyle(root).overscrollBehaviorY==='none'&&$('#chat .history-header').offsetHeight===0;
  })()`),'the loading disc floats below a stationary header');
  await checkDisc();
  await evaluate(`scrollRoot().dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:80}));scrollRoot().scrollBy(0,80);
    transcript.get('step-399').text+=' Tail output.'.repeat(500);renderTranscript()`);
  await settle();const moved=await anchor();await checkDisc();
  await evaluate(`upsertMessage({...normalizeItem(message(319)),text:'Updated before older page arrived'});releaseHistory()`);await settle();
  assert.ok(await evaluate(`transcript.get('step-319').historyTurnId==='long-turn'&&transcript.get('step-319').text==='Updated before older page arrived'`),'overlap preserves live content and history coverage');
  assert.ok(Math.abs(await anchor()-moved)<=1,'page prepend preserves the latest user reading position');
  assert.equal(await evaluate('historyCalls.length'),1,'a page must not recursively fetch the rest of a long turn');
  assert.equal(await evaluate("$('#chat').querySelectorAll('[data-message-id^=step-]').length"),180);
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
  await evaluate("mobilePreferences.expandTools=false;selectSession({...session,id:'summary'})");await settle();
  const summary='#chat .turn-process > .tool-activity-header';
  assert.equal(await evaluate('historyCalls.length'),3,'answer-only turns do not prefetch');
  assert.ok(await evaluate("!$('#chat .turn-history-actions')"),'collapsed history hides tool categories');
  await evaluate(`$('${summary}').click()`);await settle();
  assert.equal(await evaluate('historyCalls.length'),4,'expansion requests one page');
  assert.ok(await evaluate(`!$('${summary}').querySelector('.turn-history-actions')`),'tool categories never share the metrics button');
  assert.ok(await evaluate("$('#chat .turn-history-actions').textContent===[toolActionLabel('read',false),'\u5df2\u6267\u884c\u811a\u672c',toolActionLabel('edit',false)].join('、')"),'expanded details show host actions while the page is pending');
  await evaluate('releaseHistory()');await settle();
  assert.equal(await evaluate(`$('${summary}').getAttribute('aria-expanded')`),'true');
  assert.ok(await evaluate(`(()=>{const step=$('#chat [data-message-id="step-0"]').getBoundingClientRect();return step.bottom>$('.conversation-head').getBoundingClientRect().bottom&&step.top<$('#composer').getBoundingClientRect().top})()`),'opening a summary reveals the loaded details in the viewport');
  await evaluate(`(()=>{
    $('#prompt').value='Draft';scrollRoot().scrollTop=0;
    for(const [type,y] of [['touchstart',130],['touchmove',200],['touchend',200]]){
      const event=new Event(type,{bubbles:true,cancelable:true});
      Object.defineProperty(event,'touches',{value:type==='touchend'?[]:[{clientX:100,clientY:y}]});
      $('#chat').dispatchEvent(event);
    }
  })()`);await settle();
  assert.ok(await evaluate("refreshes===2&&!$('#sessionRefresh').hidden"),'an edge pull refreshes an exhausted session');
  await evaluate('releaseRefresh()');await settle();
  assert.ok(await evaluate(`$('#sessionRefresh').hidden&&$('#prompt').value==='Draft'&&$('${summary}').getAttribute('aria-expanded')==='true'`));
  await evaluate(`$('${summary}').click()`);await settle();
  assert.ok(await evaluate("!$('#chat .turn-history-actions')"),'collapsing again hides tool categories');
  assert.equal(await evaluate('historyCalls.length'),4);
  console.log(JSON.stringify({turnExpansion:true,edgeRefresh:true}));
  await evaluate("inputDraft('/');");await settle();
  assert.ok(await evaluate("!!$('#slashMenu')&&!$('#slashMenu').hidden"),'slash input opens the command picker');
  assert.ok(await evaluate(`hit('#slashMenu [data-command="compact"]')`),'compact suggestion is reachable above the composer');
  await evaluate("$('#send').click()");
  assert.ok(await evaluate("!$('#slashMenu').hidden&&!composerCalls.length"),'sending a bare slash keeps the menu open without a turn');
  await evaluate("inputDraft('/co')");
  assert.equal(await evaluate("$('#slashMenu').querySelectorAll('button').length"),1);
  await evaluate("$('#slashMenu button').click()");await settle();
  assert.deepEqual(await evaluate('composerCalls'),[['session/compact',{sessionId:'summary'}]]);
  assert.ok(await evaluate("$('#slashMenu').hidden&&!$('#prompt').value&&turnState.activity==='compaction'"));
  await evaluate("$('#context').click();$('#compact').click();inputDraft('/compact');$('#send').click()");
  assert.equal(await evaluate('composerCalls.length'),1,'no duplicate while compacting');
  assert.equal(await evaluate("$('#prompt').value"),'/compact','busy state preserves the command');
  await evaluate("finishCompaction({occurredAt:new Date().toISOString()},{reason:'manual',ok:true});$('#send').click()");await settle();
  assert.equal(await evaluate('composerCalls[1][0]'),'session/compact','typed command is not a prompt');
  await evaluate("finishCompaction({occurredAt:new Date().toISOString()},{reason:'manual',ok:true});inputDraft('Draft');startTimer(serverNow());$('#context').click()");await settle();
  assert.ok(await evaluate("!$('#compact').disabled&&hit('#compact')"),'running task explains why compaction must wait');
  await evaluate("$('#compact').click()");
  assert.equal(await evaluate('composerCalls.length'),2);
  await evaluate("finishTimer('done',serverNow());if($('#contextPanel').hidden)$('#context').click()");await settle();
  assert.ok(await evaluate("hit('#compact')"),'idle compact control receives taps');
  await evaluate("$('#compact').click()");await settle();
  assert.deepEqual(await evaluate('composerCalls[2]'),['session/compact',{sessionId:'summary'}]);
  assert.ok(await evaluate("$('#contextPanel').hidden&&$('#prompt').value==='Draft'"));
  await evaluate("finishCompaction({occurredAt:new Date().toISOString()},{reason:'manual',ok:true});inputDraft('/plan');$('#send').click()");await settle();
  assert.deepEqual(await evaluate('composerCalls[3]'),['session/configure',{sessionId:'summary',mode:'plan'}]);
  await evaluate("inputDraft('/tmp/file')");
  assert.ok(await evaluate("$('#slashMenu').hidden"),'paths do not trigger local commands');
  await evaluate("inputDraft('/');$('#context').click()");
  assert.ok(await evaluate("$('#slashMenu').hidden&&!$('#contextPanel').hidden"),'composer popovers do not overlap');
  await evaluate("inputDraft('/new');$('#slashMenu button').click()");await settle();
  assert.ok(await evaluate("!currentSession&&$('#slashMenu').hidden&&!loadDraft('summary')"),'new chat does not retain the command as a draft');
  assert.equal(await evaluate('composerCalls.length'),4);
  console.log(JSON.stringify({composerCommands:true,contextCompaction:true}));

  // During recovery, retained live rows can have fallen out of the new tail
  // window. They are still in the host's whole-turn count, even without IDs
  // linking each one to a page. Keep them readable without counting twice.
  await evaluate(`(async()=>{
    mobilePreferences.expandTools=false;
    await selectSession(session);
    const toolTime=i=>new Date(Date.parse('2026-12-23T10:00:00Z')+(i-360)*1000).toISOString();
    const tool=i=>({id:'op-'+i,itemType:'message',turnId:'long-turn',createdAt:toolTime(i),
      content:{id:'op-'+i,role:'tool',toolName:'Read',toolStatus:'success',turnId:'long-turn',createdAt:toolTime(i)}});
    const snapshot={items:[tool(253)],historyTurns:[{...header,steps:254}],hasMoreHistory:true,historyCursor:'page:253'};
    applySelectedSnapshot({session,snapshot});
    for(let i=254;i<360;i++)upsertMessage(normalizeItem(tool(i)));
    renderTranscript();
    window.resumeSteps=()=>applySelectedSnapshot({session,snapshot:{...snapshot,items:[message(360)],historyTurns:[{...header,steps:360}]}},true);
    window.addNextTool=()=>{upsertMessage(normalizeItem(tool(361)));renderTranscript()};
    const concurrent={id:'parallel',itemType:'tool',turnId:'long-turn',status:'streaming',createdAt:toolTime(355),content:{toolName:'Read'}};
    window.recoverParallel=()=>{
      recoveredAttach={session,snapshot:{...snapshot,
        activeTurn:{id:'long-turn',status:'running',startedAt:toolTime(0)},
        items:[message(360)],activeItems:[concurrent,{...concurrent,id:'stale',turnId:'old-turn'}],historyTurns:[{...header,steps:360}]}};
      applySelectedSnapshot(structuredClone(recoveredAttach),true);
    };
  })()`);await settle();
  const steps=()=>evaluate(`document.querySelector('#chat .turn-process-label').textContent`);
  assert.match(await steps(),/360/,'new live tools extend the persisted prefix');
  await evaluate('resumeSteps();void 0');await settle();
  assert.ok(await evaluate("transcript.has('op-254')&&transcript.has('op-359')"),'retain off-page live rows');
  assert.match(await steps(),/360/,'the new answer-only tail covers the old live tools');
  await evaluate('resumeSteps();void 0');await settle();
  assert.match(await steps(),/360/,'repeated reconciliation is idempotent');
  await evaluate('addNextTool()');await settle();
  assert.match(await steps(),/362/,'a later tool promotes the former answer to a step');
  await evaluate('recoverParallel();void 0');await settle();
  assert.match(await steps(),/363/,'a concurrent tool outside the persisted tail remains live');
  await evaluate('reconcileSelectedSession(true)');await settle();
  assert.match(await steps(),/363/,'reattaching the recovered turn preserves concurrent steps');
  assert.ok(await evaluate("!transcript.get('parallel').historyTurnId&&!transcript.has('stale')"));
  console.log(JSON.stringify({recoveredStepCount:true}));
  const switchStats=await evaluate(`(async()=>{
    recoveredAttach=null;
    const busy={...session,id:'busy',status:'running'};
    const select=rpc;const order=[];
    rpc=async(socket,method,input={})=>{
      if(method==='session/attach'&&input.sessionId===busy.id){
        order.push('attach');
        return {session:busy,snapshot:{activeTurn:{id:'long-turn',status:'waiting_input',startedAt:'2026-12-23T10:00:00Z'},
          items:Array.from({length:80},(_,i)=>message(i)),historyTurns:[header]}};
      }
      return select(socket,method,input);
    };
    const previousSessions=sessions,previousSnapshot=sidebarSnapshot;
    sessions=[session,busy];sidebarSnapshot={version:1,pinned:[],projects:[],sessions:[]};
    setView('list');renderProjects();
    const active=()=>$('#sessions [aria-current="page"]')?.dataset.sessionId;
    const before=active();
    const rows=new MutationObserver(()=>{});
    rows.observe($('#sessions'),{subtree:true,attributes:true,attributeFilter:['aria-current','data-meta','data-avatar']});
    commits.length=0;
    $('#sessions [data-session-id="busy"]').click();
    const hiddenWrites=rows.takeRecords().length;rows.disconnect();
    await sessionLoad.promise;
    const first=commits.slice();
    for(let i=0;i<200;i++)historyTurns.set('unused-'+i,{turnId:'unused-'+i});
    await selectSession(session);
    const kept=recentHistory.get(ws).get(busy.id).historyTurns.map(t=>t.turnId);
    order.length=0;
    const draw=renderTranscript;
    renderTranscript=(...args)=>{order.push('paint');return draw(...args)};
    await selectSession(busy);
    renderTranscript=draw;rpc=select;
    setView('list');const after=active();
    sessions=previousSessions;sidebarSnapshot=previousSnapshot;renderProjects();setView('chat');
    return {before,after,hiddenWrites,first,kept:kept.slice(0,3),count:kept.length,order};
  })()`);
  console.log(JSON.stringify({pagingCommits,...switchStats}));
  assert.equal(switchStats.before,'history-fixture');
  assert.equal(switchStats.hiddenWrites,0,'opening chat must not rewrite hidden session rows');
  assert.equal(switchStats.after,'busy','returning to the list selects the latest session');
  assert.equal(pagingCommits,0,'the loading disc does not project the full transcript');
  assert.deepEqual(switchStats.first,[['busy','等待输入']],'commit only the authoritative state');
  assert.deepEqual(switchStats.kept,['long-turn']);assert.equal(switchStats.count,1);
  assert.deepEqual(switchStats.order,['attach','paint','paint'],'attach starts before preview and final snapshot');
  const reference=await evaluate(`(async()=>{
    const title='长会话标题 测试复制和换行 '.repeat(5).trim();
    const url='asterdesk://session/'+session.id+'?title='+encodeURIComponent(title);
    const raw='['+title+']('+url+')，后续正文 '+String.fromCharCode(96)+url+String.fromCharCode(96)+' [bad](asterdesk://session/bad?title=%ZZ)';
    const source={...session,id:'reference-source'};
    const previous=rpc;
    rpc=async(socket,method,input={})=>{
      if(method==='session/attach'&&input.sessionId===source.id)return {session:source,snapshot:{items:[{...message(1),content:{...message(1).content,role:'user',content:raw}}]}};
      return previous(socket,method,input);
    };
    sessions=[source,session];await selectSession(source);
    const row=$('#chat .message-user-text'),refs=row.querySelectorAll('.mobile-session-reference');
    const before={count:refs.length,label:refs[0]?.textContent,icon:!!refs[0]?.querySelector('svg'),
      preserved:row.textContent===title+raw.slice(raw.indexOf('，后续正文')),fits:row.scrollWidth<=row.clientWidth+1,
      original:transcript.get('step-1')?.text===raw};
    refs[0]?.click();return before;
  })()`);
  assert.equal(reference.count,1,'render the copied session as a single inline link');
  assert.equal(reference.label,'长会话标题 测试复制和换行 '.repeat(5).trim());
  assert.ok(reference.icon&&reference.preserved&&reference.fits&&reference.original,JSON.stringify(reference));
  await settle();assert.equal(await evaluate('currentSession'),'history-fixture');
  console.log(JSON.stringify({sessionReference:true}));

  // Compact composer toolbar sizing, slash-menu keyboard navigation,
  // pending image attachment thumbnail preview, and copy-session-link action.
  const toolbarBox=await evaluate(`(()=>{
    const ids=['#attach','#context','#assistantModel','#send'];
    return Object.fromEntries(ids.map(id=>{const r=$(id).getBoundingClientRect();return [id,{w:Math.round(r.width*10)/10,h:Math.round(r.height*10)/10}]}));
  })()`);
  for(const [id,box] of Object.entries(toolbarBox)){
    assert.ok(box.w>0&&box.h>0&&box.h<=26.5,`${id} should use compact 26px toolbar height: ${JSON.stringify(box)}`);
  }
  await evaluate(`(()=>{
    const key=name=>{const e=new KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true});$('#prompt').dispatchEvent(e);return e.defaultPrevented};
    window.__slashKey=key;
    inputDraft('/');
  })()`);await settle();
  assert.equal(await evaluate("$('#slashMenu button.is-active')?.dataset.command"),'compact');
  assert.equal(await evaluate("$('#slashMenu button.is-active')?.getAttribute('aria-selected')"),'true');
  assert.equal(await evaluate("window.__slashKey('ArrowDown')"),true);
  assert.equal(await evaluate("$('#slashMenu button.is-active')?.dataset.command"),'new');
  assert.equal(await evaluate("window.__slashKey('ArrowUp')"),true);
  assert.equal(await evaluate("$('#slashMenu button.is-active')?.dataset.command"),'compact');
  assert.equal(await evaluate("window.__slashKey('Escape')"),true);
  assert.equal(await evaluate("$('#slashMenu').hidden"),true);
  const callsBeforeKeys=await evaluate('composerCalls.length');
  await evaluate("inputDraft('/p');window.__slashKey('Tab')");await settle();
  assert.deepEqual(await evaluate(`composerCalls[${callsBeforeKeys}]`),['session/configure',{sessionId:'history-fixture',mode:'plan'}]);
  assert.ok(await evaluate("$('#slashMenu').hidden&&!$('#prompt').value"));
  await evaluate("inputDraft('/g');window.__slashKey('Enter')");await settle();
  assert.deepEqual(await evaluate(`composerCalls[${callsBeforeKeys+1}]`),['session/configure',{sessionId:'history-fixture',mode:'goal'}]);
  assert.ok(await evaluate("$('#slashMenu').hidden&&!$('#prompt').value"));

  const thumbCheck=await evaluate(`(()=>{
    const svg=new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#4a90e2"/></svg>'],{type:'image/svg+xml'});
    const imageAtt={id:'img-preview-1',name:'screen.png',kind:'image',mimeType:'image/png'};
    const fileAtt={id:'file-preview-1',name:'notes.txt',kind:'file',mimeType:'text/plain'};
    rememberAttachmentPreview(imageAtt,svg);
    pendingAttachments=[imageAtt,fileAtt];
    renderPendingAttachments();
    const chips=[...$('#attachmentList').querySelectorAll('.attachment-chip')];
    const thumb=chips[0]?.querySelector('img.attachment-thumb');
    const rect=thumb?.getBoundingClientRect();
    const result={hidden:$('#attachmentList').hidden,count:chips.length,
      firstHasThumb:chips[0]?.classList.contains('has-thumb'),
      thumbSrc:thumb?.getAttribute('src')||'',
      thumbW:rect?Math.round(rect.width):0,thumbH:rect?Math.round(rect.height):0,
      secondHasThumb:chips[1]?.classList.contains('has-thumb'),
      secondImg:!!chips[1]?.querySelector('img')};
    chips[0]?.querySelector('button')?.click();
    result.afterFirstRemove=$('#attachmentList').querySelectorAll('.attachment-chip').length;
    $('#attachmentList .attachment-chip button')?.click();
    result.afterClearHidden=$('#attachmentList').hidden;
    return result;
  })()`);
  assert.equal(thumbCheck.hidden,false);
  assert.equal(thumbCheck.count,2);
  assert.equal(thumbCheck.firstHasThumb,true);
  assert.ok(thumbCheck.thumbSrc.startsWith('blob:'),thumbCheck.thumbSrc);
  assert.equal(thumbCheck.thumbW,28);
  assert.equal(thumbCheck.thumbH,28);
  assert.equal(thumbCheck.secondHasThumb,false);
  assert.equal(thumbCheck.secondImg,false);
  assert.equal(thumbCheck.afterFirstRemove,1);
  assert.equal(thumbCheck.afterClearHidden,true);

  const linkCheck=await evaluate(`(async()=>{
    let copied='';
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied=text}}});
    openChatSheet();
    const visibleForRegular=!$('#chatSheetCopyLinkRow').hidden;
    $('#chatSheetCopyLink').click();
    await new Promise(resolve=>setTimeout(resolve,0));
    const afterClickOpen=chatSheetOpen();
    const toastText=$('#toast').textContent;
    const expected=formatSessionLink('history-fixture','Bounded history');
    const prevMeta=currentSessionMeta,prevId=currentSession;
    currentSessionMeta={...prevMeta,personalAssistant:true};
    openChatSheet();
    const hiddenForAssistant=$('#chatSheetCopyLinkRow').hidden;
    closeChatSheet();
    currentSession=null;currentSessionMeta=null;
    openChatSheet();
    const hiddenForUnsaved=$('#chatSheetCopyLinkRow').hidden;
    closeChatSheet();
    currentSession=prevId;currentSessionMeta=prevMeta;
    return {visibleForRegular,copied,expected,afterClickOpen,toastText,hiddenForAssistant,hiddenForUnsaved};
  })()`);
  assert.equal(linkCheck.visibleForRegular,true);
  assert.equal(linkCheck.copied,linkCheck.expected);
  assert.equal(linkCheck.afterClickOpen,false);
  assert.equal(linkCheck.toastText,'已复制会话链接');
  assert.equal(linkCheck.hiddenForAssistant,true);
  assert.equal(linkCheck.hiddenForUnsaved,true);
  console.log(JSON.stringify({p2Polish:true,toolbarBox}));
}
