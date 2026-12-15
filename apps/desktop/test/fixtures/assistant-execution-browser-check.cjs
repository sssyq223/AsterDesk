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
    i18n.use(initReactI18next).init({ lng: 'zh-CN', resources: { 'zh-CN': {translation: zhCN} } });
    window.piDesktop = { on: () => () => {}, invoke: async () => ({ok:true, data:{sessions:[{sessionId:'desk'}], tasks:[], proposals:[]}}) };
    const root = createRoot(document.getElementById('root'));
    const started = Date.now();
    const row = (id, role, content, extra = {}) => ({id, role, content, createdAt:new Date(started).toISOString(), ...extra});
    window.renderStage = (n, sessionId = 'desk', showThinking = true) => {
      const messages = [row('prior','user','Earlier'),row('old','assistant','Old answer'),row('u','user','Hello')];
      if (n >= 1) messages.push(row('a','assistant','',{thinking:'Visible summary',status:n === 1?'streaming':'complete'}));
      if (n >= 2) messages.push(row('t','tool','PRIVATE_RESULT',{toolName:'MemorySearch',toolArgs:{key:'PRIVATE_ARG'},toolStatus:n === 2?'running':'success',toolDurationMs:n > 2?2300:undefined}));
      if (n >= 3) messages.push(row('b','assistant','All done',{status:n === 3?'streaming':'complete'}));
      const isRunning = n < 4;
      useAppStore.setState({activeSessionId:sessionId, messages, settings:{showThinking},
        agentStatuses:{[sessionId]:isRunning?{currentTurnId:'run',turnStartedAt:started}:{}},
        latestTurnResults:isRunning?{}:{[sessionId]:{turnId:'run',status:'completed',finishedAt:Date.now()}}});
      root.render(<ChatTranscript messages={messages} sessionId={sessionId} isRunning={isRunning} />);
    };
    window.renderStage(0);
    ` },
    bundle: true, write: false, outfile: 'app.js', format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'import.meta.env': '{}' }, loader: { '.png':'dataurl', '.svg':'dataurl', '.woff2':'dataurl', '.woff':'dataurl', '.ttf':'dataurl' },
  });
  const browser = await chromium.launch({headless:true, executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
  try {
    const page = await browser.newPage({viewport:{width:560,height:640}});
    page.setDefaultTimeout(4000);
    page.on('pageerror', error => console.error(error.message));
    await page.clock.install();
    await page.setContent('<meta charset="utf-8"><div id="root"></div>');
    await page.addStyleTag({content:app.outputFiles.find(f=>f.path.endsWith('.css')).text});
    await page.addScriptTag({content:app.outputFiles.find(f=>f.path.endsWith('.js')).text});
    const stage = (...args) => page.evaluate(args => window.renderStage(...args), args);
    const progress = page.locator('.assistant-waiting-row .assistant-execution-status');
    const dialog = page.getByRole('dialog');
    await progress.getByText('等待模型响应').waitFor();
    await page.clock.fastForward(32000);
    await progress.getByText(/无新进展/).waitFor();
    await progress.click();
    await dialog.getByText(/无新进展/).waitFor();
    await stage(1);
    await dialog.getByText('Visible summary').waitFor();
    await dialog.getByText('正在思考').first().waitFor();
    await stage(2);
    await dialog.getByText(/正在调用工具 MemorySearch/).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /PRIVATE_|无新进展/);
    await stage(3);
    await dialog.getByText('正在生成回复').waitFor();
    await stage(4);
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
    await stage(4,'desk',false);
    await review('All done');
    assert.match(await dialog.innerText(), /MemorySearch/);
    assert.doesNotMatch(await dialog.innerText(), /Visible summary|PRIVATE_/);
    await stage(4,'ordinary');
    await dialog.waitFor({state:'hidden'});
    console.log('PASS assistant transcript live progress, quiet clock, disclosure, history, privacy and session switch');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
