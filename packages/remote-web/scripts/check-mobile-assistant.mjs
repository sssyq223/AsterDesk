import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Keep the full production document and navigation. Only replace the desktop transport.
export async function checkMobileAssistant({call,evaluate,html,directory,scratch,settle}) {
  const fixture = `
    const calls=[],primary={id:'a',title:'个人助手',personalAssistant:true,status:'idle'};
    const snapshot={primarySessionId:'a',timeZone:'Asia/Shanghai',tasks:[{id:'t',title:'验证手机端断线重连',state:'running',updatedAt:Date.now()}],
      proposals:[{requestId:'p',title:'整理本周发布说明',objective:'整理本周完成的功能。',acceptance:'提供可核对的清单。',projectPath:'D:/Example'}],
      pending:[],reports:[{title:'移动端测试完成',summary:'1. **消息加载已验证** | 详情\\n要点：键盘遮挡已修复。\\n[原文](https://example.com/news)',state:'completed',observedAt:Date.now()}],
      reminders:[{id:'r',revision:1,text:'检查重连测试结果',recurrence:{frequency:'weekly',weekdays:[1,3]},state:'scheduled',dueAt:Date.now()+3600000}]};
    const profile={total:1,memories:[{id:'m',revision:2,title:'沟通偏好',content:'简短回答'}]};
    let profileDocs=null;
    const assistantSettings={assistantName:'小星',assistantPersona:'[用户画像与偏好]\\n- 称呼：阿明\\n- 回复风格：简短直给（先给结论、少铺垫、直接给可执行建议）\\n[/用户画像与偏好]',assistantTimeAwareness:true,
      session:{id:'a',providerId:'demo',modelId:'demo',thinkingLevel:'low',permissionMode:'ask',isRunning:false}};
    const worker={id:'w',title:'测试项目',modelId:'Demo',status:'running'};
    const chatCards={proposals:[],receipts:[{messageId:'r',sessionId:'w',status:'running'},{messageId:'review',sessionId:'w',status:'completed'}]};
    let delayed=false,release;
    window.confirm=()=>true;
    rpc=async (socket,method,input={})=>{
      if(method==='session/get'&&typeof input.sessionId!=='string')throw Error('Invalid session');
      calls.push({method,...input});
      if(method==='session/list')return {sessions:[primary,worker,{id:'named',title:'个人助手',status:'idle'}],sidebar:{version:1,pinned:[],projects:[],sessions:['a','w','named']}};
      if(method==='model/list')return {models:[{providerId:'demo',modelId:'demo',label:'Demo',thinkingLevels:['low','high']}]};
      if(method==='assistant/snapshot'&&input.chat)return structuredClone(chatCards);
      if(method==='assistant/snapshot'&&input.settings)return structuredClone(assistantSettings);
      if(method==='assistant/snapshot'&&window.failSeriesRead)throw Error('Offline');
      if(method==='assistant/snapshot')return structuredClone(snapshot);
      if(method==='assistant/profile')return delayed?new Promise(resolve=>release=()=>resolve(profile)):structuredClone(
        profile.profile&&input.versionId&&profileDocs?.[input.versionId]
          ? {...profile,profile:{...profile.profile,document:profileDocs[input.versionId]}}
          : profile
      );
      if(method==='assistant/command'){
        if(input.action==='open')return {sessionId:'a'};
        if(input.action==='setReminderSeriesPolicy'){
          if(window.holdSeries)await new Promise(resolve=>window.resumeSeries=resolve);
          const policy=snapshot.reminderSeriesPolicies.find(p=>p.id===input.id);
          if(!policy||policy.revision!==input.revision||policy.policyRevision!==input.policyRevision||policy.timeZone!==input.timeZone)
            throw Object.assign(Error('周期跟进状态已更新'),{code:'CONFLICT'});
          policy.enabled=input.enabled;policy.policyRevision++;
          if(input.settings)policy.settings=input.settings;
          return {};
        }
        if(input.action==='setReminderFollowUp'){
          if(window.holdFollow)await new Promise(resolve=>window.resumeFollow=resolve);
          const row=snapshot.reminderCheckIns.find(item=>item.messageId===input.messageId);
          if(!row||row.revision!==input.expectedRevision)throw Object.assign(Error('Stale'),{code:'CONFLICT'});
          const now=Date.now();
          if(input.operation==='start'){
            const {rounds,firstMinutes=30,finalMinutes=110,cutoffMinutes=120}=input.settings||{};
            row.followUp={status:'active',sent:0,rounds,timeZone:snapshot.timeZone,nextAt:now+firstMinutes*60000,
              finalAt:now+finalMinutes*60000,cutoffAt:now+cutoffMinutes*60000};
          }
          else if(input.operation==='snooze')row.followUp.nextAt=now+10*60000;
          else if(input.operation==='mute')row.followUp.status='muted';
          else if(input.operation==='skip'){
            row.skipped=true;
            if(row.followUp?.status==='active')row.followUp.status='finished';
          }
          row.revision++;
          return {};
        }
        if(input.action==='setReminderCheckIn'){
          if(window.holdCheck)await new Promise(resolve=>window.resumeCheck=resolve);
          if(window.failCheck)throw Error('Offline');
          const row=snapshot.reminderCheckIns.find(item=>item.messageId===input.messageId);
          if((row?.revision??0)!==input.expectedRevision)throw Object.assign(Error('Stale'),{code:'CONFLICT'});
          const next={messageId:input.messageId,text:'站起来喝水',checked:input.checked,revision:input.expectedRevision+1,checkedAt:Date.now()};
          if(row)Object.assign(row,next);else snapshot.reminderCheckIns.push(next);
          if(input.checked&&row?.skipped)row.skipped=false;
          if(input.checked&&row?.followUp?.status==='active')row.followUp.status='finished';
          return {};
        }
        if(input.action==='confirm')snapshot.proposals=chatCards.proposals=[];
        if(input.action==='pause')Object.assign(snapshot.tasks[0],{state:'paused',resumable:true});
        if(input.action==='edit')Object.assign(profile.memories[0],{content:input.content,revision:3});
        if(input.action==='archive')Object.assign(profile,{total:0,memories:[]});
        if(input.action==='cancelReminder')snapshot.reminders.find(r=>r.id===input.id).state='cancelled';
        if(input.action==='savePersona')Object.assign(assistantSettings,{assistantName:input.assistantName,assistantPersona:input.assistantPersona,assistantTimeAwareness:input.assistantTimeAwareness});
        if(input.action==='saveConfig')Object.assign(assistantSettings.session,{...(input.providerId?{providerId:input.providerId}:{}),...(input.modelId?{modelId:input.modelId}:{}),...(input.thinkingLevel?{thinkingLevel:input.thinkingLevel}:{}),...(input.permissionMode?{permissionMode:input.permissionMode}:{})});
        return {};
      }
      if(method==='session/get'&&input.predictionTurnId)return {prediction:'Continue <test>'};
      if(method==='session/get'&&input.includePrediction)return {session:input.sessionId==='w'?worker:primary,prediction:window.restoredPrediction??undefined};
      if(method==='session/get'||method==='session/attach')return {session:input.sessionId==='w'?worker:primary,snapshot:{items:[]}};
      if(method==='turn/start')return {turn:{id:'turn-qr',status:'running'}};
      if(method==='events/subscribe')return {subscriptionId:'test'};
      return {};
    };
    window.press=label=>{
      const button=Array.from(document.querySelectorAll('#mobileAssistant button')).find(el=>el.textContent.startsWith(label)||el.getAttribute('aria-label')===label);
      if(!button||button.matches(':disabled'))throw Error('Missing '+label+' '+$('#mobileAssistant').innerText);
      button.click();
    };
    window.updateText=value=>{
      const node=$('#mobileAssistant textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(node,value);
      node.dispatchEvent(new Event('input',{bubbles:true}));
    };
    window.followField=(name,value)=>{
      const node=document.querySelector('.ah-follow-editor [name="'+name+'"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,String(value));
      node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}));
    };
    window.hubReady=true;
`;
  const path=join(directory,'assistant.html');
  const source=html.replace('void restoreDesktopConnection();',()=>fixture)
    .replaceAll('@supports (-webkit-touch-callout:none)','@supports (display:grid)')
    .replaceAll('env(safe-area-inset-bottom)','34px');
  writeFileSync(path,source);
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await call('Page.bringToFront');
  await call('Page.navigate',{url:pathToFileURL(path).href});
  for(let i=0;i<80;i++){if(await evaluate('!!window.hubReady'))break;await settle()}
  assert.ok(await evaluate('!!window.hubReady'),'assistant page loaded');
  const act=async code=>{await evaluate(code);await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')};
  const press=label=>act('press('+JSON.stringify(label)+')');
  const screenshot=async name=>{
    if(!scratch)return;
    const {data}=await call('Page.captureScreenshot',{format:'png'});
    writeFileSync(join(scratch,'mobile-'+name+'.png'),Buffer.from(data,'base64'));
  };
  await act("$('[data-goto=assistant]').click()");
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/前往设置/);
  await act("ws={readyState:1};connectionReady=true;hasConnected=true;setConnectionState('ready')");
  assert.equal(await evaluate("calls.some(c=>c.method==='assistant/profile')"),false);
  await act("(async()=>{await refresh();$('[data-goto=list]').click()})()");
  const listIds=()=>evaluate("Array.from(document.querySelectorAll('#sessions [data-sidebar-session-row]'),row=>row.dataset.sidebarSessionRow)");
  assert.deepEqual((await listIds()).sort(),['named','w']);
  assert.equal(await evaluate("$('#listCount').textContent"),'2 个会话');
  await act(`{const search=$('#sessions input[type=search]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'个人助手');
    search.dispatchEvent(new Event('input',{bubbles:true}))}`);
  assert.deepEqual(await listIds(),['named']);
  await act(`{const search=$('#sessions input[type=search]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'');
    search.dispatchEvent(new Event('input',{bubbles:true}));$('[data-goto=assistant]').click()}`);

  for(const theme of ['light','dark']){
    await act('document.documentElement.dataset.theme='+JSON.stringify(theme));
    assert.ok(await evaluate("getComputedStyle($('#sessionDrawer')).backgroundColor===getComputedStyle(document.body).backgroundColor"));
    assert.equal(await evaluate("innerHeight-$('#tabbar').getBoundingClientRect().bottom"),22);
    assert.equal(await evaluate("$('#tabbar [aria-selected=true]').dataset.goto"),'assistant');
    assert.ok(await evaluate("$('.ah-scroll').getBoundingClientRect().bottom<=$('#tabbar').getBoundingClientRect().top+1"));
    await screenshot('assistant-'+theme);
  }
  const chatEntries=()=>evaluate(
    "Array.from(document.querySelectorAll('#mobileAssistant button'),b=>b.textContent.match(/^(开始对话|继续对话|打开助手对话)/)?.[0]).filter(Boolean)"
  );
  assert.deepEqual(await chatEntries(),['继续对话']);
  await press('任务');
  assert.deepEqual(await chatEntries(),[]);
  const authorizeProposal = async (root = '#mobileAssistant') => {
    const consent = root + ' .ah-consent input';
    const disabled = `$('${consent}').closest('form').querySelector('.ah-primary').disabled`;
    assert.equal(await evaluate(disabled), true);
    await act(`$('${consent}').click()`);
    assert.equal(await evaluate(disabled), false);
  };
  await authorizeProposal();
  await press('确认派工');
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='confirm')"),{method:'assistant/command',action:'confirm',id:'p'});
  await press('暂停调度');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/恢复调度/);
  await press('汇报');
  assert.deepEqual(await chatEntries(),[]);
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/移动端测试完成/);
  const reportMd=await evaluate(`(()=>{
    const card=$('#mobileAssistant [data-page=reports] .ah-report-card');
    const strong=card?.querySelector('.ah-markdown strong');
    const link=card?.querySelector('.ah-markdown a[href="https://example.com/news"]');
    const ol=card?.querySelector('.ah-markdown ol');
    const br=card?.querySelector('.ah-markdown br');
    return {
      hasStrong:strong?.textContent==='消息加载已验证',
      hasLink:link?.textContent==='原文'&&link?.getAttribute('target')==='_blank',
      hasList:Boolean(ol),
      hasBreak:Boolean(br),
      rawLeak:Boolean(card?.innerText.includes('**')||card?.innerText.includes('[原文]')),
      overflow:document.documentElement.scrollWidth>innerWidth+1,
    };
  })()`);
  assert.deepEqual(reportMd,{hasStrong:true,hasLink:true,hasList:true,hasBreak:true,rawLeak:false,overflow:false},`report markdown should render cleanly: ${JSON.stringify(reportMd)}`);
  await press('提醒');
  assert.match(await evaluate("document.querySelector('#mobileAssistant').innerText"), /每周一、三/);
  const reminderLayout=await evaluate(`(()=>{
    const item=$('#mobileAssistant .ah-reminder-item');
    const time=item?.querySelector('time');
    const main=item?.querySelector('.ah-reminder-main')?.getBoundingClientRect();
    const side=item?.querySelector('.ah-reminder-side')?.getBoundingClientRect();
    const btn=item?.querySelector('.ah-reminder-actions button')?.getBoundingClientRect();
    return {fontSize:parseFloat(getComputedStyle(time).fontSize),mainRight:main?.right??0,sideLeft:side?.left??0,btnHeight:btn?.height??0};
  })()`);
  assert.ok(reminderLayout.fontSize<=14,`reminder time should be compact: ${JSON.stringify(reminderLayout)}`);
  assert.ok(reminderLayout.sideLeft>=reminderLayout.mainRight-1,`reminder actions should align on the right: ${JSON.stringify(reminderLayout)}`);
  assert.ok(reminderLayout.btnHeight>0&&reminderLayout.btnHeight<=32,`reminder buttons should be compact: ${JSON.stringify(reminderLayout)}`);
  assert.deepEqual(await chatEntries(),[]);
  // Only the current scheduled recurring row and its matching server policy can opt in.
  const seriesText=()=>evaluate("$('#mobileAssistant').innerText");
  const seriesWrites=()=>evaluate("calls.filter(c=>c.action==='setReminderSeriesPolicy')");
  assert.doesNotMatch(await seriesText(),/周期跟进/,'legacy snapshot has no series controls');
  await act(`(()=>{
    const row=snapshot.reminders[0];
    snapshot.reminders.push({...row,id:'once',recurrence:undefined},{...row,id:'past',state:'delivered'},
      {...row,id:'report',reportTarget:'task'},{...row,id:'other'});
    snapshot.reminderSeriesPolicies=['r','once','past','report'].map(id=>({id,revision:id==='r'?2:1,policyRevision:0,enabled:false,timeZone:'Asia/Shanghai'}));
    window.seriesChanged=()=>document.dispatchEvent(new Event('asterdesk:assistantchange'));
    seriesChanged();
  })()`);
  assert.doesNotMatch(await seriesText(),/周期跟进/,'no controls for mismatched, absent, report, one-shot or delivered rows');
  await act('snapshot.reminderSeriesPolicies[0].revision=1;seriesChanged()');
  assert.equal((await seriesText()).match(/开启周期跟进/g)?.length,1);
  await press('开启周期跟进');
  const seriesTerms=await seriesText();
  for(const word of ['未来每次','30','110','120','最多 2 次','不跨天','时区','Asia/Shanghai','助手对话','修改','撤销'])assert.ok(seriesTerms.includes(word),word);
  await press('暂不开启');
  assert.deepEqual(await seriesWrites(),[]);
  await press('开启周期跟进');
  await act("snapshot.reminderSeriesPolicies[0].timeZone='America/Argentina/Buenos_Aires';seriesChanged()");
  assert.doesNotMatch(await seriesText(),/确认开启/,'a new snapshot invalidates the previous disclosure');
  await press('开启周期跟进');
  assert.match(await seriesText(),/America\/Argentina\/Buenos_Aires/);
  assert.ok(await evaluate("$('#mobileAssistant .ah-scroll').scrollWidth<=$('#mobileAssistant .ah-scroll').clientWidth+1"));
  await act(`window.holdSeries=true;const submitSeries=Array.from(document.querySelectorAll('#mobileAssistant button')).find(b=>b.textContent==='确认开启');submitSeries.click();submitSeries.click()`);
  assert.ok(await evaluate("$('#mobileAssistant .ah-reminder-actions button').matches(':disabled')"));
  assert.doesNotMatch(await seriesText(),/撤销周期跟进/);
  const [optIn]=await seriesWrites();
  assert.ok(optIn.requestId);
  assert.deepEqual(optIn,{method:'assistant/command',action:'setReminderSeriesPolicy',id:'r',revision:1,policyRevision:0,enabled:true,requestId:optIn.requestId,timeZone:'America/Argentina/Buenos_Aires'});
  await act('window.holdSeries=false;resumeSeries()');
  assert.match(await seriesText(),/撤销周期跟进/);
  await act("snapshot.reminderSeriesPolicies[0].policyRevision++;press('撤销周期跟进')");
  assert.match(await seriesText(),/周期跟进状态已更新/);
  assert.equal((await seriesWrites()).length,2,'neither double click nor conflict replays');
  await press('撤销周期跟进');
  const revoke=(await seriesWrites()).at(-1);
  assert.notEqual(revoke.requestId,optIn.requestId);
  assert.deepEqual(revoke,{...optIn,policyRevision:2,enabled:false,requestId:revoke.requestId});
  assert.match(await seriesText(),/开启周期跟进/);
  assert.equal(await evaluate("calls.some(c=>c.action==='cancelReminder'||c.action==='updateReminder')"),false);
  await press('开启周期跟进');
  await act("window.failSeriesRead=true;press('确认开启')");
  assert.doesNotMatch(await seriesText(),/开启周期跟进|撤销周期跟进|确认开启/,'unconfirmed snapshot cannot authorize another write');
  await act("window.failSeriesRead=false;press('刷新')");
  assert.match(await seriesText(),/撤销周期跟进/);
  assert.equal((await seriesWrites()).length,4,'manual refresh only reads');
  // History is joined by immutable delivery ID and series, including renamed occurrences.
  await act(`(()=>{
    window.baseReminder=snapshot.reminders[0];
    const next={...baseReminder,seriesId:'alpha',dueAt:Date.UTC(2035,0,1,1)};
    const other={...next,seriesId:'beta',id:'b',dueAt:next.dueAt+86400000};
    const past=['done','skip','unknown','beta-done'].map((id,i)=>({...i===3?other:next,id,messageId:'assistant-reminder:'+id,
      text:i===0?'旧名字':next.text,state:'delivered',dueAt:next.dueAt-(4-i)*86400000}));
    past[1].deliveredAt=next.dueAt-60000;
    snapshot.reminders=[other,...past,next,{...past[0],id:'duplicate'},
      {...past[0],id:'mismatch',messageId:'assistant-reminder:mismatch'},
      {...past[0],id:'missing',messageId:'assistant-reminder:missing'}];
    snapshot.reminderCheckIns=past.map(({messageId,text},i)=>({messageId,text,checked:i===0||i===3,skipped:i===1,revision:1,checkedAt:0}));
    snapshot.reminderCheckIns.push({...snapshot.reminderCheckIns[0],messageId:'assistant-reminder:orphan'},
      {...snapshot.reminderCheckIns[0],messageId:'assistant-reminder:mismatch',text:'another reminder'});
    snapshot.reminderSeriesPolicies=[{id:'r',revision:1,policyRevision:7,enabled:true,timeZone:'Asia/Shanghai',
      settings:{rounds:2,firstMinutes:30,finalMinutes:110,cutoffMinutes:120}}];
    seriesChanged();
  })()`);
  const goals=()=>evaluate("Array.from(document.querySelectorAll('#mobileAssistant .ah-goal'),g=>g.innerText)");
  const [alpha,beta]=await goals();
  assert.equal((await goals()).length,2);
  assert.match(alpha,/本期已跳过[\s\S]*完成 1 · 跳过 1 · 未确认 1/);
  assert.match(beta,/本期已完成[\s\S]*完成 1 · 跳过 0 · 未确认 0/);
  assert.match(await seriesText(),/下期/);
  await press('编辑排期');
  assert.equal(await evaluate("$('#mobileAssistant textarea').value"),'检查重连测试结果');
  await press('返回');
  await press('更改跟进');
  assert.match(await seriesText(),/停止旧策略.*下一期/);
  assert.match(await seriesText(),/09:00.*09:30.*10:50.*11:00/);
  const blocked=()=>evaluate("$('#mobileAssistant .ah-follow-editor .ah-primary').matches(':disabled')");
  assert.equal(await blocked(),true,'unchanged policy cannot be reauthorized');
  for(const invalid of [34,35.5,721]){
    await act('followField("finalMinutes",'+invalid+')');
    assert.equal(await blocked(),true);
  }
  await act('followField("finalMinutes",35)');
  assert.equal(await blocked(),false);
  await act('followField("rounds",1)');
  await act('followField("cutoffMinutes",35)');
  assert.match(await seriesText(),/最多 1 次.*第 30 分钟/);
  assert.ok(await evaluate("$('#mobileAssistant .ah-scroll').scrollWidth<=$('#mobileAssistant .ah-scroll').clientWidth+1"));
  await press('确认更改');
  const changed=(await seriesWrites()).at(-1);
  assert.deepEqual([changed.id,changed.policyRevision,changed.enabled,changed.settings],['r',7,true,{rounds:1,firstMinutes:30,finalMinutes:30,cutoffMinutes:35}]);
  assert.match(await seriesText(),/实际送达后，最多 1 次/);
  await press('只停自动跟进');
  const off=(await seriesWrites()).at(-1);
  assert.equal(off.enabled,false);assert.equal('settings' in off,false);
  assert.equal(await evaluate("calls.some(c=>c.action==='cancelReminder')"),false);
  await act("snapshot.reminders.find(row=>row.id==='r').dueAt=Date.UTC(2035,0,1,15,25);seriesChanged()");
  await press('开启周期跟进');
  assert.match(await seriesText(),/当地午夜/);
  assert.equal(await blocked(),true);
  await press('暂不开启');
  await act("window.confirm=message=>{window.stopMessage=message;return false};press('停止整个计划')");
  assert.match(await evaluate('stopMessage'),/取消后续提醒/);
  assert.equal(await evaluate("calls.some(c=>c.action==='cancelReminder')"),false);
  await act("window.confirm=()=>true;press('停止整个计划')");
  const stopped=await evaluate("calls.filter(c=>c.action==='cancelReminder')");
  assert.deepEqual(stopped,[{method:'assistant/command',action:'cancelReminder',id:'r',revision:1}]);
  assert.match(await seriesText(),/暂无下期/);
  await act('delete snapshot.reminderSeriesPolicies;seriesChanged()');
  const disabledGoals=await goals();
  assert.equal(disabledGoals.length,2,'goals remain separate when follow-up is disabled');
  assert.ok(disabledGoals.some(text=>/完成 1 · 跳过 1 · 未确认 1/.test(text)));
  assert.ok(disabledGoals.some(text=>/完成 1 · 跳过 0 · 未确认 0/.test(text)));
  await act('delete snapshot.reminderCheckIns;seriesChanged()');
  assert.equal((await goals()).length,2,'legacy snapshots retain known series goals');
  assert.equal((await goals()).some(text=>text.includes('完成 1')),false,'missing feedback is not invented');
  await act('delete snapshot.reminderSeriesPolicies;delete snapshot.reminderCheckIns;snapshot.reminders=[baseReminder];seriesChanged()');
  assert.doesNotMatch(await seriesText(),/周期跟进/);
  await press('修改');
  await act("updateText('测试结果')");await press('保存提醒');
  assert.equal(await evaluate("calls.find(c=>c.action==='updateReminder').revision"),1);
  await press('取消提醒');await press('＋ 新建提醒');await act("updateText('开会')");await press('保存提醒');
  assert.ok(await evaluate("calls.find(c=>c.action==='createReminder').requestId.startsWith('mobile-')"));
  await press('返回助手');await press('用户画像');
  assert.deepEqual(await chatEntries(),[]);
  await press('编辑');
  await act("updateText('用中文回答')");await press('保存画像');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/用中文回答/);
  await press('归档');assert.equal(await evaluate("calls.find(c=>c.action==='archive').revision"),3);
  await press('返回助手');await press('继续对话');
  assert.ok(await evaluate("currentView==='chat'&&currentSessionMeta.personalAssistant&&$('#tabbar').inert&&!$('#composer').hidden&&!$('#assistantTasks').hidden"));
  assert.equal(await evaluate("calls.find(c=>c.method==='session/attach').sessionId"),'a');
  await screenshot('assistant-chat');
  await act(`transcript.clear();
    for(const [id,role,content] of [['dense-u','user','简短问题'],['dense-a','assistant','第一段回复。\\n\\n第二段回复。'],['dense-next','user','继续'],['dense-answer','assistant','收到']])
      upsertMessage(normalizeMessage({id,role,content,createdAt:'2026-10-21T10:00:00',status:'complete'}));
    renderTranscript()`);
  for(const width of [390,620])for(const theme of ['light','dark'])for(const font of ['normal','large','xl']){
    await call('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:true});
    await act(`document.documentElement.dataset.theme='${theme}';document.documentElement.dataset.messageSize='${font}'`);
    const density=await evaluate(`(()=>{
      const rows=Array.from(document.querySelectorAll('.personal-assistant-chat > .message-row'));
      return {gaps:rows.slice(1).map((row,i)=>row.getBoundingClientRect().top-rows[i].getBoundingClientRect().bottom),
        padding:rows.map(row=>getComputedStyle(row).paddingTop),
        bubbles:rows.map(row=>getComputedStyle(row.querySelector('.message-bubble')).paddingTop),
        prose:Array.from(document.querySelectorAll('.personal-assistant-chat .prose-chat'),node=>({
          line:getComputedStyle(node).lineHeight,bubble:getComputedStyle(node.closest('.message-bubble')).lineHeight,
          first:getComputedStyle(node.firstElementChild).marginTop,last:getComputedStyle(node.lastElementChild).marginBottom})),
        overflow:document.documentElement.scrollWidth>innerWidth};
    })()`);
    assert.ok(density.gaps.every(gap=>Math.abs(gap)<1),JSON.stringify({width,theme,font,density}));
    assert.deepEqual(density.padding,['5px','5px','5px','5px']);
    assert.deepEqual(density.bubbles,['9px','9px','9px','9px']);
    assert.ok(density.prose.every(p=>p.line===p.bubble&&p.first==='0px'&&p.last==='0px'),JSON.stringify(density));
    assert.equal(density.overflow,false);
  }
  await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await act("document.documentElement.dataset.messageSize='normal';transcript.clear();renderTranscript()");

  await act(`
    sessions=[primary,worker];
    const sampleAt=Date.parse('2026-10-21T10:00:02');
    const addRow=(id,role,minutes,extra={})=>upsertMessage(normalizeMessage({id,role,createdAt:new Date(sampleAt+60000*minutes).toISOString(),content:id,...extra}));
    const dispatchRow=(id,messageId,title,minutes)=>addRow(id,'tool',minutes,{
      toolName:'plugin_pi_session_orchestrator_SessionTask',toolStatus:'success',toolArgs:{action:'spawn',title},
      toolResult:{details:{accepted:true,sessionId:'w',messageId}}});
    addRow('安排检查','user',0);
    dispatchRow('hidden-tool','r','检查文档',5);
    dispatchRow('duplicate','r','重复',6);
    dispatchRow('review-tool','review','检查样式',7);
    addRow('已安排','assistant',8);
    chatCards.proposals=[{requestId:'inline',createdAt:sampleAt+60000*6,title:'准备发版',objective:'准备材料',acceptance:'提供清单'}];
    renderTranscript();
  `);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#chat .assistant-work-card'),el=>el.innerText.replace(/\\s/g,''))"),
    ['检查文档Demo进行中›']);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#chat .personal-assistant-chat > *'),el=>el.tagName)"),
    ['DIV','DIV','DIV','BUTTON','DETAILS','DIV']);
  assert.ok(await evaluate("!$('#chat .assistant-proposal').open && $('#chat .assistant-proposal').offsetHeight<=50 && $('#chat .assistant-work-card').offsetHeight<=50 && $('#chat .assistant-work-card').offsetHeight>=44"));
  await screenshot('assistant-compact');
  await act("$('#chat .assistant-proposal summary').click()");
  assert.ok(await evaluate("!$('#chat input[name=review]') && !$('#chat').innerText.includes('hidden-tool')"));
  assert.ok(await evaluate("$('#chat .ah-primary').getBoundingClientRect().height>=44 && document.documentElement.scrollWidth<=innerWidth"));
  await screenshot('assistant-cards');
  await act(`
    const bubble=$('#chat .message-bubble'),nativeTimer=window.setTimeout;
    const nativeClear=window.clearTimeout;
    let longPress;
    window.setTimeout=(fn,ms,...rest)=>ms===500?(longPress=fn,-1):nativeTimer(fn,ms,...rest);
    window.clearTimeout=id=>id===-1?longPress=undefined:nativeClear(id);
    const down=()=>bubble.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerType:'touch',isPrimary:true}));
    down();
    bubble.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientY:35}));
    if(longPress)throw Error('Scroll did not cancel the time menu');
    down();
    window.setTimeout=nativeTimer;window.clearTimeout=nativeClear;
    longPress();
  `);
  assert.match(await evaluate("$('#chat dialog[open] time').textContent"),/10:00:02/);
  await act("$('#chat dialog button').click();$('#chat .assistant-proposal summary').click()");
  await authorizeProposal('#chat .assistant-proposal');
  await act("$('#chat .assistant-proposal .ah-primary').click()");
  assert.deepEqual(await evaluate("calls.find(c=>c.id==='inline')"),{method:'assistant/command',action:'confirm',id:'inline'});
  assert.equal(await evaluate("!!$('#chat .assistant-proposal')"),false);
  await act("chatCards.receipts[0].status='completed';document.dispatchEvent(new Event('visibilitychange'))");
  assert.ok(await evaluate("!$('#chat .assistant-work-card') && !$('#chat .work-history-trigger')"));
  assert.ok(await evaluate("Date.parse(Array.from(document.querySelectorAll('#chat .assistant-time-marker time')).at(-1).dateTime)===Date.parse('2026-10-21T10:08:02')"));
  await act("$('#assistantTasks').click()");
  await act("$('#mobileAssistant .work-history-trigger').click()");
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#mobileAssistant dialog[open] .assistant-work-card'),el=>el.innerText.replace(/\\s/g,''))"),
    ['检查样式Demo已反馈›','检查文档Demo已反馈›']);
  await screenshot('assistant-history');
  await act("$('#mobileAssistant .work-history-close').click()");
  await act("setView('chat')");
  await act("chatCards.receipts[0].paused=true;chatCards.receipts[1].status='cancelled';document.dispatchEvent(new Event('visibilitychange'))");
  assert.equal(await evaluate("$('#chat .work-status').textContent"),'已暂停');
  await act("$('#assistantTasks').click()");
  assert.ok(await evaluate("$('#mobileAssistant .work-history-trigger').textContent.includes('1')"));
  assert.ok(await evaluate("!$('#mobileAssistant dialog[open]')"));
  await act("$('#mobileAssistant .work-history-trigger').click()");
  await act("$('#mobileAssistant dialog .assistant-work-card').click()");
  assert.ok(await evaluate("currentSession==='w'&&!$('#chat .assistant-work-card')&&!$('#chat .assistant-time-marker')"));
  await act("$('#openSessions').click()");await press('继续对话');
  // Returning to a focused chat can change keyboard bounds without a resize.
  await act(`$('#prompt').focus({preventScroll:true});
    Object.defineProperties(visualViewport,{height:{configurable:true,value:402},offsetTop:{configurable:true,value:0}});
    visualViewport.dispatchEvent(new Event('resize'))`);
  await settle();
  await act(`Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));delete document.hidden;
    Object.defineProperty(visualViewport,'height',{configurable:true,value:456});
    document.dispatchEvent(new Event('visibilitychange'))`);
  await settle();
  const keyboardGap=()=>evaluate("visualViewport.height+visualViewport.offsetTop-$('.composer-shell').getBoundingClientRect().bottom");
  const gap=await keyboardGap();
  assert.ok(gap>=0&&gap<=6,'Restored gap: '+gap);
  assert.ok(await evaluate("$('#prompt').getBoundingClientRect().left<$('#send').getBoundingClientRect().left"));
  assert.equal(await evaluate("getComputedStyle($('#assistantModel')).display"),'none');
  assert.ok(await evaluate("document.activeElement===$('#prompt')"));
  await act(`Object.defineProperties(visualViewport,{height:{configurable:true,value:413},offsetTop:{configurable:true,value:17}});
    window.dispatchEvent(new Event('pageshow'))`);
  assert.ok(Math.abs(await keyboardGap()-5)<=1);
  await act("currentSessionMeta={...currentSessionMeta,personalAssistant:false};syncHeaderState()");
  assert.ok(await evaluate("$('#prompt').getBoundingClientRect().bottom<=$('#send').getBoundingClientRect().top"));
  assert.equal(await evaluate("getComputedStyle($('#assistantModel')).display"),'flex');
  assert.equal(await evaluate("$('#assistantModel span').textContent"),'Demo');
  await act("$('#assistantModel').click()");
  assert.ok(await evaluate("chatSheetOpen()&&!!$('#chatSheet #modelThinkingTrigger')"));
  await act("$('#chatSheetCancel').click()");
  await act("currentSessionMeta={...currentSessionMeta,personalAssistant:true};syncHeaderState()");
  // A focused prompt and a long reply must never compete for the page scroll position.
  await act("$('#prompt').focus({preventScroll:true});$('#prompt').value='查看进展';$('#prompt').dispatchEvent(new Event('input'));$('#send').click()");
  assert.ok(await evaluate("calls.some(c=>c.method==='turn/start'&&c.input.text==='查看进展')"));
  await act("upsertMessage(normalizeMessage({id:'reply',role:'assistant',content:'长回复用于测试键盘。'.repeat(200),status:'complete'}));renderTranscript()");
  await settle();
  const pan=async offset=>{
    await evaluate(`Object.defineProperties(visualViewport,{
      height:{configurable:true,value:456},offsetTop:{configurable:true,value:${offset}}});
      visualViewport.dispatchEvent(new Event('scroll'))`);
    await settle();
    return evaluate(`(()=>{
      const composer=$('#composer').getBoundingClientRect(),last=$('.personal-assistant-chat').lastElementChild.getBoundingClientRect();
      return {page:window.scrollY,top:$('.conversation-head').getBoundingClientRect().top-visualViewport.offsetTop,
        bottom:composer.bottom-visualViewport.offsetTop,gap:composer.top-last.bottom};
    })()`);
  };
  for(const offset of [0,58,0,58,0]){
    const box=await pan(offset);
    assert.ok(box.page===0&&box.top>=-1&&box.top<12&&Math.abs(box.bottom-456)<=1&&box.gap>=15&&box.gap<40,JSON.stringify(box));
  }
  await act("$('.personal-assistant-chat').dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-300}));scrollRoot().scrollBy(0,-300)");
  const reading=await evaluate('scrollRoot().scrollTop');
  await pan(58);await pan(0);
  assert.equal(await evaluate('scrollRoot().scrollTop'),reading);
  assert.ok(await evaluate("$('.conversation').getBoundingClientRect().bottom<=$('#composer').getBoundingClientRect().top+1"));
  assert.ok(await evaluate("getComputedStyle($('#composer')).backgroundColor===getComputedStyle(document.body).backgroundColor && getComputedStyle($('.composer-shell')).boxShadow==='none'"));
  await screenshot('assistant-keyboard');
  await act("document.documentElement.dataset.theme='light'");
  await screenshot('assistant-keyboard-light');
  await act("$('#prompt').blur();delete visualViewport.height;delete visualViewport.offsetTop;visualViewport.dispatchEvent(new Event('resize'))");
  await act("$('#assistantTasks').click()");await press('汇报');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/移动端测试完成/);
  await press('返回助手');
  await act("delayed=true;press('用户画像')");
  await act("$('[data-goto=settings]').click();release()");
  assert.equal(await evaluate("$('#mobileAssistant').childElementCount"),0);
  await screenshot('settings-dark');
  await act("$('[data-goto=assistant]').click()");await press('继续对话');await act("$('#openSessions').click()");
  assert.equal(await evaluate('currentView'),'assistant');
  await act("delete snapshot.primarySessionId;press('刷新')");
  assert.deepEqual(await chatEntries(),['开始对话']);
  for(const page of ['定时提醒','用户画像']){
    await press(page);
    assert.deepEqual(await chatEntries(),[]);
    assert.match(await evaluate("$('#mobileAssistant').innerText"),/返回助手首页.*开始对话/);
    await press('返回助手');
  }
  await press('开始对话');
  assert.ok(await evaluate("currentView==='chat'&&currentSessionMeta.personalAssistant"));
  for(const [choice,base,glass] of [['aurora','light','aurora'],['winter','dark','winter'],['desktop','dark','winter'],['light','light',null]]){
    await act(`appearanceSnapshot={theme:'plugin:local.winter-glass:winter-night'};
      $('#settingsTheme').value='${choice}';$('#settingsTheme').dispatchEvent(new Event('change'))`);
    assert.deepEqual(await evaluate('[document.documentElement.dataset.theme,document.documentElement.dataset.glass||null]'),[base,glass]);
    if(glass)await screenshot(choice);
    if(choice==='winter'){
      const chatVisibility=()=>evaluate("['#chat','#prompt'].map(id=>getComputedStyle($(id)).visibility)");
      await act("$('#openSessions').click()");
      for(const view of ['list','assistant','settings']){
        await act(`$('[data-goto=${view}]').click()`);
        assert.equal(await evaluate('currentView'),view);
        assert.deepEqual(await chatVisibility(),['hidden','hidden'],view);
        await screenshot('snow-'+view);
      }
      await act("setView('assistant');setView('chat')");
      assert.deepEqual(await chatVisibility(),['visible','visible']);
    }
    if(choice==='winter'){
      const snowfall=()=>evaluate("document.getAnimations().filter(a=>a.animationName?.startsWith('winter-glass-')).length");
      assert.equal(await snowfall(),0);
      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
      await settle();
      assert.equal(await snowfall(),3);
      await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await settle();
      assert.equal(await snowfall(),0);
    }
  }
  for(const action of ['click','Tab','Escape']){
    await act(`$('#prompt').value='';activeTurnId='test';handleSessionEvent({kind:'turn.completed',turnId:'test',sessionId:currentSession})`);
    for(let i=0;i<80&&await evaluate("$('#predictionBar').hidden");i++)await settle();
    assert.ok(await evaluate("$('#predictionBar').getBoundingClientRect().bottom<=$('.composer-shell').getBoundingClientRect().top"));
    assert.equal(await evaluate("$('#takePrediction').textContent"),'Continue <test>');
    if(action==='click'){
      await call('Emulation.setTouchEmulationEnabled',{enabled:true});
      const point=await evaluate("(()=>{const r=$('#takePrediction').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
      await call('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await call('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await settle();
      await call('Emulation.setTouchEmulationEnabled',{enabled:false});
    }else await act(`$('#prompt').dispatchEvent(new KeyboardEvent('keydown',{key:'${action}'}))`);
    assert.equal(await evaluate("$('#prompt').value"),action==='Escape'?'':'Continue <test>');
    assert.ok(await evaluate("$('#predictionBar').hidden"));
  }
  await act("window.restoredPrediction='Restored on attach';$('#prompt').value='';requestPrediction()");
  for(let i=0;i<80&&await evaluate("$('#predictionBar').hidden");i++)await settle();
  assert.equal(await evaluate("$('#takePrediction').textContent"),'Restored on attach');
  await act("window.restoredPrediction=undefined;$('#dropPrediction').click()");
  assert.ok(await evaluate("$('#predictionBar').hidden"));

  // High-frequency personal assistant parity: recurring reminders & failed retry,
  // scheduled proposal confirm & task run_now / reschedule / candidate resume,
  // in-chat reminder snooze / check-in and quick-reply chips.
  await act(`(()=>{
    calls.length=0;
    snapshot.primarySessionId='a';
    const future=Date.now()+7200000;
    snapshot.proposals=[{requestId:'p-sched',title:'夜间构建',objective:'跑回归测试',acceptance:'全部通过',projectPath:'D:/Example',
      candidates:[{sessionId:'w',summary:'复用测试项目',reusable:true},{sessionId:'busy-s',summary:'忙碌会话',reusable:false}]}];
    snapshot.tasks=[
      {id:'t-sched',title:'定时巡检',state:'scheduled',startAt:future,canScheduleManage:true,updatedAt:Date.now(),modelKey:'demo/fast',summary:'长篇汇报正文不应混入任务卡',reason:'本次周期派工已完成，已自动安排下一次'},
      {id:'t-confirm',title:'待选会话任务',state:'needs_confirmation',resumable:true,updatedAt:Date.now(),candidates:[{sessionId:'w',summary:'复用测试项目',reusable:true}]},
      {id:'t-done',title:'已完成旧任务',state:'completed',updatedAt:Date.now(),summary:'已归档结果'},
    ];
    snapshot.reminders=[
      {id:'r-fail',revision:4,text:'补发提醒',state:'failed',dueAt:Date.now()-60000},
    ];
    $('#openSessions').click();
    $('[data-goto=assistant]').click();
  })()`);
  await press('任务');
  await act(`(()=>{
    const sel=$('#mobileAssistant select[aria-label="工作会话"]');
    sel.value='w';sel.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await press('定时派工');
  await authorizeProposal();
  await press('确认定时派工');
  const confirmCall=await evaluate("calls.find(c=>c.action==='confirm'&&c.id==='p-sched')");
  assert.equal(confirmCall.sessionId,'w');
  assert.equal(typeof confirmCall.startAt,'number');
  await press('立即派工');
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='run_now')"),{method:'assistant/command',action:'run_now',id:'t-sched'});
  const taskCardCheck=await evaluate(`(()=>{
    const card=$('#mobileAssistant [data-page=tasks] .ah-task-card[data-state="scheduled"]');
    const primary=card?.querySelector('.ah-task-actions button.ah-primary');
    const secondary=card?.querySelector('.ah-task-actions button:not(.ah-primary)');
    return {
      text:card?.innerText||'',
      allText:$('#mobileAssistant').innerText,
      cardBg:card?getComputedStyle(card).backgroundColor:'',
      secBg:secondary?getComputedStyle(secondary).backgroundColor:'',
      secBorder:secondary?parseFloat(getComputedStyle(secondary).borderTopWidth):0,
      primaryH:primary?primary.getBoundingClientRect().height:0,
      secH:secondary?secondary.getBoundingClientRect().height:0,
    };
  })()`);
  assert.doesNotMatch(taskCardCheck.text,/长篇汇报正文不应混入任务卡|本次周期派工已完成/,'task card must not mix report body or stale completion chatter');
  assert.doesNotMatch(taskCardCheck.allText,/已完成旧任务/,'completed tasks stay out of active task list');
  assert.notEqual(taskCardCheck.secBg,taskCardCheck.cardBg,'secondary task buttons contrast with card surface');
  assert.ok(taskCardCheck.secBorder>=1&&taskCardCheck.secH<=34&&Math.abs(taskCardCheck.primaryH-taskCardCheck.secH)<=2,JSON.stringify(taskCardCheck));
  await press('改期');
  await press('保存时间');
  const rescheduleCall=await evaluate("calls.find(c=>c.action==='reschedule')");
  assert.equal(rescheduleCall.id,'t-sched');
  assert.equal(typeof rescheduleCall.startAt,'number');
  await press('复用测试项目');
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='resume'&&c.sessionId==='w')"),{method:'assistant/command',action:'resume',id:'t-confirm',sessionId:'w'});
  await press('提醒');
  await press('重试');
  const retryCall=await evaluate("calls.find(c=>c.action==='updateReminder'&&c.id==='r-fail')");
  assert.equal(retryCall.revision,4);
  assert.equal(retryCall.text,undefined);
  await press('＋ 新建提醒');
  await act(`(()=>{
    updateText('每周站会');
    const sel=$('#mobileAssistant select[aria-label="重复周期"]');
    sel.value='weekly';sel.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await press('周二');
  await press('周五');
  await press('保存提醒');
  const createRecCall=await evaluate("calls.find(c=>c.action==='createReminder'&&c.text==='每周站会')");
  assert.deepEqual(createRecCall.recurrence,{frequency:'weekly',weekdays:[2,5]});
  await press('返回助手');
  await press('继续对话');
  await act(`(()=>{
    turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};
    transcript.clear();
    upsertMessage(normalizeMessage({id:'rem-delivered',role:'assistant',content:'提醒：站起来喝水\\n\\n原定时间：10:00（周期提醒已自动安排下一次）',createdAt:'2026-10-21T10:00:00',status:'complete'}));
    upsertMessage(normalizeMessage({id:'qr-ask',role:'assistant',content:'要不要帮你建一个明天九点的提醒？',createdAt:'2026-10-21T10:01:00',status:'complete'}));
    $('#prompt').value='保留我的草稿';
    renderTranscript();
  })()`);
  await act("Array.from(document.querySelectorAll('#chat .assistant-action-chip')).find(b=>b.textContent==='延后 10 分钟').click()");
  const snoozeCall=await evaluate("calls.find(c=>c.action==='createReminder'&&c.text==='站起来喝水')");
  assert.ok(snoozeCall?.requestId.startsWith('mobile-snooze-'));
  assert.match(await evaluate("$('#chat .assistant-action-note')?.textContent||''"),/已延后至/);
  await act("Array.from(document.querySelectorAll('#chat .assistant-action-chip')).find(b=>b.textContent==='已完成打卡').click()");
  assert.match(await evaluate("$('#chat .assistant-action-chip.is-checked')?.textContent||''"),/✓ 已打卡/);
  await act("Array.from(document.querySelectorAll('#chat .assistant-quick-replies button')).find(b=>b.textContent==='好，现在建').click()");
  const qrTurn=await evaluate("calls.find(c=>c.method==='turn/start')");
  assert.equal(qrTurn?.input?.text,'好，现在建');
  assert.equal(await evaluate("$('#prompt').value"),'保留我的草稿','quick reply preserves existing draft');
  assert.equal(await evaluate("document.querySelectorAll('#chat .assistant-quick-replies button').length"),0,'quick replies dismiss after sending');
  assert.doesNotMatch(await evaluate("$('#chat').innerText"),/开启跟进|跳过本次/,'legacy hosts cannot opt in or skip');
  console.log(JSON.stringify({assistantHighFreqParity:true}));

  // A newer host owns even the empty state. Reconnect with an old local check-in,
  // a lookalike reply, a report and an undelivered reminder in the same transcript.
  await act(`(()=>{
    calls.length=0;
    turnState={active:false};
    transcript.clear();
    const id='assistant-reminder:water';
    localStorage.setItem('asterdesk.assistant.reminderCheckins.v1',JSON.stringify({doneKeys:{[id]:{text:'站起来喝水',checkedAt:1}},countsByText:{'站起来喝水':99}}));
    snapshot.reminders=['water','report','future'].map(key=>({id:key,text:'站起来喝水',state:key==='future'?'scheduled':'delivered',reportTarget:key==='report',revision:1,dueAt:1}));
    snapshot.reminderCheckIns=[];
    for(const key of [id,'reply','assistant-reminder:report','assistant-reminder:future','assistant-reminder:missing']){
      upsertMessage(normalizeMessage({id:key,role:'assistant',content:'提醒：站起来喝水\\n\\n原定时间：10:00',createdAt:'2026-10-21T10:00:00',status:'complete'}));
    }
    window.checkButton=()=>$('#chat .assistant-bubble-actions button[aria-pressed]');
    detachMobileSocket(ws);
  })()`);
  assert.equal(await evaluate('!!checkButton()'),false);
  await act("ws={readyState:1};connectionReady=true;setConnectionState('ready')");
  assert.equal(await evaluate('!!checkButton()'),false,'empty authoritative ledger disables all check-ins');
  await act(`snapshot.reminderCheckIns.push({messageId:'assistant-reminder:water',seriesId:'water-series',checked:false,checkedAt:0,revision:0,text:'站起来喝水'});
    handleSessionEvent({scope:'host',kind:'host.changed',payload:{resource:'assistant'}})`);
  assert.equal(await evaluate("document.querySelectorAll('#chat .assistant-bubble-actions button[aria-pressed]').length"),1);
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  await act('window.holdCheck=true;checkButton().click();checkButton().click()');
  assert.equal(await evaluate('checkButton().disabled'),true);
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  const firstCheck=await evaluate("calls.filter(c=>c.action==='setReminderCheckIn')");
  assert.equal(firstCheck.length,1);
  assert.deepEqual(firstCheck[0],{method:'assistant/command',action:'setReminderCheckIn',messageId:'assistant-reminder:water',checked:true,expectedRevision:0,requestId:firstCheck[0].requestId});
  assert.ok(firstCheck[0].requestId);
  await act('window.holdCheck=false;resumeCheck()');
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'true');
  await act(`snapshot.reminderCheckIns.push(...['站起来喝水','其它'].map((text,i)=>({messageId:'assistant-reminder:past'+i,seriesId:i===0?'water-series':'other-series',text,checked:true,checkedAt:1,revision:1})));
    handleSessionEvent({scope:'host',kind:'host.changed',payload:{resource:'assistant'}})`);
  assert.match(await evaluate('checkButton().textContent'),/累计 2 次/);
  await act('checkButton().click()');
  const undo=await evaluate("calls.filter(c=>c.action==='setReminderCheckIn').at(-1)");
  assert.deepEqual([undo.checked,undo.expectedRevision],[false,1]);
  assert.notEqual(undo.requestId,firstCheck[0].requestId);
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  await act('window.failCheck=true;checkButton().click()');
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  assert.match(await evaluate("$('#chat').innerText"),/打卡操作未能确认/);
  await act('window.failCheck=false;Object.assign(snapshot.reminderCheckIns[0],{revision:4,checked:false});checkButton().click()');
  assert.match(await evaluate("$('#chat').innerText"),/打卡状态已更新/);
  assert.equal(await evaluate("calls.filter(c=>c.action==='setReminderCheckIn').length"),4,'conflict is not replayed');
  await act('checkButton().click()');
  assert.equal(await evaluate("calls.filter(c=>c.action==='setReminderCheckIn').at(-1).expectedRevision"),4);
  await act("Object.assign(snapshot.reminderCheckIns[0],{revision:6,checked:false});handleSessionEvent({scope:'host',kind:'host.changed',payload:{resource:'assistant'}})");
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  // A missing field during a failed refresh or retry must not resurrect local check-ins.
  await act(`window.savedChecks=snapshot.reminderCheckIns;delete snapshot.reminderCheckIns;
    handleSessionEvent({scope:'host',kind:'host.changed',payload:{resource:'assistant'}})`);
  assert.equal(await evaluate('!!checkButton()'),false);
  await act("$('#chat .history-retry').click()");
  assert.equal(await evaluate('!!checkButton()'),false,'retry stays authoritative');
  await act("snapshot.reminderCheckIns=savedChecks;$('#chat .history-retry').click()");
  assert.equal(await evaluate("checkButton().getAttribute('aria-pressed')"),'false');
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('asterdesk.assistant.reminderCheckins.v1')).countsByText['站起来喝水']"),99);

  // Follow-ups are views of a verified occurrence, never a second reminder or check-in.
  await act(`(()=>{
    calls.length=0;
    window.realNow=Date.now;window.realConfirm=window.confirm;
    window.followClock=new Date(2026,9,21,22,0).getTime();Date.now=()=>followClock;
    window.legacyKey='asterdesk.assistant.reminderCheckins.v1';window.oldLedger=localStorage.getItem(legacyKey);
    window.confirm=message=>{window.disclosure=message;return !!window.acceptFollow};
    window.chips=label=>Array.from(document.querySelectorAll('#chat .assistant-action-chip')).filter(b=>b.textContent===label);
    window.checks=()=>Array.from(document.querySelectorAll('#chat .assistant-bubble-actions button[aria-pressed]'));
    window.actionsFor=id=>{
      const row=document.querySelector('#chat [data-message-id="'+CSS.escape(id)+'"]');
      if(!row)throw Error('Missing reminder message row: '+id);
      for(let sibling=row.nextElementSibling;sibling&&!sibling.matches('[data-message-id],.assistant-time-marker');sibling=sibling.nextElementSibling){
        if(sibling.matches('.assistant-bubble-actions'))return sibling;
      }
      return null;
    };
    window.followCalls=()=>calls.filter(c=>c.action==='setReminderFollowUp');
    window.refreshChecks=()=>document.dispatchEvent(new Event('asterdesk:assistantchange'));
    window.addReminderBubble=(id,text='站起来喝水')=>upsertMessage(normalizeMessage({id,role:'assistant',content:'提醒：'+text+'\\n\\n原定时间：10:00',createdAt:'2026-10-21T10:01:00',status:'complete'}));
    refreshChecks();
  })()`);
  assert.match(await evaluate("$('#chat').innerText"),/今天剩余时间不足/);
  await act("window.followClock=new Date(2026,9,21,10,0).getTime();refreshChecks()");
  assert.equal(await evaluate("chips('开启跟进').length"),1,'only the verified original offers follow-up');
  await act("chips('开启跟进')[0].click()");
  assert.equal(await evaluate('followCalls().length'),0,'confirmation required');
  const disclosure=await evaluate('window.disclosure');
  for(const term of ['仅本次','30','110','120','2 次','不跨天','助手对话','通知','撤销'])assert.ok(disclosure.includes(term),term);
  await act("window.acceptFollow=true;window.holdFollow=true;chips('开启跟进')[0].click();checkButton().click()");
  assert.equal(await evaluate('checkButton().disabled'),true);
  assert.equal(await evaluate("calls.filter(c=>c.action==='setReminderCheckIn').length"),0);
  await act('window.holdFollow=false;resumeFollow()');
  const startFollow=await evaluate('followCalls()[0]');
  assert.ok(startFollow.requestId);
  assert.deepEqual(startFollow,{method:'assistant/command',action:'setReminderFollowUp',operation:'start',messageId:'assistant-reminder:water',expectedRevision:6,requestId:startFollow.requestId});
  assert.match(await evaluate("$('#chat').innerText"),/下次跟进 10:30/);
  await act(`(()=>{
    followClock+=30*60000;
    const row=snapshot.reminderCheckIns[0];row.followUp.sent=1;row.followUp.nextAt=row.followUp.finalAt;row.revision++;
    addReminderBubble('assistant-followup:1:water');addReminderBubble('assistant-followup:2:water');
    addReminderBubble('assistant-followup:3:water');addReminderBubble('assistant-followup:1:missing');
    snapshot.reminderCheckIns.push({messageId:'legacy-id',text:'站起来喝水',checked:false,revision:0,checkedAt:0});
    addReminderBubble('legacy-id');
    addReminderBubble('assistant-followup:1:past0','错误文本');
    addReminderBubble('assistant-followup:1:water','不匹配');
    renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),1,'mismatched text and legacy IDs grant no writes');
  await act(`(()=>{
    upsertMessage(normalizeMessage({id:'assistant-followup:1:water',role:'assistant',content:'提醒：站起来喝水',createdAt:'2026-10-21T10:01:00',status:'complete'}));
    renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),1,'a follow-up needs the original time line');
  await act(`(()=>{
    addReminderBubble('assistant-followup:1:water');
    renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),2,'only sent aliases are actionable');
  assert.equal(await evaluate("chips('跟进延后 10 分钟').length"),2);
  await act("chips('跟进延后 10 分钟')[1].click()");
  const snoozeFollow=await evaluate('followCalls().at(-1)');
  assert.deepEqual([snoozeFollow.messageId,snoozeFollow.operation,snoozeFollow.expectedRevision],['assistant-reminder:water','snooze',8]);
  assert.notEqual(snoozeFollow.requestId,startFollow.requestId);
  assert.match(await evaluate("$('#chat').innerText"),/下次跟进 10:40/);
  assert.equal(await evaluate("calls.some(c=>c.action==='createReminder')"),false);
  await act('followClock=snapshot.reminderCheckIns[0].followUp.cutoffAt-10*60000;refreshChecks()');
  assert.equal(await evaluate("chips('跟进延后 10 分钟').some(b=>!b.disabled)"),false);
  await act('checks()[1].click()');
  const followCheck=await evaluate("calls.find(c=>c.action==='setReminderCheckIn')");
  assert.deepEqual([followCheck.messageId,followCheck.expectedRevision,followCheck.checked],['assistant-reminder:water',9,true]);
  assert.deepEqual(await evaluate('checks().map(b=>b.textContent)'),['✓ 已打卡 · 累计 2 次','✓ 已打卡 · 累计 2 次']);
  await act('checks()[0].click()');
  assert.equal(await evaluate("chips('开启跟进').length+chips('停止本次跟进').length"),0,'undo does not resume a finished follow-up');
  await act(`(()=>{
    const row=snapshot.reminderCheckIns[0];row.followUp.skippedFirst=true;row.revision++;
    refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),2,'only the skipped-first final alias is actionable');
  await act("addReminderBubble('assistant-followup:2:water','Different');renderTranscript();refreshChecks()");
  assert.equal(await evaluate('checks().length'),1,'round one stays unavailable when only the final round was reserved');
  await act("addReminderBubble('assistant-followup:2:water');renderTranscript();refreshChecks()");
  // One round reserves terminal alias 2 even though only one send is recorded.
  await act(`(()=>{
    const row=snapshot.reminderCheckIns[0];delete row.followUp.skippedFirst;
    row.followUp.rounds=1;row.followUp.sent=0;row.revision++;refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),1,'neither unsent one-round alias grants actions');
  await act('snapshot.reminderCheckIns[0].followUp.sent=1;refreshChecks()');
  assert.equal(await evaluate('checks().length'),2,'one-round terminal alias is actionable after its send');
  assert.equal(await evaluate("!!actionsFor('assistant-followup:1:water')?.querySelector('button[aria-pressed]')"),false);
  assert.equal(await evaluate("!!actionsFor('assistant-followup:2:water')?.querySelector('button[aria-pressed]')"),true);
  await act(`(()=>{
    const row=snapshot.reminderCheckIns[0];delete row.followUp.skippedFirst;row.followUp.rounds=2;row.followUp.sent=2;row.revision++;
    snapshot.reminderCheckIns.push({messageId:'assistant-reminder:other',text:'站起来喝水',checked:false,revision:0,checkedAt:0});
    addReminderBubble('assistant-reminder:other');renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate('checks().length'),4,'the second sent alias maps to the same original');
  await act("chips('开启跟进')[0].click()");
  await act("snapshot.reminderCheckIns.at(-1).revision++;chips('停止本次跟进')[0].click()");
  assert.equal(await evaluate('followCalls().length'),4,'a conflict does not replay mute');
  assert.match(await evaluate("$('#chat').innerText"),/跟进状态已更新/);
  await act("chips('停止本次跟进')[0].click()");
  const muted=await evaluate('followCalls().at(-1)');
  assert.deepEqual([muted.messageId,muted.operation,muted.expectedRevision],['assistant-reminder:other','mute',2]);
  assert.equal(await evaluate("chips('开启跟进').length+chips('停止本次跟进').length"),0);
  assert.equal(await evaluate('localStorage.getItem(legacyKey)===oldLedger'),true);
  assert.equal(await evaluate("chips('跳过本次').length"),0,'older snapshots do not grant skip');

  // Skipping needs no follow-up policy and never counts as a check-in.
  await act(`(()=>{
    calls.length=0;
    transcript.clear();
    const past=snapshot.reminderCheckIns.find(row=>row.messageId==='assistant-reminder:past0');
    snapshot.reminderCheckIns=[{messageId:'assistant-reminder:today',seriesId:'water-series',text:'站起来喝水',checked:false,skipped:false,revision:0,checkedAt:0},past];
    addReminderBubble('assistant-reminder:today');renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate("chips('跳过本次').length"),1);
  await act("window.holdFollow=true;chips('跳过本次')[0].click();chips('跳过本次')[0].click()");
  assert.equal(await evaluate('checkButton().disabled'),true);
  assert.doesNotMatch(await evaluate("$('#chat').innerText"),/已跳过本次/);
  await act('window.holdFollow=false;resumeFollow()');
  const skip=await evaluate('followCalls()[0]');
  assert.ok(skip.requestId);
  assert.deepEqual(skip,{method:'assistant/command',action:'setReminderFollowUp',operation:'skip',messageId:'assistant-reminder:today',expectedRevision:0,requestId:skip.requestId});
  assert.equal(await evaluate("calls.filter(c=>c.method==='assistant/command').length"),1);
  assert.match(await evaluate("$('#chat').innerText"),/已跳过本次/);
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#chat .assistant-action-chip'),b=>b.textContent)"),['已完成打卡']);
  await act('checkButton().click()');
  assert.match(await evaluate('checkButton().textContent'),/累计 2 次/);
  assert.doesNotMatch(await evaluate("$('#chat').innerText"),/跳过本次/);

  // A sent follow-up skips its original; removal revokes both cards.
  await act(`(()=>{
    const row=snapshot.reminderCheckIns[0];
    Object.assign(row,{checked:false,revision:3,followUp:{status:'active',sent:1,nextAt:followClock+600000,cutoffAt:followClock+3600000}});
    addReminderBubble('assistant-followup:1:today');renderTranscript();refreshChecks();
  })()`);
  assert.equal(await evaluate("chips('跳过本次').length"),2);
  await act("chips('跳过本次')[1].click()");
  const aliasSkip=await evaluate('followCalls().at(-1)');
  assert.deepEqual([aliasSkip.messageId,aliasSkip.operation,aliasSkip.expectedRevision],['assistant-reminder:today','skip',3]);
  assert.equal(await evaluate("($('#chat').innerText.match(/已跳过本次/g)||[]).length"),2);
  assert.equal(await evaluate("document.querySelectorAll('#chat .assistant-action-chip').length"),2);
  assert.equal(await evaluate('checks().length'),2);
  await act('snapshot.reminderCheckIns.shift();refreshChecks()');
  assert.equal(await evaluate("document.querySelectorAll('#chat .assistant-action-chip').length"),0);
  assert.equal(await evaluate('localStorage.getItem(legacyKey)===oldLedger'),true);
  // Manual consent uses desktop wall time, not this browser's time zone or delivery time.
  await act(`(()=>{
    calls.length=0;transcript.clear();followClock=Date.UTC(2026,9,21,14,15);
    snapshot.reminderCheckIns=[{messageId:'assistant-reminder:manual',text:'站起来喝水',checked:false,skipped:false,
      configurable:true,revision:0,checkedAt:0}];
    addReminderBubble('assistant-reminder:manual');renderTranscript();refreshChecks();
  })()`);
  await act('delete snapshot.timeZone;refreshChecks()');
  assert.equal(await evaluate("chips('开启跟进').length"),0,'old snapshots without desktop timezone hide the custom editor');
  assert.equal(await evaluate('checks().length'),1,'missing timezone does not disable check-ins');
  await act("snapshot.timeZone='Asia/Shanghai';refreshChecks()");
  await act("chips('开启跟进')[0].click()");
  assert.match(await evaluate("$('#chat').innerText"),/当地午夜/);
  assert.equal(await evaluate("chips('确认开启')[0].disabled"),true);
  await act('followField("finalMinutes",45)');
  await act('followField("cutoffMinutes",50)');
  assert.match(await evaluate("$('#chat').innerText"),/22:15.*22:45.*23:00.*23:05/);
  await act("followClock+=60*60000;chips('确认开启')[0].click()");
  assert.equal(await evaluate('followCalls().length'),0,'recheck cutoff on submit');
  await act('followClock-=60*60000;refreshChecks()');
  await act("chips('开启跟进')[0].click()");
  await act('followField("finalMinutes",45)');
  await act('followField("cutoffMinutes",50)');
  await act("window.holdFollow=true;chips('确认开启')[0].click();checkButton().click()");
  assert.equal(await evaluate('checkButton().disabled'),true);
  await act('window.holdFollow=false;resumeFollow()');
  const manual=await evaluate('followCalls()');
  assert.equal(manual.length,1);
  assert.deepEqual(manual[0].settings,{rounds:2,firstMinutes:30,finalMinutes:45,cutoffMinutes:50});
  assert.equal(manual[0].operation,'start');
  assert.match(await evaluate("$('#chat').innerText"),/最多 2 次.*22:45.*23:05.*Asia\/Shanghai/);
  await act("chips('停止本次跟进')[0].click()");
  assert.equal('settings' in await evaluate('followCalls().at(-1)'),false);
  // Counts use authoritative series even without follow-up or retained deliveries.
  await act(`(()=>{
    transcript.clear();snapshot.reminderSeriesPolicies=[];
    snapshot.reminderCheckIns=[
      {messageId:'assistant-reminder:series-a1',seriesId:'alpha',text:'站起来喝水',checked:true,revision:1,checkedAt:1},
      {messageId:'assistant-reminder:series-a2',seriesId:'alpha',text:'改名前的目标',checked:true,revision:1,checkedAt:1},
      {messageId:'assistant-reminder:series-b1',seriesId:'beta',text:'站起来喝水',checked:true,revision:1,checkedAt:1},
      {messageId:'assistant-reminder:unassociated',text:'站起来喝水',checked:true,revision:1,checkedAt:1}
    ];
    snapshot.reminders=[];
    addReminderBubble('assistant-reminder:series-a1');addReminderBubble('assistant-reminder:series-b1');
    renderTranscript();refreshChecks();
  })()`);
  const seriesCounts=await evaluate('checks().map(b=>b.textContent)');
  assert.match(seriesCounts[0],/累计 2 次/,'renamed checks still belong to their authoritative series');
  assert.doesNotMatch(seriesCounts[1],/累计/,'same-title checks from other or unknown series are not merged');
  await act('snapshot.reminderCheckIns.forEach(row=>delete row.seriesId);refreshChecks()');
  assert.equal(await evaluate('checks().some(b=>b.textContent.includes("累计"))'),false,'legacy checks never infer series by title');
  await act('Date.now=realNow;window.confirm=realConfirm');
  console.log(JSON.stringify({assistantFollowUps:true}));

  // Batch 2 parity: in-chat memory saved tags (undo / restore / view),
  // real-time host.changed assistant push sync, and assistant settings (persona + model/permission).
  await act(`(()=>{
    calls.length=0;
    turnState={active:false,startedAt:0,endedAt:0,visibleEndedAt:0,status:'',activity:''};
    transcript.clear();
    upsertMessage(normalizeMessage({id:'mem-u',role:'user',content:'记住我喜欢喝美式',turnId:'mem-turn',createdAt:'2026-10-21T10:02:00',status:'complete'}));
    upsertMessage(normalizeMessage({id:'mem-tool',role:'tool',toolName:'memory_save',toolStatus:'success',turnId:'mem-turn',createdAt:'2026-10-21T10:02:01',status:'complete',
      toolArgs:{scope:'global',title:'饮品偏好',content:'喜欢喝美式'},
      toolResult:{memory:{id:'mem-99',scope:'global',title:'饮品偏好'}}}));
    upsertMessage(normalizeMessage({id:'mem-a',role:'assistant',content:'好的，已经帮你记下来了。',turnId:'mem-turn',createdAt:'2026-10-21T10:02:02',status:'complete'}));
    renderTranscript();
  })()`);
  assert.match(await evaluate("$('#chat .assistant-memory-tag-text')?.textContent||''"),/已记住：饮品偏好/);
  await act("Array.from(document.querySelectorAll('#chat .assistant-memory-tag-link')).find(b=>b.textContent==='撤销').click()");
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='forgetMemory')"),{method:'assistant/command',action:'forgetMemory',id:'mem-99',scope:'global'});
  assert.match(await evaluate("$('#chat .assistant-memory-tag-text')?.textContent||''"),/已撤销记忆：饮品偏好/);
  await act("Array.from(document.querySelectorAll('#chat .assistant-memory-tag-link')).find(b=>b.textContent==='恢复').click()");
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='restoreMemory')"),{method:'assistant/command',action:'restoreMemory',id:'mem-99',scope:'global'});
  assert.match(await evaluate("$('#chat .assistant-memory-tag-text')?.textContent||''"),/已记住：饮品偏好/);

  // Real-time host.changed push refreshes Assistant tab without manual reload.
  await act("$('#openSessions').click()");
  await act("snapshot.tasks=[{id:'t-live',title:'实时推送新任务',state:'running',updatedAt:Date.now()}];handleSessionEvent({scope:'host',kind:'host.changed',payload:{resource:'assistant'}})");
  await settle();
  await press('任务');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/实时推送新任务/);
  await press('返回助手');

  // Assistant settings: persona card + model/permission with explicit auto consent.
  await press('助手设置');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/角色与性格/);
  const modelRowLayout=await evaluate(`(()=>{
    const row=$('#mobileAssistant .ah-setting-row');
    const label=row?.querySelector('span')?.getBoundingClientRect();
    const selEl=row?.querySelector('select');
    const sel=selEl?.getBoundingClientRect();
    return {labelRight:label?.right??0,selLeft:sel?.left??0,selH:sel?.height??0,hasChevron:selEl?getComputedStyle(selEl).backgroundImage.includes('data:image/svg+xml'):false};
  })()`);
  assert.ok(modelRowLayout.selLeft>=modelRowLayout.labelRight-1&&modelRowLayout.selH>0&&modelRowLayout.selH<=42&&modelRowLayout.hasChevron,`model select should sit single-line on the right with chevron: ${JSON.stringify(modelRowLayout)}`);
  await act(`(()=>{
    const inputs=[...document.querySelectorAll('#mobileAssistant input:not([type=checkbox])')];
    const setVal=(el,v)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}))};
    setVal(inputs[0],'星河');
  })()`);
  await press('温和陪伴');
  await press('保存角色设置');
  const personaCall=await evaluate("calls.find(c=>c.action==='savePersona')");
  assert.equal(personaCall.assistantName,'星河');
  assert.match(personaCall.assistantPersona,/温和陪伴/);
  await act(`(()=>{
    const sel=$('#mobileAssistant select[aria-label="工具执行权限"]');
    sel.value='auto';sel.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  assert.equal(await evaluate("Array.from(document.querySelectorAll('#mobileAssistant button')).find(b=>b.textContent==='保存模型与权限').disabled"),true,'auto permission requires explicit consent');
  await act(`(()=>{
    const checks=[...document.querySelectorAll('#mobileAssistant input[type=checkbox]')];
    checks.at(-1).click();
  })()`);
  await press('保存模型与权限');
  const configCall=await evaluate("calls.find(c=>c.action==='saveConfig')");
  assert.equal(configCall.permissionMode,'auto');
  assert.equal(configCall.consentAuto,true);

  // Versioned Personal Profile Document aligned with desktop + Global Memory tab.
  await act(`(()=>{
    calls.length=0;delayed=false;
    const v1={id:'v-1',major:0,minor:1,createdAt:Date.now()-60000,source:'manual'};
    const v2={id:'v-2',major:1,minor:0,createdAt:Date.now(),source:'compaction'};
    profileDocs={
      'v-1':{...v1,sections:[{section:'work_learning',content:'旧版工作背景'}]},
      'v-2':{...v2,sections:[{section:'work_learning',content:'- **Windows 开发**为主，偏好 \`PowerShell\`。'},{section:'personal',content:'喜欢简洁直接。'}]},
    };
    profile.memories=[{id:'m',revision:2,title:'回复偏好',content:'中文简短'}];
    profile.total=1;
    profile.profile={versions:[v2,v1],currentVersionId:'v-2',document:profileDocs['v-2']};
  })()`);
  await press('返回助手');
  await press('用户画像');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/工作\/学习背景[\s\S]*Windows 开发/);
  const profileMd=await evaluate(`(()=>{
    const body=$('#mobileAssistant .ah-profile-body');
    return {
      hasStrong:body?.querySelector('strong')?.textContent==='Windows 开发',
      hasCode:body?.querySelector('code')?.textContent==='PowerShell',
      rawLeak:Boolean(body?.innerText.includes('**')||body?.innerText.includes(String.fromCharCode(96))),
    };
  })()`);
  assert.deepEqual(profileMd,{hasStrong:true,hasCode:true,rawLeak:false},`profile markdown should render cleanly: ${JSON.stringify(profileMd)}`);
  await act(`(()=>{
    const sel=$('#mobileAssistant select[aria-label="版本历史"]');
    sel.value='v-1';sel.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await settle();
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/历史版本，只读/);
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/旧版工作背景/);
  await press('返回最新版本');
  await settle();
  await press('编辑画像');
  await act(`(()=>{
    const ta=$('#mobileAssistant textarea[aria-label="工作/学习背景"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(ta,'手机端更新的背景');
    ta.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await press('保存画像');
  const saveDocCall=await evaluate("calls.find(c=>c.action==='saveProfileDocument')");
  assert.equal(saveDocCall.expectedVersionId,'v-2');
  assert.equal(saveDocCall.sections.find(s=>s.section==='work_learning')?.content,'手机端更新的背景');
  await press('全局记忆');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/回复偏好/);
  console.log(JSON.stringify({assistantBatch2Parity:true,assistantProfileDocParity:true}));

  await act("$('#openSessions').click()");
  await act('detachMobileSocket(ws)');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/前往设置/);
}
