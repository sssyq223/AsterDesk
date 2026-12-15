const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '../../../..');
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const app = await build({
    stdin: { resolveDir: root + '/apps/desktop', loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { ChatTranscript } from './src/features/chat/transcript/ChatTranscript';
    import { useAppStore } from './src/stores/app-store';
    import i18n from 'i18next';
    import { initReactI18next } from 'react-i18next';
    import { zhCN } from '@asterdesk/i18n';
    import './src/styles/tokens.css';
    import './src/styles/base.css';
    import './src/styles/chat-shell.css';
    import './src/styles/messages.css';
    import './src/styles/ui-kit.css';
    import './src/styles/chat-readability.css';
    i18n.use(initReactI18next).init({ lng: 'zh-CN', resources: { 'zh-CN': {translation: zhCN} } });
    window.piDesktop = { on: () => () => {}, invoke: async () => ({ok:true, data:{sessions:[{sessionId:'desk'}], tasks:[], proposals:[]}}) };
    const root = createRoot(document.getElementById('root'));
    const started = Date.now();
    const row = (id, role, content, extra = {}) => ({id, role, content, createdAt:new Date(started).toISOString(), ...extra});
    const thinking = row('a','assistant','',{thinking:'Visible summary',status:'streaming'});
    const thought = {...thinking, status:'complete',responseDurationMs:1800};
    const tool = row('t','tool','PRIVATE_RESULT',{toolName:'MemorySearch',toolArgs:{key:'PRIVATE_ARG'},toolStatus:'running'});
    const done = {...tool,toolStatus:'success',toolDurationMs:2300};
    const read = row('r','tool','PRIVATE_RESULT',{toolName:'MemoryRead',toolStatus:'running',createdAt:new Date(started+10000).toISOString()});
    const text = row('b','assistant','All done',{status:'streaming'});
    const turnStarts=new Map([["run",started]]);
    const stages = {
      waiting: [], frame: [{...thinking,thinking:undefined}], thinking: [thinking], more: [{...thinking,thinking:'Visible summary continued'}],
      native: [thinking,{...thinking,id:'a2',thinking:' continued',createdAt:new Date(started+5000).toISOString()}],
      tool: [thought,tool], parallel: [thought,tool,read], next: [thought,done,read],
      brief: [{...done,toolDurationMs:125}],
      waitingTool: [thought,done], resumingTool: [thought,tool],
      denied: [thought,{...tool,toolStatus:'denied',error:{message:'Cross-project read access is disabled'}}],
      guided: [thought,done,text,row('g','user','Please continue',{steering:true}),read],
      failed: [thought,{...tool,toolStatus:'error',status:'error'}],
      long: [{...thought,thinking:'LongSummary'.repeat(12)},{...tool,toolName:'X'.repeat(128)}],
      longReply: [{...thought,thinking:'LongSummary'.repeat(12)},{...done,toolName:'X'.repeat(128)},text],
      search: [{...thinking,hostedSearch:{status:'searching',rounds:[{id:'s',status:'searching',sources:[]}]}}],
      blank: [thought,done,{...text,content:'  '}], first: [thought,done,{...text,content:'A'}],
      streaming: [thought,done,text], finalizing: [thought,done,{...text,status:'complete'}],
      complete: [thought,done,{...text,status:'complete'}],
      mixed: [{...thinking,content:'Direct'}], late: [{...thought,content:'Direct'},read],
      newRequest: [thought,done,{...text,status:'complete'},row('u2','user','Next question')],
      stopped: [thought,{...tool,status:'aborted'}],
    };
    window.renderStage = (stage, sessionId = 'desk', showThinking = true, askPending = false, turnOverride) => {
      const messages = [row('prior','user','Earlier'),row('old','assistant','Old answer'),row('u','user','Hello'),...stages[stage]];
      const isRunning = !['complete','stopped','failed'].includes(stage);
      const turnId = turnOverride ?? (stage === 'newRequest' ? 'next' : 'run');
      if(!turnStarts.has(turnId))turnStarts.set(turnId,Date.now());
      useAppStore.setState({activeSessionId:sessionId, messages, settings:{showThinking},
        agentStatuses:{[sessionId]:isRunning?{currentTurnId:turnId,turnStartedAt:turnStarts.get(turnId)}:{}},
        latestTurnResults:isRunning?{}:{[sessionId]:{turnId,status:stage === 'stopped'?'aborted':stage === 'failed'?'failed':'completed',finishedAt:Date.now()}}});
      root.render(<ChatTranscript messages={messages} sessionId={sessionId} isRunning={isRunning} askPending={askPending} />);
    };
    window.renderStage('waiting');
    ` },
    bundle: true, write: false, outfile: 'app.js', format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'import.meta.env': '{}' }, loader: { '.png':'dataurl', '.svg':'dataurl', '.woff2':'dataurl', '.woff':'dataurl', '.ttf':'dataurl' },
  });
  const browser = await chromium.launch({headless:true, executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
  try {
    const page = await browser.newPage({viewport:{width:560,height:640}});
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.install();
    await page.setContent('<!doctype html><html data-theme="light" data-platform="win32"><meta charset="utf-8"><div id="root"></div></html>');
    await page.addStyleTag({content:app.outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:app.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const stage = (...args) => page.evaluate(args => window.renderStage(...args), args);
    const transcript = page.getByRole('log');
    const dialog = page.getByRole('dialog');
    const review = async text => {
      const target=transcript.getByText(text,{exact:true});
      await target.scrollIntoViewIfNeeded();
      await page.clock.runFor(300);
      await target.click({button:'right'});
      const menu=page.getByRole('menu');await menu.waitFor();
      assert.ok((await menu.boundingBox()).width<=180,'assistant context menu stays compact');
      for(const item of await menu.getByRole('menuitem').all()) assert.equal(await item.locator('svg').count(),1);
      await page.getByRole('menuitem',{name:'查看执行过程'}).click();
      await dialog.waitFor();
    };
    await stage('waiting');
    const receipt=transcript.locator('.assistant-read-receipt');
    const pending=transcript.locator('.assistant-chat-pending');
    assert.equal(await receipt.count(),0,'before the first model event no read receipt appears yet');
    assert.equal(await pending.count(),0,'before the first model event no waiting bubble appears yet');
    await stage('frame');await pending.waitFor();
    await receipt.getByText('已读',{exact:true}).waitFor();
    const readClockText=await receipt.innerText();
    assert.match(readClockText,/已读[\s·]+\d{2}:\d{2}/,'read receipt displays fixed HH:mm wall clock');
    await page.clock.fastForward(3000);
    assert.equal(await receipt.innerText(),readClockText,'read receipt clock does not increment seconds');
    const user=transcript.locator('.message-row.user').filter({has:page.getByText('Hello',{exact:true})});
    assert.equal(await user.locator('.assistant-read-receipt').count(),1,'receipt belongs to the current user message');
    const userRight=await user.locator('.message-bubble').evaluate(el=>el.getBoundingClientRect().right);
    assert.ok(Math.abs((await receipt.boundingBox()).x+(await receipt.boundingBox()).width-userRight)<1);
    await stage('thinking');await pending.waitFor();
    assert.equal(await receipt.count(),1,'read receipt stays visible alongside the waiting bubble');
    assert.equal(await pending.locator('.working-indicator-mark > span').count(),3);
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await pending.locator('.working-indicator-mark > span').first().evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    assert.notEqual(await pending.locator('.working-indicator-mark > span').first().evaluate(el=>getComputedStyle(el).animationName),'none');
    const initial=await pending.boundingBox();
    await stage('tool');await pending.waitFor();
    assert.equal((await pending.boundingBox()).y,initial.y,'tools must not move the waiting bubble');
    await stage('waiting');await pending.waitFor();
    assert.equal(await receipt.count(),1,'a reconnect preserves the active read receipt once connected');
    await stage('first');await transcript.getByText('A',{exact:true}).waitFor();
    assert.equal(await pending.count(),0);
    assert.equal(await receipt.count(),1,'read receipt remains until reply finishes');
    const answerBox=await transcript.locator('.assistant-chat-bubble').last().boundingBox();
    assert.equal(answerBox.y,initial.y,'first text replaces the waiting bubble in place');
    await stage('complete');assert.equal(await receipt.count(),0,'read receipt disappears when the reply completes');
    await stage('stopped');assert.equal(await receipt.count(),0);
    await stage('waiting','desk',true,false,'repeat');
    assert.equal(await receipt.count(),0,'a deliberate new turn waits for model connection before showing read receipt');
    assert.equal(await pending.count(),0);
    await stage('thinking','desk',true,false,'repeat');await pending.waitFor();
    await receipt.waitFor();
    await stage('stopped','desk',true,false,'repeat');await pending.waitFor({state:'detached'});
    assert.equal(await receipt.count(),0);
    for(const name of ['stopped','failed','waiting','thinking','more','native','tool','parallel','next','blank','first','streaming','finalizing','complete','guided','late','newRequest','search']) {
      await stage(name);
      await page.clock.runFor(50);
      assert.equal(await transcript.locator('.assistant-waiting-row').count(),0,'no inline process at '+name);
      if(['stopped','failed','complete'].includes(name)) {assert.equal(await pending.count(),0,'no pending bubble at '+name);assert.equal(await receipt.count(),0);}
      if(['first','streaming'].includes(name)) {assert.equal(await pending.count(),0,'no pending bubble at '+name);}
      assert.doesNotMatch(await transcript.innerText(),/Visible summary|MemorySearch|MemoryRead|PRIVATE_|等待模型响应|正在思考|正在调用工具/);
    }
    await stage('first');
    await review('A');
    await dialog.locator('.assistant-execution-thinking').getByText('Visible summary',{exact:true}).waitFor();
    const tool = dialog.locator('.assistant-execution-tool');
    await tool.getByText('MemorySearch',{exact:true}).waitFor();
    await tool.getByText('工具',{exact:true}).waitFor();
    await tool.getByText('已完成',{exact:true}).waitFor();
    await tool.getByText('2秒',{exact:true}).waitFor();
    assert.doesNotMatch(await dialog.innerText(),/PRIVATE_/);
    await stage('late');
    await tool.getByText('MemoryRead',{exact:true}).waitFor();
    await page.keyboard.press('Escape');
    await stage('complete','desk',false);
    await review('All done');
    await dialog.locator('.assistant-execution-thinking').getByText('Visible summary',{exact:true}).waitFor();
    await dialog.locator('.assistant-execution-reply').getByText('已回复',{exact:true}).waitFor();
    assert.doesNotMatch(await transcript.innerText(),/Visible summary|MemorySearch|PRIVATE_/);
    for(const theme of ['light','dark']) {
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
      const inks=await dialog.locator('p,small').evaluateAll(elements=>elements.map(el=>{
        const probe=document.createElement('span');probe.style.color='var(--ds-tool-meta-ink)';el.append(probe);
        const expected=getComputedStyle(probe).color;probe.remove();return {actual:getComputedStyle(el).color,expected};
      }));
      for(const ink of inks) assert.equal(ink.actual,ink.expected);
    }
    await page.keyboard.press('Escape');
    await review('Old answer');
    assert.doesNotMatch(await dialog.innerText(),/Visible summary|MemorySearch/);
    await dialog.getByRole('button',{name:'关闭'}).click();
    await stage('complete');await page.clock.runFor(100);await review('All done');
    await stage('complete','ordinary');await dialog.waitFor({state:'hidden'});
    await stage('denied');
    const failure=transcript.getByText(/跨项目只读访问未开启/);await failure.waitFor();
    assert.equal(await failure.evaluate(el=>el.closest('.assistant-chat-bubble')!==null),false);
    await stage('long');
    // Review an earlier reply while a newer request runs: no unrelated steps leak.
    await review('Old answer');assert.doesNotMatch(await dialog.innerText(),/LongSummary/);
    await page.keyboard.press('Escape');
    await stage('longReply');await review('All done');
    for(const width of [320,450,560]) {
      await page.setViewportSize({width,height:680});
      const overflow=await dialog.evaluate(el=>el.scrollWidth>el.clientWidth+1||el.getBoundingClientRect().right>innerWidth+1);
      assert.equal(overflow,false,'review fits '+width+'px');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS bubble-only assistant, typed execution review, live history, privacy, neutral themes and narrow layout');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
