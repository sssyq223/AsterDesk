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
    const stages = {
      waiting: [], thinking: [thinking], more: [{...thinking,thinking:'Visible summary continued'}],
      native: [thinking,{...thinking,id:'a2',thinking:' continued',createdAt:new Date(started+5000).toISOString()}],
      tool: [thought,tool], parallel: [thought,tool,read], next: [thought,done,read],
      brief: [{...done,toolDurationMs:125}],
      guided: [thought,done,text,row('g','user','Please continue',{steering:true}),read],
      failed: [thought,{...tool,toolStatus:'error',status:'error'}],
      long: [{...thought,thinking:'LongSummary'.repeat(12)},{...tool,toolName:'X'.repeat(128)}],
      search: [{...thinking,hostedSearch:{status:'searching',rounds:[{id:'s',status:'searching',sources:[]}]}}],
      blank: [thought,done,{...text,content:'  '}], first: [thought,done,{...text,content:'A'}],
      streaming: [thought,done,text], finalizing: [thought,done,{...text,status:'complete'}],
      complete: [thought,done,{...text,status:'complete'}],
      mixed: [{...thinking,content:'Direct'}], late: [{...thought,content:'Direct'},read],
      newRequest: [thought,done,{...text,status:'complete'},row('u2','user','Next question')],
      stopped: [thought,{...tool,status:'aborted'}],
    };
    window.renderStage = (stage, sessionId = 'desk', showThinking = true, askPending = false) => {
      const messages = [row('prior','user','Earlier'),row('old','assistant','Old answer'),row('u','user','Hello'),...stages[stage]];
      const isRunning = !['complete','stopped','failed'].includes(stage);
      const turnId = stage === 'newRequest' ? 'next' : 'run';
      useAppStore.setState({activeSessionId:sessionId, messages, settings:{showThinking},
        agentStatuses:{[sessionId]:isRunning?{currentTurnId:turnId,turnStartedAt:started}:{}},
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
    const progress = page.locator('.assistant-waiting-row');
    const status = progress.locator('.assistant-execution-status');
    const transcript = page.getByRole('log');
    const reply = transcript.locator('.assistant-chat-bubble').last();
    const dialog = page.getByRole('dialog');
    await progress.getByText('等待模型响应').waitFor();
    assert.match(await status.innerText(),/\d+秒/);
    assert.equal(await status.locator('.tool-spinner').count(),1);
    await page.clock.fastForward(32000);
    await progress.getByText(/无新进展/).waitFor();
    await status.click();
    await dialog.getByText(/无新进展/).waitFor();
    await stage('thinking');
    await dialog.getByText('Visible summary').waitFor();
    await dialog.getByText('正在思考').first().waitFor();
    await page.keyboard.press('Escape');
    await progress.getByText('Visible summary',{exact:true}).waitFor();
    const disclosure = progress.locator('summary');
    await disclosure.click();
    await stage('more');
    await progress.getByText('Visible summary continued').waitFor({state:'attached'});
    assert.equal(await progress.getByText('Visible summary continued').isVisible(), false);
    await disclosure.click();
    await progress.getByText('Visible summary continued').waitFor();
    await stage('thinking');
    await page.clock.fastForward(5000);
    const thinkingTime = await progress.locator('summary .assistant-execution-time').innerText();
    await stage('native');
    await progress.getByText('Visible summary\ncontinued',{exact:true}).waitFor();
    assert.equal(await progress.locator('summary .assistant-execution-time').innerText(), thinkingTime,
      'a native thinking delta must preserve the start of the thinking run');
    await stage('tool');
    await progress.getByText(/正在调用工具 MemorySearch/).waitFor();
    assert.match(await progress.innerText(),/已思考[\s\S]*Visible summary/);
    assert.doesNotMatch(await progress.innerText(),/PRIVATE_|无新进展/);
    await stage('parallel');
    await progress.getByText(/正在调用工具 MemoryRead/).waitFor();
    assert.equal(await progress.getByText(/正在调用工具/).count(),2);
    const timers = await progress.locator('button .assistant-execution-time').allTextContents();
    assert.equal(parseInt(timers[0])-parseInt(timers[1]),10);
    await stage('next');
    await progress.getByText(/已调用工具 MemorySearch/).waitFor();
    assert.equal(await progress.locator('.tool-spinner').count(),1);
    assert.match(await progress.innerText(),/MemorySearch[\s\S]*2秒[\s\S]*正在调用工具 MemoryRead/);
    await page.clock.fastForward(32000);
    await progress.getByText(/无新进展/).waitFor();
    await stage('tool','desk',false);
    await progress.getByText(/正在调用工具 MemorySearch/).waitFor();
    assert.doesNotMatch(await transcript.textContent(),/Visible summary|PRIVATE_/);
    await progress.getByText(/正在调用工具 MemorySearch/).click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /Visible summary/,
      'explicit execution review shows recorded thinking even when inline thinking is disabled');
    assert.doesNotMatch(await dialog.innerText(), /已隐藏思考内容|PRIVATE_/);
    await stage('tool','desk',true);
    await dialog.getByText('Visible summary',{exact:true}).waitFor();
    await stage('tool','desk',false);
    await dialog.getByText('Visible summary',{exact:true}).waitFor();
    assert.doesNotMatch(await transcript.textContent(),/Visible summary|PRIVATE_/);
    await page.keyboard.press('Escape');
    await stage('tool');
    await progress.getByText('Visible summary',{exact:true}).waitFor();
    await progress.getByText(/正在调用工具 MemorySearch/).click();
    await dialog.getByText(/正在调用工具 MemorySearch/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /PRIVATE_|无新进展/);
    await stage('blank');
    await progress.getByText('等待模型响应').waitFor();
    await stage('first');
    await dialog.getByText('正在生成回复').waitFor();
    assert.equal(await reply.innerText(),'A');
    assert.equal(await progress.count(),0,'the live row must leave the transcript with the first reply text');
    await stage('streaming');
    await page.waitForFunction(el=>el.innerText==='All done',await reply.elementHandle());
    assert.doesNotMatch(await transcript.innerText(), /正在生成回复|Visible summary|MemorySearch|PRIVATE_/);
    await stage('finalizing');
    await dialog.getByText('已回复').waitFor();
    assert.equal(await progress.count(),0,'the live row must stay gone while the runtime settles');
    await stage('complete');
    await dialog.getByText('已回复').waitFor();
    assert.match(await dialog.innerText(), /MemorySearch.*已完成.*2秒/);
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.equal(await progress.count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Visible summary|MemorySearch|PRIVATE_/);
    const review = async text => {
      await page.getByText(text,{exact:true}).click({button:'right'});
      await page.getByRole('menuitem',{name:'查看执行过程'}).click();
      await dialog.waitFor();
    };
    await review('Old answer');
    assert.doesNotMatch(await dialog.innerText(), /MemorySearch/);
    await dialog.getByRole('button',{name:'关闭'}).click();
    await stage('complete','desk',false);
    await review('All done');
    assert.match(await dialog.innerText(), /MemorySearch/);
    assert.match(await dialog.innerText(), /Visible summary/);
    assert.doesNotMatch(await dialog.innerText(), /已隐藏思考内容|PRIVATE_/);
    assert.doesNotMatch(await transcript.textContent(), /Visible summary|PRIVATE_/);
    await stage('complete','ordinary');
    await dialog.waitFor({state:'hidden'});
    await stage('mixed');
    await reply.getByText('Direct').waitFor();
    assert.equal(await progress.count(),0);
    await stage('guided');
    await transcript.getByText('Please continue').waitFor();
    assert.equal(await progress.count(),0,'steering must not reveal the process after text');
    await stage('late');
    await review('Direct');
    await dialog.getByText(/MemoryRead/).first().waitFor();
    assert.equal(await progress.count(),0,'later activity must not put a card below the answer');
    await page.keyboard.press('Escape');
    await stage('newRequest');
    await status.getByText('等待模型响应').waitFor();
    assert.doesNotMatch(await progress.innerText(),/Visible summary|MemorySearch/);
    await stage('tool','desk',true,true);
    await status.getByText('等待你回答').waitFor();
    await page.clock.fastForward(32000);
    assert.doesNotMatch(await progress.innerText(),/无新进展/);
    await stage('stopped');
    await progress.waitFor({state:'detached'});
    await stage('brief');
    await progress.getByText('125毫秒').waitFor();
    await stage('failed');
    await progress.waitFor({state:'detached'});
    assert.doesNotMatch(await transcript.textContent(),/PRIVATE_|Visible summary/);
    await stage('search');
    await progress.getByText('正在联网搜索').waitFor();
    assert.equal(await status.count(),0);
    await stage('long');
    await progress.getByText('X'.repeat(128),{exact:false}).waitFor();
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await progress.locator('.tool-spinner').evaluate(el=>getComputedStyle(el).animationName),'none');
    for (const width of [320,450,560]) {
      await page.setViewportSize({width,height:680});
      await page.evaluate(dark=>document.documentElement.dataset.theme=dark?'dark':'light',width===320);
      const overflow = await progress.evaluate(row=>[row,...row.querySelectorAll('details,p,button,summary')]
        .filter(el=>el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().right>innerWidth+1)
        .map(el=>el.tagName));
      assert.deepEqual(overflow,[], 'long activity must fit at '+width+'px');
    }
    assert.deepEqual(errors,[]);
    console.log('PASS assistant transcript live steps, first reply, quiet clock, history, privacy, narrow layout and reduced motion');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
