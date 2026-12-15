import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// Keep the full production document and navigation. Only replace the desktop transport.
export async function checkMobileAssistant({call,evaluate,html,directory,scratch,settle}) {
  const fixture = `
    const calls=[],primary={id:'a',title:'个人助手',personalAssistant:true,status:'idle'};
    const snapshot={primarySessionId:'a',tasks:[{id:'t',title:'验证手机端断线重连',state:'running',updatedAt:Date.now()}],
      proposals:[{requestId:'p',title:'整理本周发布说明',objective:'整理本周完成的功能。',acceptance:'提供可核对的清单。',projectPath:'D:/Example'}],
      pending:[],reports:[{title:'移动端测试完成',summary:'消息加载和键盘遮挡问题已验证，切换会话后草稿仍然保留。',state:'completed',observedAt:Date.now()}],
      reminders:[{id:'r',revision:1,text:'检查重连测试结果',state:'scheduled',dueAt:Date.now()+3600000}]};
    const profile={total:1,memories:[{id:'m',revision:2,title:'沟通偏好',content:'简短回答'}]};
    let delayed=false,release;
    window.confirm=()=>true;
    rpc=async (socket,method,input={})=>{
      if(method==='session/get'&&typeof input.sessionId!=='string')throw Error('Invalid session');
      calls.push({method,...input});
      if(method==='session/list')return {sessions:[primary]};
      if(method==='model/list')return {models:[{providerId:'demo',modelId:'demo',label:'Demo',thinkingLevels:['low','high']}]};
      if(method==='assistant/snapshot')return structuredClone(snapshot);
      if(method==='assistant/profile')return delayed?new Promise(resolve=>release=()=>resolve(profile)):structuredClone(profile);
      if(method==='assistant/command'){
        if(input.action==='open')return {sessionId:'a'};
        if(input.action==='confirm')snapshot.proposals=[];
        if(input.action==='pause')Object.assign(snapshot.tasks[0],{state:'paused',resumable:true});
        if(input.action==='edit')Object.assign(profile.memories[0],{content:input.content,revision:3});
        if(input.action==='archive')Object.assign(profile,{total:0,memories:[]});
        if(input.action==='cancelReminder')snapshot.reminders[0].state='cancelled';
        return {};
      }
      if(method==='session/get'||method==='session/attach')return {session:primary,snapshot:{items:[]}};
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
  for(const theme of ['light','dark']){
    await act('document.documentElement.dataset.theme='+JSON.stringify(theme));
    assert.ok(await evaluate("getComputedStyle($('#sessionDrawer')).backgroundColor===getComputedStyle(document.body).backgroundColor"));
    assert.equal(await evaluate("innerHeight-$('#tabbar').getBoundingClientRect().bottom"),22);
    assert.equal(await evaluate("$('#tabbar [aria-selected=true]').dataset.goto"),'assistant');
    assert.ok(await evaluate("$('.ah-scroll').getBoundingClientRect().bottom<=$('#tabbar').getBoundingClientRect().top+1"));
    await screenshot('assistant-'+theme);
  }
  await press('任务');
  assert.equal(await evaluate("$('input[name=review]').checked"),false);
  await act("$('input[name=review]').click();press('确认派工')");
  const chatEntries=()=>evaluate(
    "Array.from(document.querySelectorAll('#mobileAssistant button'),b=>b.textContent.match(/^(开始对话|继续对话|打开助手对话)/)?.[0]).filter(Boolean)"
  );
  assert.deepEqual(await chatEntries(),['继续对话']);
  assert.deepEqual(await evaluate("calls.find(c=>c.action==='confirm')"),{method:'assistant/command',action:'confirm',id:'p',independentReview:true});
  assert.deepEqual(await chatEntries(),[]);
  await press('暂停调度');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/恢复调度/);
  await press('汇报');
  assert.deepEqual(await chatEntries(),[]);
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/移动端测试完成/);
  await press('提醒');
  assert.deepEqual(await chatEntries(),[]);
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
  assert.equal(await evaluate("calls.find(c=>c.method==='session/get').sessionId"),'a');
  await screenshot('assistant-chat');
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
  assert.ok(await evaluate("$('#prompt').getBoundingClientRect().bottom<=$('#send').getBoundingClientRect().top"));
  assert.ok(await evaluate("document.activeElement===$('#prompt')"));
  await act(`Object.defineProperties(visualViewport,{height:{configurable:true,value:413},offsetTop:{configurable:true,value:17}});
    window.dispatchEvent(new Event('pageshow'))`);
  assert.ok(Math.abs(await keyboardGap()-5)<=1);
  assert.equal(await evaluate("$('#assistantModel span').textContent"),'Demo');
  await act("$('#assistantModel').click()");
  assert.ok(await evaluate("chatSheetOpen()&&!!$('#chatSheet #modelThinkingTrigger')"));
  await act("$('#chatSheetCancel').click()");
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
  await act('detachMobileSocket(ws)');
  assert.match(await evaluate("$('#mobileAssistant').innerText"),/前往设置/);
}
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
  await act("$('#openSessions').click()");
